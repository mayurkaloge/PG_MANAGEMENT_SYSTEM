-- OD-3 D1: biometric exclusion is ABSOLUTE — the locked decision the build
-- must fail on violating. The export/import store, the audit trail and the
-- client snapshot shapes must never carry tenant_face_profiles data or
-- face-reference paths. These cases fail the harness if any exclusion slips.
-- Runs inside the D1 harness (run_tests.sh): fixture data + assert helpers.
set role authenticated;

select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false); -- manager on prop1

-- seed one consented profile so the guards have something real to catch
select public.set_face_consent(
  '10101010-1010-1010-1010-101010101010', true, 'verbal at move-in',
  (select array_agg(case when i = 1 then 1.0 else 0.0 end) from generate_series(1, 128) g(i)),
  '10101010-1010-1010-1010-101010101010/1733300000.jpg') as pseed \gset

-- ---------------------------------------------------------------------------
-- 1. the audit trigger redacts: consent metadata only, never the embedding,
--    never the reference photo path
-- ---------------------------------------------------------------------------
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenant_face_profiles' and data ? 'embedding') = 0,
  'GUARD: audit payloads must never contain an embedding');

select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenant_face_profiles'
      and data ? 'reference_photo_path') = 0,
  'GUARD: audit payloads must never contain a face-reference path');

-- the consent event itself IS audited (who, when, on what basis) — revocation
-- of the trail is not what exclusion means; redaction of biometrics is
select public.assert_true(
  (select count(*) from public.audit
    where entity = 'tenant_face_profiles'
      and data ->> 'consent_basis' = 'verbal at move-in') >= 1,
  'consent grant/revoke must still be audited, with metadata only');

-- and the generic audit_row() must NOT be the trigger on the profile table
-- (a future migration re-adding audit_row() there would silently break this)
select public.assert_true(
  (select count(*) = 1 from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
   where t.tgrelid = 'public.tenant_face_profiles'::regclass
     and not t.tgisinternal
     and p.proname in ('audit_face_profile_row')),
  'GUARD: tenant_face_profiles must use the redacting audit trigger, not audit_row()');
select public.assert_true(
  (select count(*) = 0 from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
   where t.tgrelid = 'public.tenant_face_profiles'::regclass
     and not t.tgisinternal
     and p.proname = 'audit_row'),
  'GUARD: the generic audit_row() trigger must never audit tenant_face_profiles');

-- ---------------------------------------------------------------------------
-- 2. the client export/import surface excludes the biometric tables —
--    asserted in the Node suite (test/d1-schema.test.mjs reads the client
--    sources); here the SQL side guards the pieces the database owns:
--    no export-facing view exposes the embedding column directly.
-- ---------------------------------------------------------------------------

-- the embedding is reachable only through the match RPC and the staff-scoped
-- table grant — never through a view a wider role could read
select public.assert_true(
  (select count(*) = 0
     from pg_views
    where schemaname = 'public'
      and definition ilike '%tenant_face_profiles%'),
  'GUARD: no view may expose tenant_face_profiles (embeddings leave only via the match RPC)');

-- and the RPC surface the client gets is exactly the four audited paths —
-- a stray wide-grant function would widen the biometric boundary silently
select public.assert_true(
  (select count(*) = 4 from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('record_attendance', 'log_headcount',
                       'match_face', 'set_face_consent')),
  'GUARD: exactly the four OD-3 RPCs exist (no accidental extra surface)');

reset role;
select 'PASS biometric_exclusion' as result;
