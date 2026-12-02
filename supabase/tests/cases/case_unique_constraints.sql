-- Unique constraints: the MVP's silent duplicates become hard database errors.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

-- duplicate room-month reading is impossible (R1 §3)
select public.assert_throws(
  $$insert into public.readings (room_id, month, prev, curr, rate)
    values ('77777777-7777-7777-7777-777777777771', '2026-11', 4400, 4600, 10)$$,
  'duplicate room-month reading must be rejected');

-- reversed reading is unrepresentable (MVP silently billed ₹0)
select public.assert_throws(
  $$insert into public.readings (room_id, month, prev, curr, rate)
    values ('77777777-7777-7777-7777-777777777772', '2026-11', 5000, 4900, 10)$$,
  'reversed reading (curr < prev) must be rejected');

-- duplicate tenant-month rent row is impossible (R1 §1/§5)
select public.assert_throws(
  $$insert into public.rent (tenant_id, month, due, due_date)
    values ('10101010-1010-1010-1010-101010101010', '2026-12', 7500, '2026-12-05')$$,
  'duplicate tenant-month rent row must be rejected');

-- duplicate staff-date attendance is impossible
insert into public.attendance (staff_id, date, status)
select id, '2026-12-01', 'present' from public.staff limit 1;
select public.assert_throws(
  $$insert into public.attendance (staff_id, date, status)
    select id, '2026-12-01', 'leave' from public.staff limit 1$$,
  'duplicate staff-date attendance must be rejected');

-- duplicate staff-month payroll is impossible
insert into public.staff (name, role, salary) values ('Test Cook', 'Cook', 10000);
insert into public.payrolls (staff_id, month, amount)
select id, '2026-11', 10000 from public.staff where name = 'Test Cook';
select public.assert_throws(
  $$insert into public.payrolls (staff_id, month, amount)
    select id, '2026-11', 10000 from public.staff where name = 'Test Cook'$$,
  'duplicate staff-month payroll must be rejected');

-- duplicate meal booking (tenant, date, meal) is impossible
insert into public.meal_bookings (tenant_id, date, meal)
values ('10101010-1010-1010-1010-101010101010', '2026-12-02', 'dinner');
select public.assert_throws(
  $$insert into public.meal_bookings (tenant_id, date, meal)
    values ('10101010-1010-1010-1010-101010101010', '2026-12-02', 'dinner')$$,
  'duplicate tenant-date-meal booking must be rejected');

-- one open waiver per rent month: the slot IS the rent row (unique per
-- tenant+month), so a second open waiver for the same month is unrepresentable
select public.assert_throws(
  $$insert into public.rent (tenant_id, month, due, due_date, waiver_status, waiver_amount)
    values ('10101010-1010-1010-1010-101010101010', '2026-12', 7500, '2026-12-05',
            'pending', 300)$$,
  'second open waiver for the same rent month must be blocked at the constraint level');

-- a rejected waiver does not hold the slot: another request may follow
insert into public.rent (tenant_id, month, due, due_date, waiver_status, waiver_amount)
values ('20202020-2020-2020-2020-202020202020', '2027-01', 7000, '2027-01-05',
        'rejected', 300);
update public.rent set waiver_status = 'none', waiver_amount = 0
 where tenant_id = '20202020-2020-2020-2020-202020202020' and month = '2027-01';
insert into public.rent (tenant_id, month, due, due_date, waiver_status, waiver_amount)
values ('20202020-2020-2020-2020-202020202020', '2027-02', 7000, '2027-02-05',
        'pending', 300);
select public.assert_true(
  (select count(*) from public.rent
    where tenant_id = '20202020-2020-2020-2020-202020202020' and month = '2027-02'
      and waiver_status in ('pending', 'approved')) = 1,
  'a rejected waiver frees the open-waiver slot');

-- only verified readings may be charged (human-review invariant, D4 ground rule)
insert into public.readings (room_id, month, prev, curr, rate, status)
values ('77777777-7777-7777-7777-777777777773', '2026-11', 5000, 5150, 10, 'submitted');
select public.assert_throws(
  $$update public.readings set status = 'charged'
     where room_id = '77777777-7777-7777-7777-777777777773' and month = '2026-11'$$,
  'charging an unverified reading must be refused');

select 'PASS unique_constraints' as result;
