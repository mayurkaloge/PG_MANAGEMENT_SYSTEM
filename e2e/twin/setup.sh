#!/usr/bin/env bash
# OD-4 D1 — twin setup: one command to a running digital twin.
#
#   1. local Postgres 17 on :5433 (started if not running)
#   2. fresh pgm_twin database: auth_stub.sql → migrations → helpers.sql
#   3. programmatic seed (seed.mjs) — personas, property, consent, flows
#   4. twin gateway :8890, twin PWA :8891, twin WhatsApp service :8892
#   5. twin.env written; every service health-checked
#
# Production safety: NOTHING here references the production Supabase
# project; every credential is twin-only; OCR provider is omitted;
# WHATSAPP_ALERT_TEMPLATES_APPROVED is never true.
#
# Usage: bash e2e/twin/setup.sh
set -eu

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

DB_NAME=$(node -e "console.log(require('$HERE/config.json').db.name)")
DB_USER=$(node -e "console.log(require('$HERE/config.json').db.user)")
PGPORT=$(node -e "console.log(require('$HERE/config.json').ports.postgres)")
GWPORT=$(node -e "console.log(require('$HERE/config.json').ports.gateway)")
PWAPORT=$(node -e "console.log(require('$HERE/config.json').ports.pwa)")
WAPORT=$(node -e "console.log(require('$HERE/config.json').ports.whatsapp)")
PGDATA_DIR=$(node -e "console.log(require('$HERE/config.json').db.pgdata || '')")
SOCKDIR=$(node -e "console.log(require('$HERE/config.json').db.socketDir || '/tmp')")

fail() { echo "FAIL: $*" >&2; exit 1; }
log() { echo "[twin] $*"; }

# Pre-flight: refuse to start when a twin port is already held. ss is used
# because lsof is unavailable in the sandbox. Prevents the twin from ever
# binding over (or being blamed for) another thread's server.
for port in "$GWPORT" "$PWAPORT" "$WAPORT"; do
  if ss -ltn 2>/dev/null | grep -q ":$port "; then
    fail "port $port is already in use — run 'bash e2e/twin/teardown.sh' first, or free the port"
  fi
done

wait_http() { # url, tries
  local url="$1" tries="${2:-30}" i
  for ((i = 0; i < tries; i++)); do
    if curl -sf -o /dev/null "$url"; then return 0; fi
    sleep 0.5
  done
  return 1
}

# ---------------------------------------------------------------------------
# 1. Postgres 17 on :5433 — start if needed (never touch other clusters)
# ---------------------------------------------------------------------------
if psql -X -q -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d postgres -c "select 1" >/dev/null 2>&1; then
  log "postgres already accepting connections on :$PGPORT"
else
  log "starting local postgres on :$PGPORT"
  if [ -n "$PGDATA_DIR" ] && [ ! -f "$PGDATA_DIR/PG_VERSION" ]; then
    mkdir -p "$PGDATA_DIR"
    /usr/lib/postgresql/17/bin/initdb -D "$PGDATA_DIR" --auth=trust --nosync >/dev/null
  fi
  if [ -n "$PGDATA_DIR" ]; then
    nohup /usr/lib/postgresql/17/bin/postgres -D "$PGDATA_DIR" -p "$PGPORT" -k "$SOCKDIR" \
      >"$HERE/postgres.log" 2>&1 &
  else
    pg_ctlcluster 17 main start 2>/dev/null || fail "no cluster to start and no pgdata configured"
  fi
  for i in $(seq 1 30); do
    psql -X -q -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d postgres -c "select 1" >/dev/null 2>&1 && break
    sleep 0.5
  done
  psql -X -q -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d postgres -c "select 1" >/dev/null 2>&1 \
    || fail "postgres did not come up on :$PGPORT"
fi

# ---------------------------------------------------------------------------
# 2. fresh database: stub → migrations → helpers (fixture comes from seed.mjs,
#    the programmatic seeder — the fixture.sql path is the SQL harness's)
# ---------------------------------------------------------------------------
psql -X -q -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d postgres -c "drop database if exists $DB_NAME;" \
  && psql -X -q -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d postgres -c "create database $DB_NAME;" \
  || fail "could not (re)create database $DB_NAME"

PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h "$SOCKDIR" -p "$PGPORT" -U "$DB_USER" -d "$DB_NAME")

log "applying auth_stub.sql"
"${PSQL[@]}" -f supabase/tests/auth_stub.sql >/dev/null || fail "auth_stub.sql did not apply"

# The stub grants schema usage only; real Supabase also grants table
# privileges on storage.objects to the API roles. Without these, every
# storage write through the gateway dies with "permission denied for
# table objects" (the gateway runs as authenticated/service_role).
log "granting storage.objects privileges to API roles"
"${PSQL[@]}" -c "grant all on storage.objects to anon, authenticated, service_role;" >/dev/null || fail "storage.objects grants failed"

log "applying migrations"
for m in supabase/migrations/*.sql; do
  "${PSQL[@]}" -f "$m" >/dev/null || fail "migration did not apply: $m"
done

log "applying helpers.sql"
"${PSQL[@]}" -f supabase/tests/helpers.sql >/dev/null || fail "helpers.sql did not apply"

# Supabase default grants (same block as the SQL harness applies).
"${PSQL[@]}" -q <<'GRANTS' >/dev/null || fail "grants failed"
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to authenticated, service_role;
grant select on all tables in schema public to anon;
grant all on all sequences in schema public to authenticated, service_role;
grant execute on all functions in schema public to authenticated, service_role;
GRANTS

# ---------------------------------------------------------------------------
# 3. seed via the programmatic seeder
# ---------------------------------------------------------------------------
log "seeding personas and flows"
( cd "$HERE" && [ -d node_modules/pg ] || npm install --no-audit --no-fund >/dev/null 2>&1 ) \
  || fail "twin deps (pg) did not install"
node "$HERE/seed.mjs" --db-url="postgresql://127.0.0.1:$PGPORT/$DB_NAME" || fail "seed failed"

# ---------------------------------------------------------------------------
# 4. services: gateway, PWA, WhatsApp (real service, twin env)
# ---------------------------------------------------------------------------
log "starting gateway on :$GWPORT"
nohup node "$HERE/gateway.mjs" "$GWPORT" >"$HERE/gateway.log" 2>&1 &

log "starting twin PWA on :$PWAPORT (repo root $ROOT)"
nohup node "$HERE/pwa-server.mjs" "$PWAPORT" "$ROOT" >"$HERE/pwa.log" 2>&1 &

log "starting whatsapp service on :$WAPORT (OCR omitted, alerts inert)"
nohup node "$HERE/whatsapp-server.mjs" "$WAPORT" >"$HERE/whatsapp.log" 2>&1 &

# ---------------------------------------------------------------------------
# 5. health checks + twin.env
# ---------------------------------------------------------------------------
log "health checks"
wait_http "http://localhost:$GWPORT/healthz" 40 || fail "gateway did not become healthy on :$GWPORT"
wait_http "http://localhost:$PWAPORT/health" 40 || fail "twin PWA did not become healthy on :$PWAPORT"
wait_http "http://localhost:$WAPORT/healthz" 40 || fail "whatsapp service did not become healthy on :$WAPORT"

cat > "$HERE/twin.env" <<ENV
# OD-4 twin environment — generated by setup.sh. TWIN-ONLY credentials.
TWIN_PGPORT=$PGPORT
TWIN_DB_NAME=$DB_NAME
TWIN_GATEWAY_URL=http://localhost:$GWPORT
TWIN_PWA_URL=http://localhost:$PWAPORT
TWIN_WHATSAPP_URL=http://localhost:$WAPORT
TWIN_SUPABASE_URL=http://localhost:$GWPORT
TWIN_ANON_KEY=$(node -e "console.log(require('$HERE/config.json').keys.anonKey)")
TWIN_SERVICE_ROLE_KEY=$(node -e "console.log(require('$HERE/config.json').keys.serviceRoleKey)")
TWIN_APP_SECRET=$(node -e "console.log(require('$HERE/config.json').whatsapp.appSecret)")
TWIN_VERIFY_TOKEN=$(node -e "console.log(require('$HERE/config.json').whatsapp.verifyToken)")
TWIN_OWNER_EMAIL=$(node -e "console.log(require('$HERE/config.json').personas.owner.email)")
TWIN_OWNER_PASSWORD=$(node -e "console.log(require('$HERE/config.json').personas.owner.password)")
TWIN_MANAGER_EMAIL=$(node -e "console.log(require('$HERE/config.json').personas.manager.email)")
TWIN_MANAGER_PASSWORD=$(node -e "console.log(require('$HERE/config.json').personas.manager.password)")
TWIN_TENANT_A_PHONE=$(node -e "console.log(require('$HERE/config.json').personas.tenantA.phone)")
TWIN_TENANT_B_PHONE=$(node -e "console.log(require('$HERE/config.json').personas.tenantB.phone)")
ENV

log "twin is up:"
log "  postgres :$PGPORT  database $DB_NAME"
log "  gateway  :$GWPORT  (auth/rest/storage over real RLS)"
log "  PWA      :$PWAPORT  → $ROOT"
log "  whatsapp :$WAPORT  (intake-only, alerts inert)"
log "twin.env written. Run: node $HERE/selftest.mjs"
