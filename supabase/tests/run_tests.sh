#!/usr/bin/env bash
# D1 test harness — applies the Supabase migrations to a throwaway local
# Postgres database (with auth/storage schema stubs) and runs the SQL test
# cases. Exit code is the number of failed cases.
#
# Usage: bash supabase/tests/run_tests.sh
# Requires: psql on PATH and a local Postgres cluster (any user with CREATEDB).
set -u

cd "$(dirname "$0")/.."   # supabase/

DB_NAME="${PGM_TEST_DB:-pgm_v2_test}"
DB_USER="${PGM_TEST_USER:-postgres}"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME")

fail() { echo "FAIL: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. fresh test database
# ---------------------------------------------------------------------------
psql -X -q -U "$DB_USER" -d postgres -c "select 1" >/dev/null 2>&1 \
  || fail "cannot reach Postgres as user '$DB_USER' — start the cluster first"

psql -X -q -U "$DB_USER" -d postgres -c "drop database if exists $DB_NAME;" \
  && psql -X -q -U "$DB_USER" -d postgres -c "create database $DB_NAME;" \
  || fail "could not (re)create database $DB_NAME"

# ---------------------------------------------------------------------------
# 2. Supabase schema stubs, then the migrations, then helpers + fixture
# ---------------------------------------------------------------------------
"${PSQL[@]}" -f tests/auth_stub.sql  >/dev/null || fail "auth_stub.sql did not apply"

for m in migrations/*.sql; do
  echo "applying $m"
  "${PSQL[@]}" -f "$m" >/dev/null || fail "migration did not apply: $m"
done

"${PSQL[@]}" -f tests/helpers.sql >/dev/null || fail "helpers.sql did not apply"
"${PSQL[@]}" -f tests/fixture.sql >/dev/null || fail "fixture.sql did not apply"

# Supabase default grants: the app always connects as `authenticated`/`anon`;
# RLS is the enforcement point, privileges are open within public.
"${PSQL[@]}" -q <<'GRANTS' >/dev/null || fail "grants failed"
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to authenticated, service_role;
grant select on all tables in schema public to anon;
grant all on all sequences in schema public to authenticated, service_role;
grant execute on all functions in schema public to authenticated, service_role;
GRANTS

# ---------------------------------------------------------------------------
# 3. run the cases
# ---------------------------------------------------------------------------
pass=0; failed=0
for case_file in tests/cases/*.sql; do
  name="$(basename "$case_file" .sql)"
  if "${PSQL[@]}" -f "$case_file" >"/tmp/pgm_${name}.out" 2>&1; then
    echo "PASS  $name"
    pass=$((pass + 1))
  else
    echo "FAIL  $name"
    sed 's/^/      /' "/tmp/pgm_${name}.out" | tail -15
    failed=$((failed + 1))
  fi
done

echo
echo "cases: $((pass + failed))  passed: $pass  failed: $failed"
[ "$failed" -eq 0 ]
