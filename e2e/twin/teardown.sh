#!/usr/bin/env bash
# OD-4 D1 — twin teardown. Idempotent: safe to run when nothing is running.
#
#   - stops the twin PWA server (:8891) and WhatsApp service (:8892)
#   - stops the twin gateway (:8890)
#   - drops the pgm_twin database
#   - deletes e2e/twin/twin.env
#
# It does NOT stop the Postgres 17 cluster itself: the cluster
# (/home/user/work/pgdata on :5433) is shared sandbox infrastructure that
# other threads may be using. Dropping the twin database is the full reset.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

PORTS=("$@")
if [ "${#PORTS[@]}" -eq 0 ]; then
  PORTS=($(node -e "const c=require('$HERE/config.json'); console.log(c.ports.gateway, c.ports.pwa, c.ports.whatsapp)" 2>/dev/null || echo 8890 8891 8892))
fi

for script in gateway.mjs pwa-server.mjs whatsapp-server.mjs; do
  # -f matches the twin's full command line; -x exact match, so app code
  # (never the twin) is untouched. lsof is unavailable in the sandbox.
  pids=$(pgrep -f "$HERE/$script" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "stopping $script (pid $pids)"
    kill $pids 2>/dev/null || true
  fi
done
sleep 1
# Anything that survived the graceful stop.
for script in gateway.mjs pwa-server.mjs whatsapp-server.mjs; do
  pkill -9 -f "$HERE/$script" 2>/dev/null || true
done

for port in "${PORTS[@]}"; do
  if ss -ltn 2>/dev/null | grep -q ":$port "; then
    echo "WARNING: :$port still listening after kill"
  else
    echo ":$port free (ok)"
  fi
done

if command -v psql >/dev/null 2>&1; then
  DB_NAME=$(node -e "console.log(require('$HERE/config.json').db.name)" 2>/dev/null || echo pgm_twin)
  if psql -X -q -h /tmp -p 5433 -U postgres -d postgres -c "select 1" >/dev/null 2>&1; then
    psql -X -q -h /tmp -p 5433 -U postgres -d postgres -c "drop database if exists $DB_NAME;" \
      && echo "dropped database $DB_NAME"
  else
    echo "postgres on 5433 unreachable — skipping db drop (ok when never set up)"
  fi
fi

rm -f "$HERE/twin.env"
echo "teardown complete"
