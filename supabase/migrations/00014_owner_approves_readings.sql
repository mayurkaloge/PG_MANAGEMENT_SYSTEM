-- 00014: meter readings — the manager sends, only the owner decides.
--
-- Before: a manager could approve their own reading (review_reading allowed
-- the assigned manager), and could also write status = 'verified' straight
-- onto a reading row, skipping review altogether.
-- After:
--   * review_reading (approve / correct / reject) is owner-only;
--   * guard_reading_staff: anyone who is not the owner (or the backend
--     pipeline) can only create or change a reading as "to check" (flagged)
--     or "sent" (submitted), and cannot touch one that is already approved,
--     billed or decided.
-- Idempotent: safe to run twice.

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

  -- only the owner decides: the manager takes the photo, the owner approves
  v_room_prop := public.room_prop(v_reading.room_id);
  if not public.is_owner() then
    raise exception 'only the owner can approve, correct or reject a meter reading';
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

create or replace function public.guard_reading_staff()
returns trigger
language plpgsql as $$
begin
  if public.is_owner() or public.is_backend() then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status not in ('flagged', 'submitted', 'rejected') then
    raise exception 'this reading is already % — only the owner can change it', old.status;
  end if;
  if new.status not in ('flagged', 'submitted') then
    raise exception 'a new or re-taken reading waits for the owner (status must be flagged or submitted, not %)', new.status;
  end if;
  new.reviewed_by := null;
  new.reviewed_at := null;
  return new;
end;
$$;
drop trigger if exists guard_reading_staff on public.readings;
create trigger guard_reading_staff
  before insert or update on public.readings
  for each row execute function public.guard_reading_staff();
