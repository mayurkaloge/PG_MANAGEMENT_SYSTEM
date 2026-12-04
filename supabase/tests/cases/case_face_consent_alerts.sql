-- OD-3 D1: face consent lifecycle, revocation deletion, match RPC, dedupe.
-- The consent-revocation case: grant writes the profile; revoke tombstones
-- it, zeroes the embedding, deletes the storage object — and re-enabling is
-- an explicit new consent, never a silent revival.
-- Runs inside the D1 harness (run_tests.sh): fixture data + assert helpers.
set role authenticated;

select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- ---------------------------------------------------------------------------
-- 1. grant: consent writes the profile with basis and timestamp
-- ---------------------------------------------------------------------------
-- tenant A: vector on axis 1; tenant B: vector on axis 2 (orthogonal)
select p.id as pa from public.set_face_consent(
  '10101010-1010-1010-1010-101010101010', true, 'verbal at move-in',
  (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
  '10101010-1010-1010-1010-101010101010/1733300000.jpg') p \gset

select public.assert_true(
  (select consent_given_at is not null
     and consent_basis = 'verbal at move-in'
     and revoked_at is null
     and reference_photo_path = '10101010-1010-1010-1010-101010101010/1733300000.jpg'
   from public.tenant_face_profiles
   where tenant_id = '10101010-1010-1010-1010-101010101010'),
  'granting consent must write the profile with basis, timestamp and photo path');

select p.id as pb from public.set_face_consent(
  '20202020-2020-2020-2020-202020202020', true, 'verbal at move-in',
  (select array_agg(case when i = 2 then 1.0 else 0.0 end) from generate_series(1, 128) g(i))) p \gset

-- the audit trigger must REDACT: no audit row may carry the embedding
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenant_face_profiles'
      and data ? 'embedding') = 0,
  'face-profile audit entries must never contain the embedding');
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenant_face_profiles'
      and data ->> 'consent_basis' = 'verbal at move-in') >= 2,
  'face-profile audit entries must record consent metadata (who/when/basis)');

-- ---------------------------------------------------------------------------
-- 2. match_face: exact cosine, threshold, revoked excluded
-- ---------------------------------------------------------------------------
-- A's own vector matches A best (cosine 1.0)
select public.assert_true(
  (select (select match_score > 0.99 and tenant_id = '10101010-1010-1010-1010-101010101010'
     from public.match_face(
       (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
       0.6))),
  'an exact profile vector must match its own tenant at ~1.0');

-- below-threshold candidates return zero rows (a decline card, not an error):
-- a vector on an unused axis is orthogonal to both profiles (cosine 0)
select public.assert_true(
  (select count(*) = 0 from public.match_face(
     (select array_agg(case when i = 3 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
     0.6)),
  'a vector orthogonal to every profile must match nothing at 0.6');

-- a tenant cannot probe the consenting profiles
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A
select public.assert_true(
  (select count(*) = 0 from public.match_face(
     (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
     0.6)),
  'a tenant must get no matches from match_face (staff-only)');

-- ---------------------------------------------------------------------------
-- 3. revocation: tombstone + nulled embedding + storage deletion
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- the reference object exists in the bucket first (staff upload path) —
-- storage.objects has RLS and the manager role cannot insert directly, so
-- the fixture-level seed runs as the table owner (the same way fixture.sql
-- seeds data)
reset role;
insert into storage.objects (bucket_id, name)
values ('face-reference', '10101010-1010-1010-1010-101010101010/1733300000.jpg');
set role authenticated;

select p.id as prevoked from public.set_face_consent(
  '10101010-1010-1010-1010-101010101010', false) p \gset

select public.assert_true(
  (select revoked_at is not null
     from public.tenant_face_profiles
   where tenant_id = '10101010-1010-1010-1010-101010101010'),
  'revocation must set revoked_at');

-- the embedding is nulled — a real 128-float pattern never survives revoke
select public.assert_true(
  (select embedding is null
     from public.tenant_face_profiles
   where tenant_id = '10101010-1010-1010-1010-101010101010'),
  'revocation must null the embedding');

-- the storage object is gone (the deletion path meter-photos never had).
-- Read as the table owner: the harness grants tables in schema public only,
-- storage.objects grants differ on real Supabase — the row's existence is
-- what this asserts, not client visibility.
reset role;
select public.assert_true(
  (select count(*) from storage.objects
    where bucket_id = 'face-reference'
      and name = '10101010-1010-1010-1010-101010101010/1733300000.jpg') = 0,
  'revocation must delete the reference photo object');
set role authenticated;
select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- revoked profiles cannot match, even against their own exact vector
select public.assert_true(
  (select count(*) = 0 from public.match_face(
     (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
     0.05)),
  'a revoked profile must never match (threshold near zero still refuses)');

-- replaying the revoke succeeds (queue replay stays conflict-free)
select p.id as prevoked2 from public.set_face_consent(
  '10101010-1010-1010-1010-101010101010', false) p \gset
select public.assert_true(
  (select revoked_at is not null from public.tenant_face_profiles
   where tenant_id = '10101010-1010-1010-1010-101010101010'),
  'a replayed revoke must succeed idempotently');

-- ---------------------------------------------------------------------------
-- 4. re-consent is a NEW explicit grant, and alert rules default inert
-- ---------------------------------------------------------------------------
select p.id as p2 from public.set_face_consent(
  '10101010-1010-1010-1010-101010101010', true, 're-consent after revoke',
  (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i))) p \gset
select public.assert_true(
  (select revoked_at is null and consent_basis = 're-consent after revoke'
     from public.tenant_face_profiles
   where tenant_id = '10101010-1010-1010-1010-101010101010'),
  're-granting consent must clear the tombstone and record the new basis');

-- alert rules ship DISABLED: an inserted rule row is inert until flipped
insert into public.alert_rules (property_id) values ('55555555-5555-5555-5555-555555555555');
select public.assert_true(
  (select stranger_after_hours_enabled = false
     and occupancy_over_limit_enabled = false
     and daily_summary_enabled = false
   from public.alert_rules where property_id = '55555555-5555-5555-5555-555555555555'),
  'alert rules must default disabled (inert until the owner enables them)');

-- one rule per property
select public.assert_throws(
  $$insert into public.alert_rules (property_id) values ('55555555-5555-5555-5555-555555555555')$$,
  'a second rule row for one property must be rejected');

-- alert dedupe: one alert per (rule, subject, day); the second insert dies.
-- Written as service_role — the production writer (the WhatsApp service);
-- authenticated has deliberately NO insert policy on alert_log.
set role service_role;
insert into public.alert_log (rule_id, subject, template_name, payload)
select id, 'unmatched-face', 'alert_to_owner_v1', '{"kind": "stranger"}'::jsonb
  from public.alert_rules where property_id = '55555555-5555-5555-5555-555555555555';
select public.assert_throws(
  $dup$insert into public.alert_log (rule_id, subject, template_name)
    select id, 'unmatched-face', 'alert_to_owner_v1'
      from public.alert_rules where property_id = '55555555-5555-5555-5555-555555555555'$dup$,
  'a duplicate (rule, subject, day) alert must be suppressed by the dedupe index');

-- a DIFFERENT subject the same day still fires (dedupe is per subject)
insert into public.alert_log (rule_id, subject, template_name)
select id, 'occupancy:12', 'alert_to_owner_v1'
  from public.alert_rules where property_id = '55555555-5555-5555-5555-555555555555';
select public.assert_true(
  (select count(*) = 2 from public.alert_log
    where rule_id = (select id from public.alert_rules
                     where property_id = '55555555-5555-5555-5555-555555555555')),
  'a different subject the same day must not be suppressed');
set role authenticated;

-- authenticated cannot write the log at all (no insert policy — the service
-- is the only writer)
select public.assert_throws(
  $dup$insert into public.alert_log (rule_id, subject, template_name)
    select id, 'unmatched-face', 'alert_to_owner_v1'
      from public.alert_rules where property_id = '55555555-5555-5555-5555-555555555555'$dup$,
  'authenticated must have no direct insert path into alert_log');

-- tenants read no alert data
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false); -- tenant A
select public.assert_true(
  (select count(*) from public.alert_rules) = 0
  and (select count(*) from public.alert_log) = 0,
  'tenants must see no alert rules and no alert log');

reset role;
select 'PASS face_consent_alerts' as result;
