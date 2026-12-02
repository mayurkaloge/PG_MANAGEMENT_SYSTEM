-- PG Manager V2 — D1: audited functions.
-- * audit trigger: every entity mutation appends an audit row whose actor is
--   auth.uid() — the MVP hardcoded 'Owner' (store.js:8).
-- * record_payment: payment + receipt in ONE transaction (the MVP wrote the pair
--   separately; a crash between them orphaned money — R1 §2).
-- * waiver approval: owner-only via a security-definer function plus a guard
--   trigger, so a manager cannot approve a waiver through any path.

-- ---------------------------------------------------------------------------
-- Role helpers (see definitions above)
-- ---------------------------------------------------------------------------
-- Role helpers. SECURITY DEFINER on purpose: they read public.profiles from
-- inside other policies, and definer ownership (postgres) breaks the RLS
-- self-reference recursion a plain INVOKER read would cause.
-- ---------------------------------------------------------------------------
create or replace function public.my_profile()
returns public.profiles
language sql stable
security definer
set search_path = public
as $$
  select * from public.profiles where user_id = auth.uid()
$$;

create or replace function public.is_owner()
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles
                 where user_id = auth.uid() and role = 'owner')
$$;

create or replace function public.my_role()
returns text
language sql stable
security definer
set search_path = public
as $$
  select role from public.profiles where user_id = auth.uid()
$$;

create or replace function public.my_property_ids()
returns uuid[]
language sql stable
security definer
set search_path = public
as $$
  select coalesce(property_ids, '{}') from public.profiles
  where user_id = auth.uid() and role = 'manager'
$$;

create or replace function public.is_manager()
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles
                 where user_id = auth.uid() and role = 'manager')
$$;

create or replace function public.my_tenant_id()
returns uuid
language sql stable
security definer
set search_path = public
as $$
  select tenant_id from public.profiles where user_id = auth.uid() and role = 'tenant'
$$;

create or replace function public.manages_tenant(p_tenant_id uuid)
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    join public.tenants t on t.id = p_tenant_id
    join public.beds b on b.id = t.bed_id
    join public.rooms r on r.id = b.room_id
    where p.user_id = auth.uid()
      and p.role = 'manager'
      and r.prop_id = any (p.property_ids)
  )
$$;

-- Property of a room / bed / tenant row — definer so policies can resolve
-- ownership chains without tripping RLS on rooms/beds/tenants themselves.
create or replace function public.room_prop(p_room_id uuid)
returns uuid
language sql stable
security definer
set search_path = public
as $$
  select prop_id from public.rooms where id = p_room_id
$$;

create or replace function public.bed_prop(p_bed_id uuid)
returns uuid
language sql stable
security definer
set search_path = public
as $$
  select room_prop(room_id) from public.beds where id = p_bed_id
$$;

create or replace function public.tenant_prop(p_tenant_id uuid)
returns uuid
language sql stable
security definer
set search_path = public
as $$
  select bed_prop(bed_id) from public.tenants where id = p_tenant_id
$$;

-- True when the caller's token identifies a real logged-in user (a Supabase
-- access token always carries the sub claim; anon tokens do not).
create or replace function public.is_authenticated()
returns boolean
language sql stable as $$
  select auth.uid() is not null
$$;


-- Audit trigger — append-only, real actor.
-- SECURITY DEFINER so the insert bypasses RLS on audit (no write policy grants
-- anyone a direct write); the function is the only writer.
-- ---------------------------------------------------------------------------
create or replace function public.audit_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_action text;
  v_summary text;
begin
  v_action := case tg_op
                when 'INSERT' then 'create'
                when 'UPDATE' then 'update'
                when 'DELETE' then 'delete'
              end;
  v_summary := tg_table_name || ' ' || v_action;
  if tg_op = 'DELETE' then
    insert into public.audit (actor, entity, entity_id, action, summary, data)
    values (v_actor, tg_table_name, old.id, v_action, v_summary, to_jsonb(old));
  else
    insert into public.audit (actor, entity, entity_id, action, summary, data)
    values (v_actor, tg_table_name, new.id, v_action, v_summary, to_jsonb(new));
  end if;
  return coalesce(new, old);
end;
$$;

-- History is append-only: no one edits or deletes audit rows. Migrations may
-- opt out explicitly via `set local app.allow_audit_rewrite = 'on'`.
create or replace function public.forbid_audit_rewrite()
returns trigger
language plpgsql as $$
begin
  if coalesce(current_setting('app.allow_audit_rewrite', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  raise exception 'audit is append-only: % is not permitted (append a correcting entry instead)', tg_op;
end;
$$;

create trigger audit_append_only
  before update or delete on public.audit
  for each row execute function public.forbid_audit_rewrite();

-- Attach the audit trigger to every entity table (not audit itself, not
-- profiles — profile writes are Supabase-Auth-managed and not domain history).
do $$
declare
  t text;
begin
  foreach t in array array[
    'properties', 'rooms', 'beds', 'tenants', 'bookings', 'agreements', 'rent',
    'receipts', 'readings', 'charges', 'meals_menu', 'meal_bookings',
    'meal_passes', 'complaints', 'staff', 'attendance', 'payrolls', 'expenses'
  ]
  loop
    execute format(
      'create trigger audit_%s_row after insert or update or delete on public.%I
       for each row execute function public.audit_row()', t, t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- record_payment — the atomic money path.
-- Updates the rent record and issues the receipt inside one transaction; any
-- failure rolls back BOTH (the MVP's crash-between-writes orphaned money).
-- Rent status follows the MVP rules: full (after approved waiver) → 'paid',
-- partial → 'partial' (store.js rentBalance).
-- ---------------------------------------------------------------------------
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

  v_due := greatest(0,
    v_rent.due - (case when v_rent.waiver_status = 'approved'
                       then v_rent.waiver_amount else 0 end));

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

  -- receipt issuance is inside the same transaction — both or neither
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

  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (auth.uid(), 'rent', p_rent_id, 'payment',
          'Payment recorded: ₹' || p_amount || ' via ' || p_method,
          jsonb_build_object('receipt_id', v_receipt_id, 'amount', p_amount));

  return v_receipt_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Waiver approval — owner-only decision (MVP flow carried over; managers and
-- tenants may never approve). The security-definer function is the audited
-- path; guard_rent_waivers blocks direct column edits by non-owners.
-- ---------------------------------------------------------------------------
create or replace function public.approve_waiver(
  p_rent_id uuid,
  p_approve boolean,
  p_note text default ''
)
returns public.rent
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rent public.rent;
begin
  if not public.is_owner() then
    raise exception 'waiver approval requires the owner role';
  end if;

  select * into v_rent from public.rent where id = p_rent_id;
  if v_rent.id is null then
    raise exception 'rent record not found: %', p_rent_id;
  end if;
  if v_rent.waiver_status <> 'pending' then
    raise exception 'no pending waiver on rent record %', p_rent_id;
  end if;

  update public.rent
     set waiver_status = case when p_approve then 'approved' else 'rejected' end,
         waiver_note = coalesce(p_note, v_rent.waiver_note),
         updated_at = now()
   where id = p_rent_id
   returning * into v_rent;

  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (auth.uid(), 'rent', p_rent_id, 'approval',
          'Waiver ' || case when p_approve then 'approved' else 'rejected' end
          || ': ₹' || v_rent.waiver_amount,
          to_jsonb(v_rent));

  return v_rent;
end;
$$;

-- Direct UPDATE guard: only the owner may change waiver_* fields; even an
-- owner cannot move waiver_status backwards to 'pending' once decided.
create or replace function public.guard_rent_waivers()
returns trigger
language plpgsql as $$
begin
  if new.waiver_status is distinct from old.waiver_status
     or new.waiver_amount is distinct from old.waiver_amount
     or new.waiver_note is distinct from old.waiver_note then
    if not public.is_owner() then
      raise exception 'waiver fields are owner-only: use approve_waiver()';
    end if;
    if old.waiver_status in ('approved', 'rejected')
       and new.waiver_status = 'pending' then
      raise exception 'a decided waiver cannot be reopened';
    end if;
  end if;
  return new;
end;
$$;

create trigger guard_rent_waivers
  before update on public.rent
  for each row execute function public.guard_rent_waivers();

-- Setting waiver_status = 'pending' (a request) is owner/manager flow too;
-- allow pending-requests via the same owner-only rule for simplicity: a
-- request is created directly by owner/manager insert of the rent row or an
-- update from 'none' — the guard already requires the owner. Managers request
-- through the app's normal channel and the owner decides.

-- ---------------------------------------------------------------------------
-- Reading gate — the minimum D1-side enforcement for the meter pipeline:
-- status may only reach 'charged' from 'verified' (charges are posted from
-- VERIFIED readings only, per the human-review invariant).
-- ---------------------------------------------------------------------------
create or replace function public.guard_reading_status()
returns trigger
language plpgsql as $$
begin
  if new.status = 'charged' and old.status is distinct from 'verified'
     and old.status is distinct from 'charged' then
    raise exception 'a reading can only be charged after verification';
  end if;
  return new;
end;
$$;

create trigger guard_reading_status
  before update on public.readings
  for each row execute function public.guard_reading_status();
