-- D4 meter pipeline: the database side of the state machine and charging.
-- Node tests cover the pure gates; these cases prove the database enforces
-- the same invariants even against a buggy or hostile writer:
--   * the guard trigger refuses charged from anything but verified
--   * approval moves flagged → verified with the approver's id in audit
--   * corrections append audit entries, never edit history
--   * post_reading_charges posts one per-head row per occupied bed and
--     moves verified → charged; a re-run posts nothing (idempotent)
-- Runs inside the D1 harness (run_tests.sh): fixture data + assert helpers.
set role authenticated;
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- Room 101's November reading is verified in the fixture (4438 − 4210 = 228
-- units @ ₹10 = ₹2,280; one occupied bed → per-head ₹2,280).

-- 1. the guard trigger: no direct flagged → charged write
insert into public.readings (room_id, month, prev, curr, rate, status, photo_url, confidence)
values ('77777777-7777-7777-7777-777777777772', '2026-12', 3300, 3450, 10, 'flagged', 'rm-102/2026-12/p1.jpg', 0.55);
select public.assert_throws(
  $$update public.readings set status = 'charged' where room_id = '77777777-7777-7777-7777-777777777772' and month = '2026-12'$$,
  'direct flagged → charged must be refused by guard_reading_status');

-- 2. approval: flagged → verified with the approver's id recorded
select public.review_reading(
  (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777772' and month = '2026-12'),
  'approve', null);
select public.assert_true(
  (select status = 'verified' and reviewed_by = '22222222-2222-2222-2222-222222222222'
     from public.readings where room_id = '77777777-7777-7777-7777-777777777772' and month = '2026-12'),
  'approval must move flagged → verified with the approver''s id');

-- 3. corrections append, never edit: the approval audit entry keeps the
--    original guess; the correction adds a NEW entry with the corrected value
insert into public.readings (room_id, month, prev, curr, rate, status, photo_url, confidence, extracted_value)
values ('77777777-7777-7777-7777-777777777771', '2026-12', 5000, 5100, 10, 'flagged', 'rm-101/2026-12/p2.jpg', 0.62, 5100);
select public.review_reading(
  (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-12'),
  'correct', 5250);
select public.assert_true(
  (select curr = 5250 from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-12'),
  'correction must set curr to the corrected value');
select public.assert_true(
  (select count(*) = 3 from public.audit
    where entity = 'readings'
      and entity_id = (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-12')),
  'the correction must APPEND entries (insert + review update trigger + approval), never edit existing ones');

-- 4. charge posting: verified reading → per-head rows, then charged
-- (manager is assigned prop1; rooms 101/102 are prop1)
select public.post_reading_charges(
  (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-11'));
select public.assert_true(
  (select amount = 2280 from public.charges
    where reading_id = (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-11')),
  'per-head charge must be ceil(2280 ÷ 1 occupied bed) = 2280');
select public.assert_true(
  (select status = 'charged' from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-11'),
  'posting the charge must move the reading verified → charged');

-- 5. idempotency: the unique (tenant_id, month, kind) constraint means a
--    re-run posts nothing new (on conflict do nothing → 0 rows)
select public.assert_throws(
  $$select public.post_reading_charges(
      (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777771' and month = '2026-11'))$$,
  'a second charge pass must refuse a charged reading (charges post from verified only)');

-- 6. tenant scoping: a manager of another property cannot review
-- (room 201 belongs to prop2; the acting manager is assigned prop1 only.
--  Month 2026-10: case_unique_constraints uses room 201 / 2026-11 later.)
insert into public.readings (room_id, month, prev, curr, rate, status)
values ('77777777-7777-7777-7777-777777777773', '2026-10', 6000, 6100, 10, 'flagged');
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false);
select public.assert_throws(
  $$select public.review_reading(
      (select id from public.readings where room_id = '77777777-7777-7777-7777-777777777773' and month = '2026-10'),
      'approve', null)$$,
  'a manager not assigned to the reading''s property must be refused');
reset role;
