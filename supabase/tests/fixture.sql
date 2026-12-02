-- Test fixture: one property with two rooms/beds, two tenants, manager on
-- prop1, second manager on prop2 (isolation control), December rent rows with
-- one pending waiver. Runs as the postgres superuser (fixture, not app code).
-- Fixed UUIDs so test cases can reference them.

-- auth users (the signup trigger in 00003 creates each profile row)
insert into auth.users (id, email, phone, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'owner@example.com',  '9111100000', '{"role": "owner"}'),
  ('22222222-2222-2222-2222-222222222222', 'manager@example.com','9122200000', '{"role": "manager"}'),
  ('33333333-3333-3333-3333-333333333333', 'manager2@example.com','9133300000', '{"role": "manager"}'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'tenanta@example.com','9876500011', '{"role": "tenant"}'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'tenantb@example.com','9876500012', '{"role": "tenant"}');

-- manager assignments
update public.profiles
   set property_ids = '{55555555-5555-5555-5555-555555555555}'
 where user_id = '22222222-2222-2222-2222-222222222222';
update public.profiles
   set property_ids = '{66666666-6666-6666-6666-666666666666}'
 where user_id = '33333333-3333-3333-3333-333333333333';

insert into public.settings (id, pg_name, owner_name, owner_vpa)
values (1, 'Test PG', 'Test Owner', 'testowner@upi');

insert into public.properties (id, name, address) values
  ('55555555-5555-5555-5555-555555555555', 'Alpha PG', '1 Main Rd'),
  ('66666666-6666-6666-6666-666666666666', 'Beta PG', '2 Side St');

insert into public.rooms (id, prop_id, name, rent) values
  ('77777777-7777-7777-7777-777777777771', '55555555-5555-5555-5555-555555555555', 'Room 101', 7500),
  ('77777777-7777-7777-7777-777777777772', '55555555-5555-5555-5555-555555555555', 'Room 102', 7000),
  ('77777777-7777-7777-7777-777777777773', '66666666-6666-6666-6666-666666666666', 'Room 201', 8000);

insert into public.beds (id, room_id, label, status) values
  ('88888888-8888-8888-8888-888888888881', '77777777-7777-7777-7777-777777777771', '1A', 'occupied'),
  ('88888888-8888-8888-8888-888888888882', '77777777-7777-7777-7777-777777777772', '2A', 'occupied'),
  ('88888888-8888-8888-8888-888888888883', '77777777-7777-7777-7777-777777777773', '3A', 'occupied');

insert into public.tenants (id, name, phone, bed_id, joined_on, status) values
  ('10101010-1010-1010-1010-101010101010', 'Tenant A', '9876500011',
   '88888888-8888-8888-8888-888888888881', '2026-01-10', 'active'),
  ('20202020-2020-2020-2020-202020202020', 'Tenant B', '9876500012',
   '88888888-8888-8888-8888-888888888882', '2026-02-15', 'active');


-- tenant profile → tenant row links
update public.profiles
   set tenant_id = '10101010-1010-1010-1010-101010101010'
 where user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
update public.profiles
   set tenant_id = '20202020-2020-2020-2020-202020202020'
 where user_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

insert into public.rent (id, tenant_id, month, due, status, due_date) values
  ('30303030-3030-3030-3030-303030303031', '10101010-1010-1010-1010-101010101010',
   '2026-12', 7500, 'pending', '2026-12-05'),
  ('30303030-3030-3030-3030-303030303032', '20202020-2020-2020-2020-202020202020',
   '2026-12', 7000, 'pending', '2026-12-05');

-- pending waiver on tenant B's December rent (owner identity — the guard
-- trigger requires an owner for waiver fields)
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
update public.rent
   set waiver_status = 'pending', waiver_amount = 500, waiver_note = 'test request'
 where id = '30303030-3030-3030-3030-303030303032';
select set_config('request.jwt.claim.sub', '', false);

insert into public.staff (id, name, role, salary) values
  ('90909090-9090-9090-9090-909090909091', 'Lakshmi (Cook)', 'Cook', 12000),
  ('90909090-9090-9090-9090-909090909092', 'Ramesh (Cleaning)', 'Housekeeping', 8000);

insert into public.readings (room_id, month, prev, curr, rate, status)
values ('77777777-7777-7777-7777-777777777771', '2026-11', 4210, 4438, 10, 'verified');
