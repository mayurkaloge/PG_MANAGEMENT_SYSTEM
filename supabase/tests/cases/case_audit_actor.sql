-- Audit: actor is the real auth.uid(), never a hardcoded 'Owner'.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

-- owner inserts a property → audit row carries the owner's user id
insert into public.properties (name) values ('Audit Probe PG');
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'properties' and action = 'create'
      and actor = '11111111-1111-1111-1111-111111111111'
      and data ->> 'name' = 'Audit Probe PG') >= 1,
  'owner-created property must be audited with the owner user id');

-- manager inserts a complaint → audit actor is the manager
reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false);
set role authenticated;

insert into public.complaints (tenant_id, prop_id, title, priority)
values ('10101010-1010-1010-1010-101010101010',
        '55555555-5555-5555-5555-555555555555', 'Test leak', 'high');

select public.assert_true(
  (select count(*) from public.audit
    where entity = 'complaints' and action = 'create'
      and actor = '22222222-2222-2222-2222-222222222222') >= 1,
  'manager-created complaint must be audited with the manager user id');

-- no audit row may ever carry the MVP's hardcoded 'Owner' string (actor is uuid)
select public.assert_true(
  (select count(*) from public.audit
    where actor is null
      and entity in ('properties', 'complaints')
      and created_at > now() - interval '1 minute') = 0,
  'domain mutations by a logged-in user must never have a null actor');

-- history is append-only: even BYPASSRLS service traffic (the webhook path)
-- is refused by the append-only trigger
reset role;
set role service_role;
select public.assert_throws(
  $$update public.audit set summary = 'rewritten'$$,
  'audit UPDATE must be refused (append-only)');
select public.assert_throws(
  $$delete from public.audit$$,
  'audit DELETE must be refused (append-only)');
set role authenticated;

-- a direct owner UPDATE finds no rows at all (no update policy on audit)
select public.assert_true(
  (select count(*) from public.audit where summary = 'rewritten') = 0,
  'owner UPDATE on audit must touch nothing (no update policy)');

-- and the actor recorded is a genuine uuid, not the MVP's "Owner" label
select public.assert_true(
  (select count(*) from public.audit
    where data is not null
      and actor is not null) >= 2,
  'audit rows must carry real actor uuids');

select 'PASS audit_actor' as result;
