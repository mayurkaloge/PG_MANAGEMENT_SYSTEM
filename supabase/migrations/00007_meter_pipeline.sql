-- PG Manager V2 — D4: meter-photo pipeline.
-- The state machine (statuses, photo_url, confidence, unique (room_id, month),
-- curr >= prev) shipped in 00001; guard_reading_status (00002) already blocks
-- charged from anything but verified. D4 adds what the pipeline still lacks:
--   * extracted_value  — the OCR digit read, kept beside curr so the bot's
--     guess and the approved value are both visible to a reviewer
--   * gate_results     — which validation gate fired, with the numbers it
--     compared, so the reviewer sees WHY a reading was flagged
--   * review_reading() — the audited path a manager's one-tap decision runs
--     through (approve / correct / reject); never a bare row update
--
-- Invariants carried from the platform spec:
--   * no reading becomes a charge without passing the gates or an explicit
--     human approval (the human-review invariant)
--   * corrections append audit entries, never edit history — the audit
--     trigger (00002) appends on every update; this function adds a
--     correction entry with the corrected value and approver
--   * the database, not the UI, is the enforcement point

alter table public.readings
  add column if not exists extracted_value integer,
  add column if not exists gate_results jsonb;

-- ---------------------------------------------------------------------------
-- review_reading — the manager's one-tap decision, audited.
--   p_action: 'approve'  → flagged → verified (the guess was right)
--   p_action: 'correct'  → flagged → verified with p_corrected_value as curr
--   p_action: 'reject'   → flagged → rejected (photo stays as evidence)
-- The approver's user id lands in reviewed_by and in the audit trail.
-- Owner or manager of the room's property; nobody else.
-- ---------------------------------------------------------------------------
create or replace function public.review_reading(
  p_reading_id uuid,
  p_action text,
  p_corrected_value integer default null
)
returns public.readings
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reading public.readings;
  v_room_prop uuid;
begin
  if p_action not in ('approve', 'correct', 'reject') then
    raise exception 'action must be approve, correct or reject';
  end if;

  select * into v_reading from public.readings where id = p_reading_id;
  if v_reading.id is null then
    raise exception 'reading not found: %', p_reading_id;
  end if;
  if v_reading.status <> 'flagged' then
    raise exception 'only a flagged reading can be reviewed (reading % is %)',
      p_reading_id, v_reading.status;
  end if;

  -- manager scoping: the room must be one of the caller's assigned properties
  v_room_prop := public.room_prop(v_reading.room_id);
  if not public.is_owner() then
    if not (public.is_manager() and v_room_prop = any (public.my_property_ids())) then
      raise exception 'reviewing this reading requires the owner or the assigned manager';
    end if;
  end if;

  if p_action = 'reject' then
    update public.readings
       set status = 'rejected',
         reviewed_by = auth.uid(),
         reviewed_at = now()
     where id = p_reading_id
     returning * into v_reading;

    insert into public.audit (actor, entity, entity_id, action, summary, data)
    values (auth.uid(), 'readings', p_reading_id, 'approval',
            'Flagged reading rejected — photo kept as evidence, room-month free for resubmission',
            to_jsonb(v_reading));
    return v_reading;
  end if;

  -- approve or correct → verified; a correction also moves curr and appends
  -- the corrected value to the audit entry (the original guess stays on the row)
  if p_action = 'correct' then
    if p_corrected_value is null or p_corrected_value < 0 then
      raise exception 'a correction needs a non-negative integer value';
    end if;
    if p_corrected_value < v_reading.prev then
      raise exception 'corrected reading % is below the previous reading % — a reversed reading cannot be verified',
        p_corrected_value, v_reading.prev;
    end if;
  end if;

  update public.readings
     set status = 'verified',
         curr = coalesce(p_corrected_value, v_reading.curr),
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where id = p_reading_id
   returning * into v_reading;

  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (auth.uid(), 'readings', p_reading_id, 'approval',
          'Flagged reading ' || p_action || 'd: meter ' || v_reading.prev || ' → ' || v_reading.curr ||
          case when p_corrected_value is not null
               then ' (corrected from OCR guess ' || coalesce(v_reading.extracted_value::text, 'none') || ')'
               else '' end,
          jsonb_build_object('action', p_action,
                             'corrected_value', p_corrected_value,
                             'ocr_guess', v_reading.extracted_value,
                             'confidence', v_reading.confidence,
                             'gate_results', v_reading.gate_results));

  return v_reading;
end;
$$;

-- ---------------------------------------------------------------------------
-- post_reading_charges — VERIFIED → CHARGED, with the line items in one path.
-- Ports the MVP's electricityBill split rule (store.js:315): per-head =
-- ceil(amount ÷ occupied beds in the room). One charges row per active tenant
-- in the room; unique (tenant_id, month, kind) makes double-posting impossible.
-- Called by the pipeline's charge pass after the gates pass (or after a
-- manager approves); guard_reading_status blocks charged from anything else.
-- ---------------------------------------------------------------------------
create or replace function public.post_reading_charges(p_reading_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reading public.readings;
  v_rate integer;
  v_units integer;
  v_amount integer;
  v_occupants integer;
  v_posted integer := 0;
  v_tenant record;
begin
  select * into v_reading from public.readings where id = p_reading_id;
  if v_reading.id is null then
    raise exception 'reading not found: %', p_reading_id;
  end if;
  if v_reading.status <> 'verified' then
    raise exception 'charges post from verified readings only (reading % is %)',
      p_reading_id, v_reading.status;
  end if;

  select elec_rate into v_rate from public.settings where id = 1;
  v_units := v_reading.curr - v_reading.prev;
  v_amount := round(v_units * coalesce(v_rate, v_reading.rate));

  select count(*) into v_occupants
    from public.beds b
    join public.tenants t on t.bed_id = b.id and t.status = 'active'
   where b.room_id = v_reading.room_id;

  if v_occupants = 0 then
    raise exception 'no active tenants in room % — nothing to charge', v_reading.room_id;
  end if;

  for v_tenant in
    select t.id
      from public.tenants t
      join public.beds b on b.id = t.bed_id
     where b.room_id = v_reading.room_id and t.status = 'active'
  loop
    insert into public.charges (tenant_id, month, kind, amount, reading_id, status)
    values (v_tenant.id, v_reading.month, 'electricity',
            ceil(v_amount::numeric / v_occupants)::integer, p_reading_id, 'applied')
    on conflict (tenant_id, month, kind) do nothing;
    v_posted := v_posted + 1;
  end loop;

  update public.readings
     set status = 'charged'
   where id = p_reading_id and status = 'verified';

  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (auth.uid(), 'readings', p_reading_id, 'update',
          'Reading charged: ' || v_units || ' units · ₹' || v_amount ||
          ' split across ' || v_occupants || ' occupied bed(s) → ' || v_posted || ' charge row(s)',
          jsonb_build_object('units', v_units, 'amount', v_amount,
                             'occupants', v_occupants, 'posted', v_posted));

  return v_posted;
end;
$$;

grant execute on function public.review_reading(uuid, text, integer) to authenticated;
grant execute on function public.post_reading_charges(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Audit visibility for the meter pipeline: the D1 manager audit policy
-- predated the readings entity, so a manager reviewing a flagged photo could
-- not read the reading's audit trail (RLS hid the rows their own review had
-- just written). Recreate the policy adding readings scoped through the
-- room → property chain — the boundary invariant holds: RLS, not the UI.
-- ---------------------------------------------------------------------------
drop policy if exists audit_select_manager_own on public.audit;
create policy audit_select_manager_own on public.audit
  for select using (
    is_manager() and not is_owner() and (
      entity in ('staff', 'attendance', 'payrolls', 'expenses', 'bookings')
      or (entity = 'readings' and entity_id in (
            select id from public.readings
            where room_prop(room_id) = any (my_property_ids())))
      or entity_id in (
        select id from public.rent r where manages_tenant(r.tenant_id)
        union select id from public.receipts rc where manages_tenant(rc.tenant_id)
        union select id from public.complaints c where manages_tenant(c.tenant_id)
        union select id from public.meal_bookings mb where manages_tenant(mb.tenant_id)
        union select id from public.agreements ag where manages_tenant(ag.tenant_id)
        union select id from public.charges ch where manages_tenant(ch.tenant_id)
      )
    )
  );
