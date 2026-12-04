-- OD-3 D1: attendance RLS matrix, double-mark rejection, audited RPC paths.
-- Runs inside the D1 harness (run_tests.sh): fixture data + assert helpers.
set role authenticated;

-- ---------------------------------------------------------------------------
-- 1. double-mark rejection: one OPEN event per tenant/day, by RPC or by row
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- the manager's confirmed face match commits one event
select e.id as ev1 from public.record_attendance(
  '10101010-1010-1010-1010-101010101010', '2026-12-04', 'face', 0.91) e \gset

select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '10101010-1010-1010-1010-101010101010'
      and local_date = '2026-12-04' and status = 'open') = 1,
  'record_attendance must write exactly one open event');

-- a second confirm (double tap, queue replay, webhook retry) is rejected
select public.assert_throws(
  $$select public.record_attendance(
      '10101010-1010-1010-1010-101010101010', '2026-12-04', 'face', 0.88)$$,
  'a second open event per tenant/day must be rejected');

-- ...and the rejection wrote nothing
select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '10101010-1010-1010-1010-101010101010'
      and local_date = '2026-12-04') = 1,
  'the rejected second mark must not write a row');

-- a bare-row bypass is equally impossible (the partial unique index, not the
-- RPC, is the enforcement point)
select public.assert_throws(
  $$insert into public.attendance_events (tenant_id, local_date, method)
    values ('10101010-1010-1010-1010-101010101010', '2026-12-04', 'manual')$$,
  'a direct second open event must violate attendance_events_one_open');

-- manual marks work and never carry a score
select e.id as ev2 from public.record_attendance(
  '20202020-2020-2020-2020-202020202020', '2026-12-04', 'manual') e \gset
select public.assert_true(
  (select method = 'manual' and match_score is null
     from public.attendance_events where id = :'ev2'),
  'a manual mark must carry no match score');
select public.assert_throws(
  $$select public.record_attendance(
      '20202020-2020-2020-2020-202020202020', '2026-12-05', 'manual', 0.7)$$,
  'a manual mark with a match score must be rejected');

-- reversed day frees the slot: the unique index is partial on status = 'open'
update public.attendance_events set status = 'reversed' where id = :'ev2';
select e.id as ev3 from public.record_attendance(
  '20202020-2020-2020-2020-202020202020', '2026-12-04', 'manual') e \gset
select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '20202020-2020-2020-2020-202020202020'
      and local_date = '2026-12-04') = 2,
  'a reversed day must allow a fresh open event');

-- the RPC path is audited (entity attendance_events, actor = the manager)
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'attendance_events' and action = 'create'
      and actor = '22222222-2222-2222-2222-222222222222') >= 2,
  'attendance commits must append audit entries with the real actor');

-- ---------------------------------------------------------------------------
-- 2. RPC authorization: who may mark attendance
-- ---------------------------------------------------------------------------
-- the owner may mark
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner
select public.record_attendance(
  '10101010-1010-1010-1010-101010101010', '2026-12-05', 'manual');
select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '10101010-1010-1010-1010-101010101010'
      and local_date = '2026-12-05') = 1,
  'the owner may record attendance');

-- a manager of another property may not
select set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333333', false); -- manager2 (prop2)
select public.assert_throws(
  $$select public.record_attendance(
      '10101010-1010-1010-1010-101010101010', '2026-12-06', 'manual')$$,
  'a manager not assigned to the tenant must be refused');

-- a tenant may not mark anyone, not even themself
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A
select public.assert_throws(
  $$select public.record_attendance(
      '10101010-1010-1010-1010-101010101010', '2026-12-06', 'manual')$$,
  'a tenant must not record attendance');

-- ---------------------------------------------------------------------------
-- 3. headcount: staff write, tenants read none
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1
select e.id as id from public.log_headcount('55555555-5555-5555-5555-555555555555', 7, 9) e \gset
select public.assert_true(
  (select captured_count = 7 and in_frame_limit = 9
     from public.headcount_events where id = :'id'),
  'log_headcount must store the count and the in-frame sample size');

select public.assert_throws(
  $$select public.log_headcount('55555555-5555-5555-5555-555555555555', -1)$$,
  'a negative headcount must be rejected');

select public.assert_throws(
  $$select public.log_headcount('66666666-6666-6666-6666-666666666666', 3)$$,
  'a manager of another property must not log headcount there');

-- RLS: tenant A sees no headcount rows at all
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A
select public.assert_true(
  (select count(*) from public.headcount_events) = 0,
  'tenants must see no headcount rows');

-- RLS: the other property's manager sees none of prop1's
select set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333333', false); -- manager2
select public.assert_true(
  (select count(*) from public.headcount_events
    where property_id = '55555555-5555-5555-5555-555555555555') = 0,
  'a manager of another property must see no headcount rows there');

-- RLS: the assigned manager and the owner see them
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1
select public.assert_true(
  (select count(*) from public.headcount_events
    where property_id = '55555555-5555-5555-5555-555555555555') >= 1,
  'the assigned manager must see their property headcount rows');
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner
select public.assert_true(
  (select count(*) from public.headcount_events) >= 1,
  'the owner must see all headcount rows');

-- ---------------------------------------------------------------------------
-- 4. attendance RLS: the tenant sees only their own rows
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A
select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '10101010-1010-1010-1010-101010101010') >= 1,
  'tenant A must see their own attendance rows');
select public.assert_true(
  (select count(*) from public.attendance_events
    where tenant_id = '20202020-2020-2020-2020-202020202020') = 0,
  'tenant A must NOT see tenant B attendance rows');

-- tenant cannot write attendance by any path
select public.assert_throws(
  $$insert into public.attendance_events (tenant_id, local_date, method)
    values ('10101010-1010-1010-1010-101010101010', '2026-12-07', 'manual')$$,
  'tenant insert into attendance_events must be denied');

reset role;
select 'PASS attendance_headcount' as result;
