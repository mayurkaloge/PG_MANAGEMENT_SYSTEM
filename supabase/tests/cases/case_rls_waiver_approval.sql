-- RLS: manager cannot approve a waiver (direct edit or function); owner can.
set role authenticated;
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- direct waiver-field edit is blocked by the guard trigger
select public.assert_throws(
  $$update public.rent set waiver_status = 'approved'
     where id = '30303030-3030-3030-3030-303030303032'$$,
  'manager direct waiver update must be denied');

-- the approval function itself refuses a manager
select public.assert_throws(
  $$select public.approve_waiver('30303030-3030-3030-3030-303030303032', true)$$,
  'manager approve_waiver() must be denied');

-- manager can still read the pending waiver row (their day job)
select public.assert_true(
  (select count(*) from public.rent
    where id = '30303030-3030-3030-3030-303030303032'
      and waiver_status = 'pending') = 1,
  'manager should read assigned-property rent rows');

-- manager scoped to prop1 cannot see prop2 (Beta PG) rooms
select public.assert_true(
  (select count(*) from public.rooms
    where prop_id = '66666666-6666-6666-6666-666666666666') = 0,
  'manager must NOT see rooms of unassigned properties');

-- OWNER approves through the audited function
reset role;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
set role authenticated;

select public.approve_waiver('30303030-3030-3030-3030-303030303032', true, 'owner approved in test');

select public.assert_true(
  (select waiver_status from public.rent
    where id = '30303030-3030-3030-3030-303030303032') = 'approved',
  'owner approve_waiver() must set status approved');

-- approval landed in audit with the owner's real user id
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'rent' and action = 'approval'
      and actor = '11111111-1111-1111-1111-111111111111') = 1,
  'waiver approval must be audited with the owner user id');

-- a decided waiver cannot be reopened (even by the owner)
select public.assert_throws(
  $$update public.rent set waiver_status = 'pending'
     where id = '30303030-3030-3030-3030-303030303032'$$,
  'decided waiver must not be reopenable');

select 'PASS rls_waiver_approval' as result;
