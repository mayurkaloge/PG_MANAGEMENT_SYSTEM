#!/usr/bin/env bash
# OD-4 D4 — the single entrypoint for the headless E2E suite.
#
#   bash e2e/run.sh                 # full run: reset twin → suite → report
#   bash e2e/run.sh --grep offline  # extra args pass through to playwright
#
# Steps:
#   1. reset the digital twin (teardown + fresh deterministic seed) — D1
#   2. ensure the e2e-only harness deps are installed (the app stays
#      dependency-free; everything test-only lives under e2e/)
#   3. clear the previous run's report dir — one run, one report
#   4. run the Playwright suite headless (JSON + HTML reporters, configured
#      in e2e/playwright.config.mjs)
#   5. generate the markdown report — even on a red run, which is exactly
#      when it matters most
# Exit code is Playwright's: 0 all-green, >=1 on any scenario, budget, or
# UX hard-check failure (AC-4.2).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # e2e/
ROOT="$(cd "$HERE/.." && pwd)"

echo "== OD-4 E2E: reset twin → headless suite → report =="

# 1. A fresh twin every run: deterministic reseed, twin.env regenerated.
bash "$HERE/twin/reset.sh"

# 2. Harness deps. Playwright lives only under e2e/ — never in the app's
#    runtime (spec: test-deps separation).
cd "$HERE"
if [ ! -x node_modules/.bin/playwright ]; then
  echo "[run] installing e2e harness deps (npm ci)"
  npm ci --no-audit --no-fund
fi

# 3. One run, one report: clear the previous run's outputs. Only the outputs —
#    the generator itself is tracked code that lives in this directory.
rm -rf "$HERE/report/html" "$HERE/report/artifacts"
rm -f "$HERE/report/playwright.json" "$HERE/report/measurements.ndjson" "$HERE/report/report.md"
mkdir -p "$HERE/report/artifacts"

# 4. The suite. Headless Chromium, three viewports, zero retries.
set +e
npx playwright test "$@"
PW_EXIT=$?
set -e

# 5. The report, pass or fail.
node "$HERE/report/generate.mjs"

if [ "$PW_EXIT" -eq 0 ]; then
  echo "[run] ALL GREEN — report: e2e/report/report.md (+ html/index.html)"
else
  echo "[run] FAILED (playwright exit $PW_EXIT) — report with evidence: e2e/report/report.md"
fi
exit "$PW_EXIT"
