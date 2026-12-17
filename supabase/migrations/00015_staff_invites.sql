-- 00015 — the owner adds managers from the app, and two holes are closed.
--
-- Holes this closes (both live before this migration):
--   1. handle_new_user took the role from sign-up metadata. Public sign-up is
--      on, and the anon key is public, so anyone could sign up as 'owner'.
--      Now a new account is a manager only through a valid owner invite;
--      everyone else is a plain 'tenant' with no tenant linked (sees nothing).
--   2. profiles_update_own_phone let any signed-in user rewrite their own row,
--      role and property_ids included. A guard trigger now lets non-owners
--      change only their phone and name.
--
-- New:
--   * profiles.name, profiles.active. A switched-off manager fails is_manager(),
--     my_property_ids(), manages_prop() and manages_tenant(), so every rule
--     that trusts the manager role stops working for them at once.
--   * staff_invites + create_staff_invite(): the owner names the person and
--     picks PGs; the app sends a link. invite_info() lets the link page greet
--     them before they have an account. Signing up with a valid invite code
--     makes the manager profile and confirms the email (the owner vouched).
--   * staff_list(): the owner's view of managers with email and last sign-in.

-- ---------------------------------------------------------------- profiles
alter table public.profiles add column if not exists name   text    not null default '';
alter table public.profiles add column if not exists active boolean not null default true;

create or replace function public.is_manager()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                 where user_id = auth.uid() and role = 'manager' and active)
$$;

create or replace function public.my_property_ids()
returns uuid[] language sql stable security definer set search_path = public as $$
  select coalesce(property_ids, '{}') from public.profiles
  where user_id = auth.uid() and role = 'manager' and active
$$;

create or replace function public.manages_prop(p_prop_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_prop_id is not null and exists (
    select 1 from public.profiles
     where user_id = auth.uid() and role = 'manager' and active
       and p_prop_id = any (property_ids)
  )
$$;

create or replace function public.manages_tenant(p_tenant_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.profiles p
    join public.tenants t on t.id = p_tenant_id
    join public.beds b on b.id = t.bed_id
    join public.rooms r on r.id = b.room_id
    where p.user_id = auth.uid()
      and p.role = 'manager' and p.active
      and r.prop_id = any (p.property_ids)
  )
$$;

-- Hole 2: who may change what in a profile row.
create or replace function public.guard_profile()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- backend jobs and the SQL editor (no signed-in user) are trusted
  if public.is_backend() or auth.uid() is null then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.role = 'owner' then
      raise exception 'an owner account can only be made by the system';
    end if;
    return new;
  end if;
  if public.is_owner() then
    if new.role = 'owner' and old.role <> 'owner' then
      raise exception 'an owner account can only be made by the system';
    end if;
    if old.user_id = auth.uid() and (new.role <> 'owner' or not new.active) then
      raise exception 'you cannot switch off or change your own owner account';
    end if;
    return new;
  end if;
  -- everyone else: own row, phone and name only
  if new.role is distinct from old.role
     or new.property_ids is distinct from old.property_ids
     or new.tenant_id is distinct from old.tenant_id
     or new.active is distinct from old.active
     or new.user_id is distinct from old.user_id then
    raise exception 'only the owner can change roles, PGs or access';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_profile on public.profiles;
create trigger guard_profile before insert or update on public.profiles
  for each row execute function public.guard_profile();

-- ----------------------------------------------------------- staff invites
create table if not exists public.staff_invites (
  id           uuid primary key default gen_random_uuid(),
  code         text not null unique default replace(gen_random_uuid()::text, '-', ''),
  name         text not null check (length(trim(name)) > 0),
  phone        text not null default '',
  property_ids uuid[] not null default '{}',
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '7 days',
  used_by      uuid,
  used_at      timestamptz,
  cancelled_at timestamptz
);
alter table public.staff_invites enable row level security;
drop policy if exists staff_invites_owner on public.staff_invites;
create policy staff_invites_owner on public.staff_invites
  for all using (public.is_owner()) with check (public.is_owner());
grant select, update on public.staff_invites to authenticated;

create or replace function public.create_staff_invite(p_name text, p_phone text, p_property_ids uuid[])
returns public.staff_invites
language plpgsql security definer set search_path = public as $$
declare v public.staff_invites;
begin
  if not public.is_owner() then
    raise exception 'only the owner can add a manager';
  end if;
  if coalesce(array_length(p_property_ids, 1), 0) = 0 then
    raise exception 'pick at least one PG for the manager';
  end if;
  if exists (select 1 from unnest(p_property_ids) x
             where not exists (select 1 from public.properties p where p.id = x)) then
    raise exception 'one of the PGs was not found';
  end if;
  insert into public.staff_invites (name, phone, property_ids)
  values (trim(p_name), coalesce(p_phone, ''), p_property_ids)
  returning * into v;
  return v;
end;
$$;

-- What the link page may know before sign-up: the name and the PG names.
create or replace function public.invite_info(p_code text)
returns table (name text, pg_names text[], valid boolean, reason text)
language sql stable security definer set search_path = public as $$
  select i.name,
         array(select p.name from public.properties p where p.id = any (i.property_ids) order by p.name),
         (i.used_at is null and i.cancelled_at is null and i.expires_at > now()),
         case when i.used_at is not null then 'used'
              when i.cancelled_at is not null then 'cancelled'
              when i.expires_at <= now() then 'expired' else '' end
  from public.staff_invites i
  where i.code = p_code
$$;

create or replace function public.staff_list()
returns table (user_id uuid, name text, phone text, email text, property_ids uuid[],
               active boolean, last_sign_in_at timestamptz, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then
    raise exception 'only the owner can see the staff list';
  end if;
  return query
    select p.user_id, p.name, p.phone, u.email::text, p.property_ids, p.active,
           u.last_sign_in_at, p.created_at
    from public.profiles p
    join auth.users u on u.id = p.user_id
    where p.role = 'manager'
    order by p.active desc, p.name;
end;
$$;

revoke all on function public.create_staff_invite(text, text, uuid[]) from public, anon;
revoke all on function public.staff_list() from public, anon;
grant execute on function public.create_staff_invite(text, text, uuid[]) to authenticated;
grant execute on function public.staff_list() to authenticated;
grant execute on function public.invite_info(text) to anon, authenticated;

-- ------------------------------------------------- new accounts (hole 1)
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare v public.staff_invites;
begin
  select * into v from public.staff_invites
   where code = new.raw_user_meta_data ->> 'invite'
     and used_at is null and cancelled_at is null and expires_at > now()
   for update;
  if found then
    insert into public.profiles (user_id, role, phone, name, property_ids)
    values (new.id, 'manager', v.phone, v.name, v.property_ids)
    on conflict (user_id) do nothing;
    update public.staff_invites set used_by = new.id, used_at = now() where id = v.id;
  else
    -- never trust a role sent by the person signing up
    insert into public.profiles (user_id, role, phone)
    values (new.id, 'tenant', coalesce(new.phone, ''))
    on conflict (user_id) do nothing;
  end if;
  return new;
end;
$$;

-- The owner vouched for an invited manager: no confirmation email needed.
create or replace function public.confirm_invited_staff()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.email_confirmed_at is null and exists (
       select 1 from public.staff_invites
        where code = new.raw_user_meta_data ->> 'invite'
          and used_at is null and cancelled_at is null and expires_at > now()) then
    new.email_confirmed_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists confirm_invited_staff on auth.users;
create trigger confirm_invited_staff before insert on auth.users
  for each row execute function public.confirm_invited_staff();
