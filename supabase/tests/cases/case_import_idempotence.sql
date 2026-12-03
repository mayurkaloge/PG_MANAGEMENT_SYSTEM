-- import_v1_backup idempotence: re-importing the same backup is refused, and
-- nothing is duplicated. Runs AFTER case_import_happy.sql, which imported the
-- same fixture blob.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

select public.assert_throws(
  $rx$select public.import_v1_backup($${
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
  }$$::jsonb)$rx$,
  're-importing the same backup must be refused');

-- nothing duplicated
select public.assert_true(
  (select count(*) from public.properties where name = 'V1 Sunrise PG') = 1,
  're-import must not duplicate the property');
select public.assert_true(
  (select count(*) from public.tenants where phone = '9876543210') = 1,
  're-import must not duplicate the tenant');
select public.assert_true(
  (select count(*) from public.receipts where no = 'R-001') = 1,
  're-import must not duplicate the receipt');
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenants' and summary = 'old history') = 1,
  're-import must not duplicate the V1 history records');
select public.assert_true(
  (select count(distinct backup_hash) from public.v1_imports) = 1,
  'exactly one import marker exists');
