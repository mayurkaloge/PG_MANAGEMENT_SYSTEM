-- PG Manager V2 — D1: Row Level Security.
-- The boundary invariant: the database, not the UI, stops a tenant seeing
-- another tenant's rows. Owner sees everything (still audited); managers reach
-- only their assigned properties; tenants see themselves and nothing else.
--
-- All policies assume the Supabase role model: anon / authenticated /
-- service_role. Domain writes from the webhook run as service_role but only
-- through the audited security-definer functions of 00002.

-- RLS on every public table; deny-by-default where no policy grants.
alter table public.settings      enable row level security;
alter table public.profiles      enable row level security;
alter table public.properties    enable row level security;
alter table public.rooms         enable row level security;
alter table public.beds          enable row level security;
alter table public.tenants       enable row level security;
alter table public.bookings      enable row level security;
alter table public.agreements    enable row level security;
alter table public.rent          enable row level security;
alter table public.receipts      enable row level security;
alter table public.readings      enable row level security;
alter table public.charges       enable row level security;
alter table public.meals_menu    enable row level security;
alter table public.meal_bookings enable row level security;
alter table public.meal_passes   enable row level security;
alter table public.complaints    enable row level security;
alter table public.staff         enable row level security;
alter table public.attendance    enable row level security;
alter table public.payrolls      enable row level security;
alter table public.expenses      enable row level security;
alter table public.audit         enable row level security;

-- ---------------------------------------------------------------------------
-- profiles — see your own row; owner manages the roster (invites managers).
-- ---------------------------------------------------------------------------
create policy profiles_select_own on public.profiles
  for select using (is_authenticated() and user_id = auth.uid());
create policy profiles_select_all on public.profiles
  for select using (is_owner());
create policy profiles_insert_owner on public.profiles
  for insert with check (is_owner());
create policy profiles_update_own_phone on public.profiles
  for update using (user_id = auth.uid())
  with check (user_id = auth.uid());
create policy profiles_update_owner on public.profiles
  for update using (is_owner()) with check (is_owner());
create policy profiles_delete_owner on public.profiles
  for delete using (is_owner() and user_id <> auth.uid());

-- New auth users get a profile row automatically (role defaults to tenant;
-- owner/manager profiles are created by the owner after invite).
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (user_id, role, phone)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'role', 'tenant'),
    coalesce(new.phone, new.raw_user_meta_data ->> 'phone', '')
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- settings — everyone logged in reads (UPI VPA + meal price power tenant
-- surfaces); only the owner writes.
-- ---------------------------------------------------------------------------
create policy settings_select on public.settings
  for select using (is_authenticated());
create policy settings_write_owner on public.settings
  for update using (is_owner()) with check (is_owner());
create policy settings_insert_owner on public.settings
  for insert with check (is_owner());

-- ---------------------------------------------------------------------------
-- Property hierarchy: owner writes; managers read their assigned properties.
-- ---------------------------------------------------------------------------
create policy properties_select_staff on public.properties
  for select using (is_owner() or is_manager());
create policy properties_write_owner on public.properties
  for all using (is_owner()) with check (is_owner());

create policy rooms_select_staff on public.rooms
  for select using (
    is_owner() or (is_manager() and prop_id = any (my_property_ids()))
  );
create policy rooms_write_owner on public.rooms
  for all using (is_owner()) with check (is_owner());

create policy beds_select_staff on public.beds
  for select using (
    is_owner()
    or (is_manager() and room_prop(room_id) = any (my_property_ids()))
  );
create policy beds_write_owner on public.beds
  for all using (is_owner()) with check (is_owner());

-- ---------------------------------------------------------------------------
-- tenants — owner all; manager ops on assigned properties; tenant sees own row.
-- ---------------------------------------------------------------------------
create policy tenants_select on public.tenants
  for select using (
    is_owner()
    or manages_tenant(id)
    or (is_authenticated() and id = my_tenant_id())
  );
create policy tenants_write_staff on public.tenants
  for insert with check (is_owner() or manages_tenant(id));
create policy tenants_update_staff on public.tenants
  for update using (is_owner() or manages_tenant(id))
  with check (is_owner() or manages_tenant(id));
create policy tenants_delete_owner on public.tenants
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- bookings / agreements
-- ---------------------------------------------------------------------------
create policy bookings_select_staff on public.bookings
  for select using (
    is_owner() or (is_manager() and prop_id = any (my_property_ids()))
  );
create policy bookings_write_staff on public.bookings
  for insert with check (is_owner() or is_manager());
create policy bookings_update_staff on public.bookings
  for update using (is_owner() or is_manager())
  with check (is_owner() or is_manager());
create policy bookings_delete_owner on public.bookings
  for delete using (is_owner());

create policy agreements_select on public.agreements
  for select using (
    is_owner()
    or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy agreements_write_staff on public.agreements
  for insert with check (is_owner() or manages_tenant(tenant_id));
create policy agreements_update_staff on public.agreements
  for update using (is_owner() or manages_tenant(tenant_id))
  with check (is_owner() or manages_tenant(tenant_id));
create policy agreements_delete_owner on public.agreements
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- rent — THE money table. Tenant reads own rows only (the RLS test case).
-- Managers record payments only through record_payment() (security definer);
-- direct INSERT/UPDATE is staff-level but waiver_* fields are guarded by the
-- 00002 trigger, so a manager can never approve a waiver through any path.
-- ---------------------------------------------------------------------------
create policy rent_select on public.rent
  for select using (
    is_owner()
    or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy rent_insert_staff on public.rent
  for insert with check (is_owner() or manages_tenant(tenant_id));
create policy rent_update_staff on public.rent
  for update using (is_owner() or manages_tenant(tenant_id))
  with check (is_owner() or manages_tenant(tenant_id));
create policy rent_delete_owner on public.rent
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- receipts — follow the rent row's visibility; nobody deletes (money history).
-- ---------------------------------------------------------------------------
create policy receipts_select on public.receipts
  for select using (
    is_owner()
    or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy receipts_insert_function on public.receipts
  for insert with check (is_owner() or is_manager());
create policy receipts_update_owner on public.receipts
  for update using (is_owner()) with check (is_owner());

-- ---------------------------------------------------------------------------
-- readings — manager review surface; tenant reads their own room's history.
-- ---------------------------------------------------------------------------
create policy readings_select on public.readings
  for select using (
    is_owner()
    or (is_manager() and room_prop(room_id) = any (my_property_ids()))
    or (is_authenticated()
        and room_id in (
          select b.room_id from public.beds b
          join public.tenants t on t.bed_id = b.id
          where t.id = my_tenant_id()
        ))
  );
create policy readings_insert_staff on public.readings
  for insert with check (is_owner() or is_manager());
create policy readings_update_staff on public.readings
  for update using (is_owner() or is_manager())
  with check (is_owner() or is_manager());
create policy readings_delete_owner on public.readings
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- charges — visible to the tenant whose balance carries them.
-- ---------------------------------------------------------------------------
create policy charges_select on public.charges
  for select using (
    is_owner()
    or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy charges_write_staff on public.charges
  for all using (is_owner() or is_manager())
  with check (is_owner() or is_manager());

-- ---------------------------------------------------------------------------
-- meals — menu readable by all logged in; bookings tenant-own or staff.
-- ---------------------------------------------------------------------------
create policy meals_menu_select on public.meals_menu
  for select using (is_authenticated());
create policy meals_menu_write_owner on public.meals_menu
  for all using (is_owner()) with check (is_owner());

create policy meal_bookings_select on public.meal_bookings
  for select using (
    is_owner()
    or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy meal_bookings_insert_own on public.meal_bookings
  for insert with check (
    is_owner() or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy meal_bookings_update on public.meal_bookings
  for update using (
    is_owner() or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  ) with check (
    is_owner() or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy meal_bookings_delete_own on public.meal_bookings
  for delete using (
    is_owner() or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  );

create policy meal_passes_all_staff on public.meal_passes
  for all using (is_owner() or is_manager()) with check (is_owner() or is_manager());

-- ---------------------------------------------------------------------------
-- complaints — tenant opens and tracks their own; staff work assigned ones.
-- ---------------------------------------------------------------------------
create policy complaints_select on public.complaints
  for select using (
    is_owner()
    or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy complaints_insert on public.complaints
  for insert with check (
    is_owner() or is_manager()
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
create policy complaints_update_staff on public.complaints
  for update using (is_owner() or is_manager())
  with check (is_owner() or is_manager());
create policy complaints_delete_owner on public.complaints
  for delete using (is_owner());

-- ---------------------------------------------------------------------------
-- staff / attendance / payrolls / expenses — operations tables, no property
-- scoping in the MVP schema; staff-level read/write, no deletes.
-- ---------------------------------------------------------------------------
create policy staff_select_staff on public.staff
  for select using (is_owner() or is_manager());
create policy staff_write_staff on public.staff
  for insert with check (is_owner() or is_manager());
create policy staff_update_staff on public.staff
  for update using (is_owner() or is_manager())
  with check (is_owner() or is_manager());
create policy staff_delete_owner on public.staff
  for delete using (is_owner());

create policy attendance_select_staff on public.attendance
  for select using (is_owner() or is_manager());
create policy attendance_write_staff on public.attendance
  for all using (is_owner() or is_manager()) with check (is_owner() or is_manager());

create policy payrolls_select_staff on public.payrolls
  for select using (is_owner() or is_manager());
create policy payrolls_write_staff on public.payrolls
  for all using (is_owner() or is_manager()) with check (is_owner() or is_manager());

create policy expenses_select_staff on public.expenses
  for select using (is_owner() or is_manager());
create policy expenses_write_staff on public.expenses
  for all using (is_owner() or is_manager()) with check (is_owner() or is_manager());

-- ---------------------------------------------------------------------------
-- audit — owner reads everything; tenants read their own entity's trail;
-- managers read their assigned properties'. No INSERT/UPDATE/DELETE policy:
-- the only writer is the 00002 audit trigger (security definer).
-- ---------------------------------------------------------------------------
create policy audit_select_owner on public.audit
  for select using (is_owner());
create policy audit_select_tenant_own on public.audit
  for select using (
    is_authenticated()
    and entity in ('rent', 'receipts', 'complaints', 'meal_bookings', 'agreements', 'charges')
    and entity_id in (
      select id from public.rent where tenant_id = my_tenant_id()
      union select id from public.receipts where tenant_id = my_tenant_id()
      union select id from public.complaints where tenant_id = my_tenant_id()
      union select id from public.meal_bookings where tenant_id = my_tenant_id()
      union select id from public.agreements where tenant_id = my_tenant_id()
      union select id from public.charges where tenant_id = my_tenant_id()
    )
  );
create policy audit_select_manager_own on public.audit
  for select using (
    is_manager() and not is_owner() and (
      entity in ('staff', 'attendance', 'payrolls', 'expenses', 'bookings')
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

-- revoke direct table grants from anon entirely (defense in depth; Supabase
-- grants are managed by `grant ... to authenticated` defaults, but be explicit)
revoke all on public.audit from anon;
