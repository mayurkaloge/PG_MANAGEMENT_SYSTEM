-- import_v1_backup atomicity: one deliberately invalid record mid-batch
-- aborts the WHOLE import — zero rows in every table, no marker.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); -- owner

select public.assert_throws(
  $rx$select public.import_v1_backup($${
    "version": 1,
    "settings": { "pgName": "Broken Import PG" },
    "properties": [{ "id": "p1", "name": "V1 Broken PG", "address": "x" }],
    "rooms": [{ "id": "r1", "propId": "p1", "name": "101", "rent": 6000 }],
    "beds": [{ "id": "b1", "roomId": "r1", "label": "A", "status": "vacant" }],
    "tenants": [{ "id": "t1", "name": "Asha", "phone": "9887766554", "bedId": "b1", "status": "active", "joinedOn": "2025-06-01" },
                { "id": "t2", "name": "Rotten Record", "status": "impossible-status" }]
  }$$::jsonb)$rx$,
  'a record with an invalid enum mid-batch must abort the import');

-- zero rows written anywhere: the client would have blocked this file, and
-- the single transaction is the second guard
select public.assert_true(
  (select count(*) from public.properties where name = 'V1 Broken PG') = 0,
  'no property from the failed import may survive');
select public.assert_true(
  (select count(*) from public.rooms
     where id = public.v1_uuid('rooms:r1')) = 0,
  'no room from the failed import may survive');
select public.assert_true(
  (select count(*) from public.tenants where phone = '9887766554') = 0,
  'no tenant from the failed import may survive');
select public.assert_true(
  (select count(*) from public.audit
    where summary like 'Imported % records from V1 backup') = 0,
  'a failed import must not write import-summary audit events');
select public.assert_true(
  (select count(*) from public.v1_imports) = 0,
  'the failed import must not leave an import marker');
