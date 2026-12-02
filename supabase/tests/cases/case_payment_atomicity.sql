-- record_payment: payment + receipt write together, or not at all.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

-- 1. successful call: rent updated AND receipt issued, atomically
select public.record_payment('30303030-3030-3030-3030-303030303031', 3000, 'UPI');

select public.assert_true(
  (select paid_amount = 3000 and status = 'partial' from public.rent
    where id = '30303030-3030-3030-3030-303030303031'),
  'payment of 3000 on 7500 due must leave partial/3000');

select public.assert_true(
  (select count(*) from public.receipts
    where rent_id = '30303030-3030-3030-3030-303030303031' and amount = 3000) = 1,
  'a receipt must exist for the recorded payment');

-- 2. completing the rent marks it paid
select public.record_payment('30303030-3030-3030-3030-303030303031', 4500, 'Cash');
select public.assert_true(
  (select status from public.rent
    where id = '30303030-3030-3030-3030-303030303031') = 'paid',
  'paying the full balance must mark the rent paid');

-- receipt numbers are sequential, no max+1 race
select public.assert_true(
  (select count(*) from public.receipts
    where rent_id = '30303030-3030-3030-3030-303030303031'
      and no in ('RCP-0001', 'RCP-0002')) = 2,
  'receipt numbers must come from the sequence (RCP-0001, RCP-0002)');

-- 3. failing call (invalid amount) writes nothing
select public.assert_throws(
  $$select public.record_payment('30303030-3030-3030-3030-303030303032', 0)$$,
  'zero-amount payment must be rejected');

-- 4. mid-function failure: break the receipt default (as a migration would by
--    accident), then the receipt insert fails AFTER the rent update —
--    the whole call must roll back: no receipt, rent untouched.
reset role;  -- DDL runs as the table owner, like a real migration
alter table public.receipts alter column no drop default;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
set role authenticated;
select public.assert_throws(
  $$select public.record_payment('30303030-3030-3030-3030-303030303032', 2000, 'UPI')$$,
  'receipt insert failure must abort the whole payment call');
reset role;
alter table public.receipts
  alter column no
  set default 'RCP-' || lpad(nextval('public.receipt_no_seq')::text, 4, '0');
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
set role authenticated;

select public.assert_true(
  (select paid_amount from public.rent
    where id = '30303030-3030-3030-3030-303030303032') = 0,
  'failed payment call must leave paid_amount untouched (both or neither)');
select public.assert_true(
  (select count(*) from public.receipts
    where rent_id = '30303030-3030-3030-3030-303030303032') = 0,
  'failed payment call must leave no receipt row');

-- 5. a manager may record payments (their day job) through the function
reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false);
set role authenticated;
select public.record_payment('30303030-3030-3030-3030-303030303032', 2000, 'UPI');
select public.assert_true(
  (select paid_amount from public.rent
    where id = '30303030-3030-3030-3030-303030303032') = 2000,
  'manager must be able to record a payment via the function');

select 'PASS payment_atomicity' as result;
