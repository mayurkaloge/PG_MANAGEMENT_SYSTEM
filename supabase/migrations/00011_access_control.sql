-- PG Manager — 00011: who can do what (owner vs manager), enforced in the database.
--
-- Closes gaps found in review of 00002/00003:
--   * record_payment and post_reading_charges were SECURITY DEFINER with no
--     caller check and executable by anon/public: anyone holding the public
--     anon key could mark rent paid or post charges.
--   * managers could read every property row (properties_select_staff had no
--     scoping) and write bookings, readings and charges for any property.
--   * a manager could not add a tenant at all: tenants_write_staff checked
--     manages_tenant(id), which cannot see a row that does not exist yet.
--   * a manager could not mark a bed occupied/empty (beds were owner-write).
--   * a manager could not even REQUEST a rent waiver (the guard made all
--     waiver fields owner-only).
--   * expenses, payrolls, attendance and charges allowed manager deletes.
--
-- Rules after this migration:
--   owner    everything.
--   manager  only the PGs in profiles.property_ids; may add tenants, record
--            payments (through record_payment, with a receipt), change bed
--            status, record readings, request waivers, add expenses/salaries.
--            May NOT: change rent amounts, change bed rent/name, mark Aadhaar
--            or police verification as verified/rejected (or undo it),
--            approve waivers, delete anything, edit money rows after the fact.
--   Every change is still written to the append-only audit trail (00002).
--
-- Idempotent: safe to run twice.

-- ---------------------------------------------------------------------------
-- helper: does the caller manage this property?
-- ---------------------------------------------------------------------------
create or replace function public.manages_prop(p_prop_id uuid)
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select p_prop_id is not null and exists (
    select 1 from public.profiles
     where user_id = auth.uid() and role = 'manager'
       and p_prop_id = any (property_ids)
  )
$$;

-- Trusted backend: the service-role key (WhatsApp service, jobs) or a direct
-- database session (SQL editor, migrations). Never a browser user.
create or replace function public.is_backend()
returns boolean
language sql stable
as $$
  select current_user = 'service_role'
      or coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role'
      or (auth.uid() is null
          and coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
              not in ('anon', 'authenticated'))
$$;

-- ---------------------------------------------------------------------------
-- properties: a manager sees only the PGs assigned to them
-- ---------------------------------------------------------------------------
drop policy if exists properties_select_staff on public.properties;
create policy properties_select_staff on public.properties
  for select using (is_owner() or manages_prop(id));

-- ---------------------------------------------------------------------------
-- beds: a manager may change a bed's status in their PG, nothing else
-- ---------------------------------------------------------------------------
drop policy if exists beds_update_manager on public.beds;
create policy beds_update_manager on public.beds
  for update using (manages_prop(room_prop(room_id)))
  with check (manages_prop(room_prop(room_id)));

create or replace function public.guard_bed_fields()
returns trigger
language plpgsql as $$
begin
  if not (public.is_owner() or public.is_backend()) and (
       new.rent is distinct from old.rent
    or new.label is distinct from old.label
    or new.room_id is distinct from old.room_id) then
    raise exception 'only the owner can change a bed''s rent, name or room';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_bed_fields on public.beds;
create trigger guard_bed_fields
  before update on public.beds
  for each row execute function public.guard_bed_fields();

-- ---------------------------------------------------------------------------
-- tenants: managers add/edit tenants on beds in their PGs
-- ---------------------------------------------------------------------------
drop policy if exists tenants_write_staff on public.tenants;
create policy tenants_write_staff on public.tenants
  for insert with check (is_owner() or manages_prop(bed_prop(bed_id)));

drop policy if exists tenants_update_staff on public.tenants;
create policy tenants_update_staff on public.tenants
  for update using (is_owner() or manages_tenant(id))
  with check (is_owner() or manages_prop(bed_prop(bed_id)));

-- who checked Aadhaar / police verification, and when
alter table public.tenants
  add column if not exists aadhaar_checked_by uuid references auth.users(id),
  add column if not exists aadhaar_checked_at timestamptz,
  add column if not exists police_checked_by uuid references auth.users(id),
  add column if not exists police_checked_at timestamptz;

-- Only the owner decides verification: managers may move a status to
-- 'submitted' (documents collected) but never to verified/rejected, and never
-- undo a decision. The decider and time are stamped by the database.
create or replace function public.guard_tenant_verification()
returns trigger
language plpgsql as $$
declare
  v_old_a text := case when tg_op = 'INSERT' then 'pending' else old.aadhaar_status end;
  v_old_p text := case when tg_op = 'INSERT' then 'pending' else old.police_status end;
begin
  if new.aadhaar_status is distinct from v_old_a then
    if not (public.is_owner() or public.is_backend())
       and (new.aadhaar_status in ('verified', 'rejected') or v_old_a in ('verified', 'rejected')) then
      raise exception 'only the owner can mark Aadhaar as verified or not verified';
    end if;
    new.aadhaar_checked_by := auth.uid();
    new.aadhaar_checked_at := now();
  elsif tg_op = 'UPDATE' then
    new.aadhaar_checked_by := old.aadhaar_checked_by;
    new.aadhaar_checked_at := old.aadhaar_checked_at;
  end if;
  if new.police_status is distinct from v_old_p then
    if not (public.is_owner() or public.is_backend())
       and (new.police_status in ('verified', 'rejected') or v_old_p in ('verified', 'rejected')) then
      raise exception 'only the owner can mark police verification as verified or not verified';
    end if;
    new.police_checked_by := auth.uid();
    new.police_checked_at := now();
  elsif tg_op = 'UPDATE' then
    new.police_checked_by := old.police_checked_by;
    new.police_checked_at := old.police_checked_at;
  end if;
  return new;
end;
$$;
drop trigger if exists guard_tenant_verification on public.tenants;
create trigger guard_tenant_verification
  before insert or update on public.tenants
  for each row execute function public.guard_tenant_verification();

-- ---------------------------------------------------------------------------
-- rent: amounts are owner-only; payments only through record_payment
-- ---------------------------------------------------------------------------
create or replace function public.guard_rent_money()
returns trigger
language plpgsql as $$
declare
  v_via_payment boolean := coalesce(current_setting('pgm.via_payment', true), '') = 'on';
  v_bed_rent integer;
begin
  if public.is_owner() or public.is_backend() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.paid_amount <> 0 or new.status <> 'pending' then
      raise exception 'only the owner can create a rent record that is already paid';
    end if;
    select coalesce(nullif(b.rent, 0), r.rent, 0) into v_bed_rent
      from public.tenants t
      left join public.beds b on b.id = t.bed_id
      left join public.rooms r on r.id = b.room_id
     where t.id = new.tenant_id;
    if new.due <> coalesce(v_bed_rent, 0) then
      raise exception 'only the owner can set a rent amount different from the bed''s rent';
    end if;
    return new;
  end if;
  if new.due is distinct from old.due then
    raise exception 'only the owner can change a rent amount';
  end if;
  if not v_via_payment and (
       new.paid_amount is distinct from old.paid_amount
    or new.status is distinct from old.status
    or new.paid_on is distinct from old.paid_on
    or new.method is distinct from old.method) then
    raise exception 'payments must be recorded with a receipt (record_payment); only the owner can edit them';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_rent_money on public.rent;
create trigger guard_rent_money
  before insert or update on public.rent
  for each row execute function public.guard_rent_money();

-- Waivers: anyone on staff may REQUEST (none/rejected → pending); only the
-- owner decides (approve_waiver) or edits a pending/decided waiver.
create or replace function public.guard_rent_waivers()
returns trigger
language plpgsql as $$
begin
  if new.waiver_status is distinct from old.waiver_status
     or new.waiver_amount is distinct from old.waiver_amount
     or new.waiver_note is distinct from old.waiver_note then
    if old.waiver_status = 'approved' and new.waiver_status = 'pending' then
      raise exception 'an approved waiver cannot be reopened';
    end if;
    if not (public.is_owner() or public.is_backend())
       and not (old.waiver_status in ('none', 'rejected') and new.waiver_status = 'pending') then
      raise exception 'only the owner can approve or change a waiver: use approve_waiver()';
    end if;
  end if;
  return new;
end;
$$;

-- record_payment: same body as 00002 plus (a) the caller must be the owner
-- or the tenant's manager, (b) a flag that lets guard_rent_money through.
create or replace function public.record_payment(
  p_rent_id uuid,
  p_amount integer,
  p_method text default 'UPI',
  p_paid_on date default current_date,
  p_note text default ''
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rent public.rent;
  v_receipt_id uuid;
  v_due integer;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'payment amount must be a positive integer rupee value';
  end if;
  if p_method is null or btrim(p_method) = '' then
    raise exception 'payment method is required';
  end if;

  select * into v_rent from public.rent where id = p_rent_id;
  if v_rent.id is null then
    raise exception 'rent record not found: %', p_rent_id;
  end if;
  if not (public.is_owner() or public.is_backend() or public.manages_tenant(v_rent.tenant_id)) then
    raise exception 'only the owner or this tenant''s manager can record a payment';
  end if;

  v_due := greatest(0,
    v_rent.due - (case when v_rent.waiver_status = 'approved'
                       then v_rent.waiver_amount else 0 end));

  perform set_config('pgm.via_payment', 'on', true);
  update public.rent
     set paid_amount = v_rent.paid_amount + p_amount,
         status = case
                    when v_rent.paid_amount + p_amount >= v_due then 'paid'
                    else 'partial'
                  end,
         paid_on = p_paid_on,
         method = p_method,
         updated_at = now()
   where id = p_rent_id;

  insert into public.receipts (tenant_id, rent_id, amount, paid_on, method, note)
  values (v_rent.tenant_id, p_rent_id, p_amount, p_paid_on, p_method, p_note)
  returning id into v_receipt_id;

  update public.rent
     set notes = case
                   when notes = '' then 'receipt:' || v_receipt_id
                   else notes || ',receipt:' || v_receipt_id
                 end,
         updated_at = now()
   where id = p_rent_id;
  perform set_config('pgm.via_payment', 'off', true);

  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (auth.uid(), 'rent', p_rent_id, 'payment',
          'Payment recorded: ₹' || p_amount || ' via ' || p_method,
          jsonb_build_object('receipt_id', v_receipt_id, 'amount', p_amount));

  return v_receipt_id;
end;
$$;

-- post_reading_charges: wrap the 00007 body with a caller check.
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'post_reading_charges_unchecked') then
    alter function public.post_reading_charges(uuid) rename to post_reading_charges_unchecked;
  end if;
end $$;
revoke all on function public.post_reading_charges_unchecked(uuid) from public, anon, authenticated;

create or replace function public.post_reading_charges(p_reading_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room uuid;
begin
  select room_id into v_room from public.readings where id = p_reading_id;
  if not (public.is_owner() or public.is_backend() or public.manages_prop(public.room_prop(v_room))) then
    raise exception 'only the owner or this PG''s manager can post meter charges';
  end if;
  return public.post_reading_charges_unchecked(p_reading_id);
end;
$$;

-- money/approval functions: signed-in staff only, never anon
revoke all on function public.record_payment(uuid, integer, text, date, text) from public, anon;
grant execute on function public.record_payment(uuid, integer, text, date, text) to authenticated;
revoke all on function public.post_reading_charges(uuid) from public, anon;
grant execute on function public.post_reading_charges(uuid) to authenticated;
revoke all on function public.approve_waiver(uuid, boolean, text) from public, anon;
grant execute on function public.approve_waiver(uuid, boolean, text) to authenticated;
revoke all on function public.review_reading(uuid, text, integer) from public, anon;
grant execute on function public.review_reading(uuid, text, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- bookings / readings / charges: managers only inside their PGs
-- ---------------------------------------------------------------------------
drop policy if exists bookings_write_staff on public.bookings;
create policy bookings_write_staff on public.bookings
  for insert with check (is_owner() or manages_prop(prop_id));
drop policy if exists bookings_update_staff on public.bookings;
create policy bookings_update_staff on public.bookings
  for update using (is_owner() or manages_prop(prop_id))
  with check (is_owner() or manages_prop(prop_id));

drop policy if exists readings_insert_staff on public.readings;
create policy readings_insert_staff on public.readings
  for insert with check (is_owner() or manages_prop(room_prop(room_id)));
drop policy if exists readings_update_staff on public.readings;
create policy readings_update_staff on public.readings
  for update using (is_owner() or manages_prop(room_prop(room_id)))
  with check (is_owner() or manages_prop(room_prop(room_id)));

drop policy if exists charges_write_staff on public.charges;
drop policy if exists charges_insert_staff on public.charges;
drop policy if exists charges_update_owner on public.charges;
drop policy if exists charges_delete_owner on public.charges;
create policy charges_insert_staff on public.charges
  for insert with check (is_owner() or manages_tenant(tenant_id));
create policy charges_update_owner on public.charges
  for update using (is_owner()) with check (is_owner());
create policy charges_delete_owner on public.charges
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- expenses / payrolls / attendance: managers add, only the owner edits/deletes
-- money rows; attendance may be corrected by managers but not deleted.
-- ---------------------------------------------------------------------------
drop policy if exists expenses_write_staff on public.expenses;
drop policy if exists expenses_insert_staff on public.expenses;
drop policy if exists expenses_change_owner on public.expenses;
create policy expenses_insert_staff on public.expenses
  for insert with check (is_owner() or is_manager());
create policy expenses_change_owner on public.expenses
  for all using (is_owner()) with check (is_owner());

drop policy if exists payrolls_write_staff on public.payrolls;
drop policy if exists payrolls_insert_staff on public.payrolls;
drop policy if exists payrolls_change_owner on public.payrolls;
create policy payrolls_insert_staff on public.payrolls
  for insert with check (is_owner() or is_manager());
create policy payrolls_change_owner on public.payrolls
  for all using (is_owner()) with check (is_owner());

drop policy if exists attendance_write_staff on public.attendance;
drop policy if exists attendance_insert_staff on public.attendance;
drop policy if exists attendance_update_staff on public.attendance;
drop policy if exists attendance_delete_owner on public.attendance;
create policy attendance_insert_staff on public.attendance
  for insert with check (is_owner() or is_manager());
create policy attendance_update_staff on public.attendance
  for update using (is_owner() or is_manager()) with check (is_owner() or is_manager());
create policy attendance_delete_owner on public.attendance
  for delete using (is_owner());
