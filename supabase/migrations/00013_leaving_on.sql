-- 00013: a tenant can give notice. "Leaving on" is the day they plan to
-- move out; until then they stay active and the bed stays theirs. Home and
-- the monthly report use it to show beds that will become free.
-- Additive and nullable: nothing existing changes.

alter table public.tenants
  add column if not exists leaving_on date,
  add column if not exists leaving_note text not null default '';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'tenants_leaving_after_joining') then
    alter table public.tenants add constraint tenants_leaving_after_joining
      check (leaving_on is null or leaving_on >= joined_on);
  end if;
end $$;
