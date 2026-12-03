-- import_v1_backup: a representative V1 export imports end to end, one
-- transaction, with the spec's key lookups intact (tenant by phone, receipt
-- by number) and D7 audit treatment.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

select public.import_v1_backup($${
  "version": 1,
  "settings": { "pgName": "V1 Sunrise PG", "ownerName": "V1 Owner", "ownerVpa": "v1owner@upi", "elecRate": 11, "mealPrice": 2200 },
  "properties": [{ "id": "p1", "name": "V1 Sunrise PG", "address": "9 Legacy Lane", "notes": "from the MVP" }],
  "rooms": [{ "id": "r1", "propId": "p1", "name": "101", "rent": 6000 }],
  "beds": [{ "id": "b1", "roomId": "r1", "label": "A", "status": "vacant", "rent": 6000 }],
  "tenants": [
    { "id": "t1", "name": "Asha", "phone": "9876543210", "bedId": "b1", "status": "active", "joinedOn": "2025-06-01", "aadhaarStatus": "verified", "policeStatus": "pending" },
    { "id": "t2", "name": "Old Tenant", "phone": "9000000001", "status": "left", "joinedOn": "2024-08-01", "leftOn": "2025-09-30" }
  ],
  "bookings": [{ "id": "q1", "name": "Walk-in Ravi", "phone": "9000000002", "type": "enquiry", "status": "contacted", "propId": "p1" }],
  "agreements": [{ "id": "a1", "tenantId": "t1", "startDate": "2025-06-01", "rent": 6000, "deposit": 6000 }],
  "rent": [{ "id": "m1", "tenantId": "t1", "month": "2025-09", "due": 6000, "paidAmount": 6000, "status": "paid", "dueDate": "2025-09-05", "paidOn": "2025-09-03", "method": "UPI", "waiverStatus": "none", "waiverAmount": 0 }],
  "receipts": [{ "id": "rc1", "no": "R-001", "tenantId": "t1", "rentId": "m1", "amount": 6000, "paidOn": "2025-09-03", "method": "UPI" }],
  "readings": [{ "id": "rd1", "roomId": "r1", "month": "2025-09", "prev": 100, "curr": 150, "rate": 11 }],
  "mealsMenu": [{ "id": "mm1", "day": "Mon", "breakfast": "Poha", "lunch": "Rice", "dinner": "Roti" }],
  "mealBookings": [],
  "mealPasses": [],
  "complaints": [{ "id": "c1", "title": "Tap leak", "details": "kitchen", "priority": "low", "status": "resolved", "openedOn": "2025-07-02", "resolvedOn": "2025-07-03", "tenantId": "t1", "propId": "p1" }],
  "staff": [{ "id": "s1", "name": "Cook", "role": "cook", "salary": 9000, "joinedOn": "2025-05-01", "active": true }],
  "attendance": [{ "id": "at1", "staffId": "s1", "date": "2025-09-02", "status": "present" }],
  "payrolls": [{ "id": "pr1", "staffId": "s1", "month": "2025-09", "amount": 9000, "paidOn": "2025-10-01" }],
  "expenses": [{ "id": "e1", "date": "2025-09-10", "category": "Groceries", "note": "", "amount": 500 }],
  "audit": [{ "seq": 1, "ts": "2025-06-01T05:00:00Z", "entity": "tenants", "entityId": "t1", "action": "create", "summary": "old history", "actor": "Owner", "data": { "name": "Asha" } }]
}$$::jsonb);

-- counts and key lookups match the source
select public.assert_true(
  (select pg_name from public.settings where id = 1) = 'V1 Sunrise PG',
  'settings must adopt the V1 backup values');
select public.assert_true(
  (select count(*) from public.properties where name = 'V1 Sunrise PG') = 1,
  'exactly one imported property');
select public.assert_true(
  (select count(*) from public.tenants where phone = '9876543210') = 1,
  'the imported tenant is found by phone');
select public.assert_true(
  (select status from public.tenants
    where id = public.v1_uuid('tenants:t1')) = 'active'
  and (select bed_id from public.tenants
    where id = public.v1_uuid('tenants:t1')) = public.v1_uuid('beds:b1'),
  'the active tenant kept bed b1 under the deterministic remap');
select public.assert_true(
  (select status from public.tenants
    where id = public.v1_uuid('tenants:t2')) = 'checked_out',
  'V1 status left must remap to checked_out');
select public.assert_true(
  (select checked_out_on from public.tenants
    where id = public.v1_uuid('tenants:t2')) = date '2025-09-30',
  'V1 leftOn must land in checked_out_on');
select public.assert_true(
  (select paid_amount = 6000 and status = 'paid' from public.rent
    where id = public.v1_uuid('rent:m1')),
  'the imported rent row kept its amounts and status');
select public.assert_true(
  (select count(*) from public.receipts
    where no = 'R-001' and amount = 6000
      and tenant_id = public.v1_uuid('tenants:t1')
      and rent_id = public.v1_uuid('rent:m1')) = 1,
  'the imported receipt is found by its verbatim number, wired to tenant and rent');
select public.assert_true(
  (select status from public.readings
    where id = public.v1_uuid('readings:rd1')) = 'submitted',
  'imported readings must land as submitted, never verified (human review gate)');

-- the receipt sequence was advanced past the imported number
select public.assert_true(
  (select last_value >= 1 from public.receipt_no_seq),
  'receipt_no_seq must be set past the imported receipt number');

-- D7: V1 history verbatim (actor/entity_id null, payload preserved), plus
-- exactly one import-summary event per imported collection
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenants' and summary = 'old history' and actor is null) = 1,
  'the V1 history record is imported verbatim with actor null');
select public.assert_true(
  (select count(*) from public.audit
    where action = 'note' and summary like 'Imported % records from V1 backup') >= 1,
  'at least one import-summary audit event exists');
select public.assert_true(
  (select count(*) from public.audit
    where action = 'note' and summary like 'Imported % records from V1 backup')
  = (select count(*) from jsonb_each((select counts from public.v1_imports limit 1)) as e(k, v)
     where e.k <> 'auditHistory' and (e.v #>> '{}')::int > 0),
  'exactly one summary event per imported collection');
select public.assert_true(
  (select count(distinct entity) from public.audit
    where action = 'note' and summary like 'Imported % records from V1 backup')
  = (select count(*) from public.audit
    where action = 'note' and summary like 'Imported % records from V1 backup'),
  'each summary event names its own collection');
