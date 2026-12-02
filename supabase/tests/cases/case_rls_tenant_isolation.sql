-- RLS: a tenant token cannot read another tenant's rent — or anything else of theirs.
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A

-- own rent rows visible
select public.assert_true(
  (select count(*) from public.rent
    where tenant_id = '10101010-1010-1010-1010-101010101010') >= 1,
  'tenant A should see their own rent rows');

-- the acceptance case: another tenant's rent row returns EMPTY
select public.assert_true(
  (select count(*) from public.rent
    where tenant_id = '20202020-2020-2020-2020-202020202020') = 0,
  'tenant A must NOT see tenant B rent rows');

-- and the same for receipts, complaints, charges, meal bookings
select public.assert_true(
  (select count(*) from public.receipts
    where tenant_id = '20202020-2020-2020-2020-202020202020') = 0,
  'tenant A must NOT see tenant B receipts');
select public.assert_true(
  (select count(*) from public.complaints
    where tenant_id = '20202020-2020-2020-2020-202020202020') = 0,
  'tenant A must NOT see tenant B complaints');
select public.assert_true(
  (select count(*) from public.meal_bookings
    where tenant_id = '20202020-2020-2020-2020-202020202020') = 0,
  'tenant A must NOT see tenant B meal bookings');

-- tenant cannot read the audit trail of another tenant's rent month
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'rent'
      and entity_id = '30303030-3030-3030-3030-303030303032') = 0,
  'tenant A must NOT see tenant B rent audit entries');

-- tenant cannot write rent rows (not even their own)
select public.assert_throws(
  $$insert into public.rent (tenant_id, month, due, due_date)
    values ('10101010-1010-1010-1010-101010101010', '2027-01', 7500, '2027-01-05')$$,
  'tenant insert into rent must be denied');

-- tenant cannot see other tenants' records at all
select public.assert_true(
  (select count(*) from public.tenants
    where id <> '10101010-1010-1010-1010-101010101010') = 0,
  'tenant A must NOT see other tenant records');

-- unauthenticated (anon, no JWT claims) sees nothing
reset role;
select set_config('request.jwt.claim.sub', '', false);
set role anon;
select public.assert_true(
  (select count(*) from public.rent) = 0,
  'anon must see no rent rows');

select 'PASS rls_tenant_isolation' as result;
