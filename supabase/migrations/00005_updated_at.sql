-- PG Manager V2 — D2: optimistic-concurrency token on every entity table.
--
-- D2 replaces the MVP's whole-blob localStorage writes with per-row server
-- writes from multiple sessions (owner, manager, tenant, webhook). The spec's
-- D2 acceptance requires "no silent overwrite" on a conflicting edit. That
-- needs a per-row concurrency token the client can compare: updated_at.
--
-- Only `rent` and `settings` carried updated_at after D1; this migration adds
-- it to every entity table that lacked it, with a trigger keeping it honest
-- (client-supplied values can never fake it).

-- Client writes must never set updated_at themselves — the trigger owns it.
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  -- every entity table except `rent` and `settings` (already have the column
  -- from 00001) and `audit` (append-only, written once)
  foreach t in array array[
    'properties', 'rooms', 'beds', 'tenants', 'bookings', 'agreements',
    'receipts', 'readings', 'charges', 'meals_menu', 'meal_bookings',
    'meal_passes', 'complaints', 'staff', 'attendance', 'payrolls', 'expenses'
  ]
  loop
    execute format('alter table public.%I add column if not exists updated_at timestamptz not null default now()', t);
    execute format('drop trigger if exists touch_%s_updated_at on public.%I', t, t);
    execute format(
      'create trigger touch_%s_updated_at before update on public.%I
       for each row execute function public.touch_updated_at()', t, t);
  end loop;
end;
$$;

-- rent and settings already have the column; give them the same owned-by-trigger
-- guarantee (their 00001 definition defaults it but any trigger was absent).
do $$
declare
  t text;
begin
  foreach t in array array['rent', 'settings']
  loop
    execute format('drop trigger if exists touch_%s_updated_at on public.%I', t, t);
    execute format(
      'create trigger touch_%s_updated_at before update on public.%I
       for each row execute function public.touch_updated_at()', t, t);
  end loop;
end;
$$;
