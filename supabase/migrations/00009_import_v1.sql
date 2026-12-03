-- OD-2 Deliverable D / Decisions D6+D7: import a Foundation-MVP (V1) JSON
-- backup all-or-nothing. The V1 format is a version-1 blob with settings plus
-- 18 collections of string-id records (recovered from git 7e84d87).
--
-- Shape (D6): the client parses and validates every record first and shows the
-- per-record report; only when EVERY record is valid does it call this one
-- security-definer RPC, which applies the whole backup in ONE transaction.
-- A failing import commits nothing — the client blocks on any invalid record,
-- and this single transaction is the second guard.
--
-- Rules implemented here:
--   * deterministic string-id → uuid remap (v1_uuid, sha256-seeded) so the
--     same backup always imports to the same uuids
--   * V1 → V2 enum remap (tenant status 'left' → 'checked_out' and the V1
--     leftOn field → checked_out_on; every other V1 enum value is already a
--     legal V2 value — bookings 'moved-in'/'contacted' were widened in 00008)
--   * V1 readings carried no status → imported as 'submitted' (00001 default),
--     never 'verified': the meter review gate stays human-owned
--   * receipt numbers are kept verbatim (V1 also used RCP-####) and the
--     receipt_no_seq sequence is set past the highest imported number
--   * V1 audit history is imported verbatim where its shape matches the V2
--     audit table (D7): ts/entity/action/summary/data pass through; V1's
--     string 'Owner' actor and string entity ids have no uuid counterpart in
--     the V2 shape, so actor/entity_id land null (the V1 record itself —
--     string id included — survives inside the data jsonb). Plus exactly ONE
--     new audit event per imported collection: "Imported N records from V1
--     backup". (Every data insert also fires the platform's own audit_row()
--     trigger, exactly as any other server write does.)
--   * idempotence guard: a v1_imports marker keyed by the backup's SHA-256 —
--     re-importing the same backup is refused rather than duplicating data
--   * restricted to the owner role (the record_payment pattern); no dynamic SQL

-- ---------------------------------------------------------------------------
-- v1_uuid — deterministic, collision-free string-id → uuid mapping.
-- First 16 bytes of sha256("pgm-v1:" || seed) laid out as a version-5-style
-- UUID. Immutable and pure: the same V1 id always maps to the same uuid.
-- ---------------------------------------------------------------------------
create or replace function public.v1_uuid(p_seed text)
returns uuid
language sql
immutable
as $$
  select (
    substr(h.hx, 1, 8) || '-' ||
    substr(h.hx, 9, 4) || '-5' ||
    substr(h.hx, 13, 3) || '-8' ||
    substr(h.hx, 17, 3) || '-' ||
    substr(h.hx, 21, 12)
  )::uuid
  from (select encode(digest('pgm-v1:' || p_seed, 'sha256'), 'hex') as hx) h;
$$;

-- ---------------------------------------------------------------------------
-- Import marker — RLS-locked; only this RPC (definer) may write it.
-- ---------------------------------------------------------------------------
create table public.v1_imports (
  backup_hash text primary key,
  imported_at timestamptz not null default now(),
  imported_by uuid not null,
  counts jsonb not null default '{}'::jsonb
);

alter table public.v1_imports enable row level security;

-- The marker is informational: a signed-in user may see that an import
-- happened (the UI shows the "already imported" state); only the RPC writes.
create policy v1_imports_read on public.v1_imports
  for select to authenticated using (true);

-- ---------------------------------------------------------------------------
-- The import itself. p_backup is the WHOLE V1 export blob (version + settings
-- + collections), exactly the file the MVP's export wrote.
-- Returns jsonb: per-collection imported counts plus the imported history size.
-- ---------------------------------------------------------------------------
create or replace function public.import_v1_backup(p_backup jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_counts jsonb := '{}'::jsonb;
  v_rec jsonb;
  v_n integer;
  v_max_receipt bigint;
  v_audit_source jsonb;
  v_audit_imported integer := 0;
  v_coll text;
begin
  if not public.is_owner() then
    raise exception 'importing a V1 backup requires the owner role';
  end if;

  if p_backup is null or p_backup ->> 'version' is distinct from '1' then
    raise exception 'this file is not a V1 backup (expected a version-1 export)';
  end if;

  -- idempotence guard: one V1 import per project, keyed by content hash
  if exists (select 1 from public.v1_imports
              where backup_hash = encode(digest(convert_to(p_backup::text, 'UTF8'), 'sha256'), 'hex')) then
    raise exception 'this V1 backup has already been imported into this project';
  end if;

  -- settings (V1 keys map 1:1 onto the V2 singleton)
  update public.settings
     set pg_name = coalesce(p_backup -> 'settings' ->> 'pgName', pg_name),
         owner_name = coalesce(p_backup -> 'settings' ->> 'ownerName', owner_name),
         owner_vpa = coalesce(p_backup -> 'settings' ->> 'ownerVpa', owner_vpa),
         elec_rate = coalesce((p_backup -> 'settings' ->> 'elecRate')::integer, elec_rate),
         meal_price = coalesce((p_backup -> 'settings' ->> 'mealPrice')::integer, meal_price),
         updated_at = now()
   where id = 1;

  -- properties
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'properties', '[]'::jsonb)) loop
    insert into public.properties (id, name, address, notes)
    values (public.v1_uuid('properties:' || (v_rec ->> 'id')), v_rec ->> 'name',
            coalesce(v_rec ->> 'address', ''), coalesce(v_rec ->> 'notes', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{properties}', to_jsonb(v_n));

  -- rooms
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'rooms', '[]'::jsonb)) loop
    insert into public.rooms (id, prop_id, name, rent)
    values (public.v1_uuid('rooms:' || (v_rec ->> 'id')),
            public.v1_uuid('properties:' || (v_rec ->> 'propId')),
            v_rec ->> 'name', (v_rec ->> 'rent')::integer);
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{rooms}', to_jsonb(v_n));

  -- beds
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'beds', '[]'::jsonb)) loop
    insert into public.beds (id, room_id, label, status, rent)
    values (public.v1_uuid('beds:' || (v_rec ->> 'id')),
            public.v1_uuid('rooms:' || (v_rec ->> 'roomId')),
            v_rec ->> 'label', coalesce(v_rec ->> 'status', 'vacant'),
            (v_rec ->> 'rent')::integer);
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{beds}', to_jsonb(v_n));

  -- tenants — V1 status 'left' remaps to V2 'checked_out'; leftOn → checked_out_on
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'tenants', '[]'::jsonb)) loop
    insert into public.tenants (id, name, phone, bed_id, joined_on, checked_out_on, status,
                                aadhaar_status, police_status, aadhaar_ref, police_ref, notes)
    values (public.v1_uuid('tenants:' || (v_rec ->> 'id')), v_rec ->> 'name',
            coalesce(v_rec ->> 'phone', ''),
            case when v_rec ->> 'bedId' is null then null
                 else public.v1_uuid('beds:' || (v_rec ->> 'bedId')) end,
            coalesce((v_rec ->> 'joinedOn')::date, current_date),
            (v_rec ->> 'leftOn')::date,
            case v_rec ->> 'status' when 'left' then 'checked_out' else coalesce(v_rec ->> 'status', 'active') end,
            coalesce(v_rec ->> 'aadhaarStatus', 'pending'),
            coalesce(v_rec ->> 'policeStatus', 'pending'),
            coalesce(v_rec ->> 'aadhaarRef', ''),
            coalesce(v_rec ->> 'policeRef', ''),
            coalesce(v_rec ->> 'notes', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{tenants}', to_jsonb(v_n));

  -- bookings (V1 statuses new/contacted/confirmed/closed/moved-in are all
  -- legal V2 values since 00008)
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'bookings', '[]'::jsonb)) loop
    insert into public.bookings (id, type, name, phone, prop_id, start_date, rent, status, notes)
    values (public.v1_uuid('bookings:' || (v_rec ->> 'id')),
            coalesce(v_rec ->> 'type', 'enquiry'), v_rec ->> 'name',
            coalesce(v_rec ->> 'phone', ''),
            case when v_rec ->> 'propId' is null then null
                 else public.v1_uuid('properties:' || (v_rec ->> 'propId')) end,
            (v_rec ->> 'startDate')::date,
            (v_rec ->> 'rent')::integer,
            coalesce(v_rec ->> 'status', 'new'),
            coalesce(v_rec ->> 'notes', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{bookings}', to_jsonb(v_n));

  -- agreements
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'agreements', '[]'::jsonb)) loop
    insert into public.agreements (id, tenant_id, start_date, end_date, rent, deposit, terms,
                                   signed_name, signed_at, method, consent)
    values (public.v1_uuid('agreements:' || (v_rec ->> 'id')),
            public.v1_uuid('tenants:' || (v_rec ->> 'tenantId')),
            (v_rec ->> 'startDate')::date, (v_rec ->> 'endDate')::date,
            coalesce((v_rec ->> 'rent')::integer, 0),
            coalesce((v_rec ->> 'deposit')::integer, 0),
            coalesce(v_rec ->> 'terms', ''),
            coalesce(v_rec ->> 'signedName', ''),
            (v_rec ->> 'signedAt')::timestamptz,
            coalesce(v_rec ->> 'method', 'consent'),
            coalesce((v_rec ->> 'consent')::boolean, false));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{agreements}', to_jsonb(v_n));

  -- rent
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'rent', '[]'::jsonb)) loop
    insert into public.rent (id, tenant_id, month, due, paid_amount, status, due_date, paid_on,
                             method, waiver_status, waiver_amount, waiver_note, notes)
    values (public.v1_uuid('rent:' || (v_rec ->> 'id')),
            public.v1_uuid('tenants:' || (v_rec ->> 'tenantId')),
            v_rec ->> 'month',
            coalesce((v_rec ->> 'due')::integer, 0),
            coalesce((v_rec ->> 'paidAmount')::integer, 0),
            coalesce(v_rec ->> 'status', 'pending'),
            coalesce((v_rec ->> 'dueDate')::date, ((v_rec ->> 'month') || '-05')::date),
            (v_rec ->> 'paidOn')::date,
            coalesce(v_rec ->> 'method', ''),
            coalesce(v_rec ->> 'waiverStatus', 'none'),
            coalesce((v_rec ->> 'waiverAmount')::integer, 0),
            coalesce(v_rec ->> 'waiverNote', ''),
            coalesce(v_rec ->> 'notes', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{rent}', to_jsonb(v_n));

  -- receipts — numbers kept verbatim
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'receipts', '[]'::jsonb)) loop
    insert into public.receipts (id, no, tenant_id, rent_id, amount, paid_on, method, note)
    values (public.v1_uuid('receipts:' || (v_rec ->> 'id')), v_rec ->> 'no',
            public.v1_uuid('tenants:' || (v_rec ->> 'tenantId')),
            public.v1_uuid('rent:' || (v_rec ->> 'rentId')),
            (v_rec ->> 'amount')::integer,
            coalesce((v_rec ->> 'paidOn')::date, current_date),
            coalesce(v_rec ->> 'method', ''),
            coalesce(v_rec ->> 'note', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{receipts}', to_jsonb(v_n));

  -- readings — V1 had no pipeline state; land as 'submitted' (human review pending)
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'readings', '[]'::jsonb)) loop
    insert into public.readings (id, room_id, month, prev, curr, rate, status)
    values (public.v1_uuid('readings:' || (v_rec ->> 'id')),
            public.v1_uuid('rooms:' || (v_rec ->> 'roomId')),
            v_rec ->> 'month',
            coalesce((v_rec ->> 'prev')::integer, 0),
            coalesce((v_rec ->> 'curr')::integer, 0),
            coalesce((v_rec ->> 'rate')::integer, 0),
            'submitted');
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{readings}', to_jsonb(v_n));

  -- meals menu
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'mealsMenu', '[]'::jsonb)) loop
    insert into public.meals_menu (id, day, breakfast, lunch, dinner)
    values (public.v1_uuid('mealsMenu:' || (v_rec ->> 'id')), v_rec ->> 'day',
            coalesce(v_rec ->> 'breakfast', ''), coalesce(v_rec ->> 'lunch', ''),
            coalesce(v_rec ->> 'dinner', ''));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{mealsMenu}', to_jsonb(v_n));

  -- meal bookings
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'mealBookings', '[]'::jsonb)) loop
    insert into public.meal_bookings (id, tenant_id, date, meal, status)
    values (public.v1_uuid('mealBookings:' || (v_rec ->> 'id')),
            public.v1_uuid('tenants:' || (v_rec ->> 'tenantId')),
            (v_rec ->> 'date')::date, v_rec ->> 'meal',
            coalesce(v_rec ->> 'status', 'booked'));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{mealBookings}', to_jsonb(v_n));

  -- guest passes
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'mealPasses', '[]'::jsonb)) loop
    insert into public.meal_passes (id, guest_name, date, meal, price, paid)
    values (public.v1_uuid('mealPasses:' || (v_rec ->> 'id')), v_rec ->> 'guestName',
            (v_rec ->> 'date')::date, v_rec ->> 'meal',
            coalesce((v_rec ->> 'price')::integer, 0),
            coalesce((v_rec ->> 'paid')::boolean, false));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{mealPasses}', to_jsonb(v_n));

  -- complaints
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'complaints', '[]'::jsonb)) loop
    insert into public.complaints (id, tenant_id, prop_id, title, details, priority, status,
                                   opened_on, resolved_on, notes)
    values (public.v1_uuid('complaints:' || (v_rec ->> 'id')),
            case when v_rec ->> 'tenantId' is null then null
                 else public.v1_uuid('tenants:' || (v_rec ->> 'tenantId')) end,
            case when v_rec ->> 'propId' is null then null
                 else public.v1_uuid('properties:' || (v_rec ->> 'propId')) end,
            v_rec ->> 'title', coalesce(v_rec ->> 'details', ''),
            coalesce(v_rec ->> 'priority', 'low'),
            coalesce(v_rec ->> 'status', 'open'),
            coalesce((v_rec ->> 'openedOn')::date, current_date),
            (v_rec ->> 'resolvedOn')::date,
            coalesce(v_rec -> 'notes', '[]'::jsonb));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{complaints}', to_jsonb(v_n));

  -- staff
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'staff', '[]'::jsonb)) loop
    insert into public.staff (id, name, role, salary, joined_on, active)
    values (public.v1_uuid('staff:' || (v_rec ->> 'id')), v_rec ->> 'name',
            coalesce(v_rec ->> 'role', ''),
            coalesce((v_rec ->> 'salary')::integer, 0),
            coalesce((v_rec ->> 'joinedOn')::date, current_date),
            coalesce((v_rec ->> 'active')::boolean, true));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{staff}', to_jsonb(v_n));

  -- attendance
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'attendance', '[]'::jsonb)) loop
    insert into public.attendance (id, staff_id, date, status)
    values (public.v1_uuid('attendance:' || (v_rec ->> 'id')),
            public.v1_uuid('staff:' || (v_rec ->> 'staffId')),
            (v_rec ->> 'date')::date,
            coalesce(v_rec ->> 'status', 'present'));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{attendance}', to_jsonb(v_n));

  -- payrolls
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'payrolls', '[]'::jsonb)) loop
    insert into public.payrolls (id, staff_id, month, amount, paid_on)
    values (public.v1_uuid('payrolls:' || (v_rec ->> 'id')),
            public.v1_uuid('staff:' || (v_rec ->> 'staffId')),
            v_rec ->> 'month',
            coalesce((v_rec ->> 'amount')::integer, 0),
            coalesce((v_rec ->> 'paidOn')::date, current_date));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{payrolls}', to_jsonb(v_n));

  -- expenses
  v_n := 0;
  for v_rec in select * from jsonb_array_elements(coalesce(p_backup -> 'expenses', '[]'::jsonb)) loop
    insert into public.expenses (id, date, category, note, amount)
    values (public.v1_uuid('expenses:' || (v_rec ->> 'id')),
            coalesce((v_rec ->> 'date')::date, current_date),
            coalesce(v_rec ->> 'category', ''), coalesce(v_rec ->> 'note', ''),
            coalesce((v_rec ->> 'amount')::integer, 0));
    v_n := v_n + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{expenses}', to_jsonb(v_n));

  -- D7: V1 audit history verbatim where the shape matches the V2 audit table.
  -- V1's actor ('Owner' string) and entityId (string) have no uuid counterpart
  -- — both land null and the original record survives inside data. Ordered by
  -- the V1 seq so the trail reads in its original order (V2 seq is identity).
  v_audit_source := coalesce(p_backup -> 'audit', '[]'::jsonb);
  for v_rec in select elem from jsonb_array_elements(v_audit_source) as elem
                order by coalesce((elem ->> 'seq')::bigint, 0) loop
    insert into public.audit (ts, actor, entity, entity_id, action, summary, data)
    values (coalesce((v_rec ->> 'ts')::timestamptz, now()), null,
            coalesce(v_rec ->> 'entity', ''), null,
            coalesce(v_rec ->> 'action', 'note'),
            coalesce(v_rec ->> 'summary', ''),
            v_rec -> 'data');
    v_audit_imported := v_audit_imported + 1;
  end loop;
  v_counts := jsonb_set(v_counts, '{auditHistory}', to_jsonb(v_audit_imported));

  -- D7: exactly ONE new summary audit event per imported collection.
  for v_coll in select jsonb_object_keys(v_counts) loop
    if v_coll <> 'auditHistory' and (v_counts ->> v_coll)::integer > 0 then
      insert into public.audit (actor, entity, entity_id, action, summary, data)
      values (auth.uid(), v_coll, null, 'note',
              'Imported ' || (v_counts ->> v_coll) || ' records from V1 backup',
              jsonb_build_object('collection', v_coll, 'imported', v_counts -> v_coll));
    end if;
  end loop;

  -- receipt sequence: never reissue an imported receipt number
  select coalesce(max(nullif(regexp_replace(no, '\D', '', 'g'), '')::bigint), 0) into v_max_receipt
    from public.receipts;
  perform setval('public.receipt_no_seq', greatest(v_max_receipt, 1), true);

  -- marker: written last, inside the same transaction — it commits only when
  -- everything above did
  insert into public.v1_imports (backup_hash, imported_by, counts)
  values (encode(digest(convert_to(p_backup::text, 'UTF8'), 'sha256'), 'hex'),
          auth.uid(), v_counts);

  return v_counts;
end;
$$;
