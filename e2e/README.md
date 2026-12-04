# PG Manager — Headless E2E Suite & Digital Twin (OD-4)

A disposable, production-safe clone of PG Manager — local Postgres 17 + the repo's
auth/REST/storage gateway, twin PWA, twin WhatsApp service, deterministic seeder —
driven headlessly by a three-persona Playwright suite (owner / manager / tenant)
across mobile, tablet, and desktop viewports. Every run produces a markdown report
covering four quality dimensions.

Everything test-related lives under `e2e/`. The app itself stays dependency-free.

## Quick start

```bash
bash e2e/run.sh          # reset twin → headless suite → e2e/report/report.md
bash e2e/run.sh --grep offline   # any args pass through to `npx playwright test`
```

Exit code: `0` when all green; `≥1` when any scenario, performance budget, or UX
hard check fails (AC-4.2).

Prerequisites: Node 18+, Postgres 17 reachable on port 5433, and a Playwright
Chromium (installed under `e2e/` only):

```bash
cd e2e && npx playwright install chromium
```

## What one run does

1. **Twin reset** — `e2e/twin/reset.sh` stops the twin servers, drops the
   `pgm_twin` database, re-applies migrations + fixtures, reseeds personas,
   restarts the twin PWA (:8891), gateway, and WhatsApp service (:8892), and
   rewrites `e2e/twin/twin.env`. The seed is deterministic: teardown + setup
   yields identical row counts (AC-1.3).
2. **The suite** — six spec files under `e2e/specs/` (auth, movein, attendance,
   meter, complaints, offline), each persona's happy path plus at least one
   negative assertion (RLS denial, guard rejection, review-gate block, queue
   conflict). Runs headless at 390×844, 820×1180, and 1280×800.
3. **The report** — `e2e/report/generate.mjs` turns Playwright's JSON plus the
   measurement layer's NDJSON into `e2e/report/report.md`. The HTML report with
   traces is at `e2e/report/html/index.html`.

## The four quality dimensions

| Dimension | What it covers | Where in the report |
|---|---|---|
| **Functional quality** | Every scenario passes: role dashboards, move-in, camera attendance, meter review, complaints — including the negative paths | `Functional quality` table |
| **Performance** | Shell load ≤ 1.5 s, SW-activated repeat load ≤ 800 ms, offline replay ≤ 2 s (budgets live in `e2e/twin/config.json`) | `Performance vs budgets` table |
| **Usability & UX** | Per-flow steps and timing, no horizontal scroll on main dashboards, zero unexpected console/page errors, offline resilience (queued write lands only after reconnect) | `Usability & UX` + `User experience (resilience)` sections |
| **Accessibility** | Non-fatal findings: img alt text, input labels, focus on first field, nav tap targets; contrast is flagged, never fatal | `Accessibility findings` section |

Hard checks (fail the run): perf budgets, unexpected console/page errors,
horizontal scroll. Findings (recorded, never fatal): the a11y probes and nav
tap-target sizes — see the header of `e2e/harness/ux.mjs` for the rationale.

## Reading the report

`e2e/report/report.md` opens with a one-line verdict, then one section per
dimension. On a failure, the `Failures & evidence` section carries the error
message plus links to the retained trace, screenshot, and video under
`e2e/test-results/` (AC-3.3). On a green run, one completion screenshot per
flow is kept under `e2e/report/artifacts/`.

The report is regenerated from scratch every run (`run.sh` clears
`e2e/report/` first) — it never mixes runs.

## Teardown / reseed

```bash
bash e2e/twin/reset.sh     # teardown + setup in one (deterministic reseed)
bash e2e/twin/teardown.sh  # stop twin servers, drop pgm_twin, remove twin.env
bash e2e/twin/setup.sh     # start fresh; then optionally: node e2e/twin/selftest.mjs
```

`teardown.sh` is idempotent and never stops the Postgres 17 cluster itself
(it may be shared) — it only drops the twin database. If ports 8891/8892/8893
are held by a twin from a *different checkout*, kill those pids first
(`ss -tlnp`), or the health checks will pass against the wrong twin.

## Production-safety rules

- The twin never touches production Supabase, the live owner account, or the
  live hosted PWA. Every twin identity is twin-only; the anon/service keys are
  placeholders served by the twin gateway.
- The suite may only talk to URLs from `e2e/twin/twin.env` — enforced
  structurally by `e2e/harness/env.mjs`.
- No synthetic face fixtures are committed; consent is granted only through
  `set_face_consent`; face data never appears in any export/snapshot/queue
  assertion surface.
- Alerts are inert: `WHATSAPP_ALERT_TEMPLATES_APPROVED` is never true in any
  test environment; alert-path assertions check the inert reasons.
- Playwright and every other test dependency install only under `e2e/`.

## Cloud-promotion path

The local twin emulates Supabase with local Postgres 17 plus the repo's own
`auth_stub.sql` and gateway. If a test ever needs real Supabase Auth (magic-link
email), Storage, or Edge behaviors the stub can't emulate, promote the twin to a
dedicated Supabase project — a config swap, not a redesign:

1. Create a dedicated (never production) Supabase project; run
   `supabase/migrations/*.sql` there.
2. Run the seeder against it (`e2e/twin/seed.mjs` follows the `fixture.sql`
   persona pattern).
3. Point the twin at it by writing the real project URL and keys into
   `e2e/twin/twin.env` (`TWIN_SUPABASE_URL`, `TWIN_ANON_KEY`,
   `TWIN_SERVICE_ROLE_KEY`) — the PWA's localStorage override chain
   (`pgm-supabase-url` / `anon-key`) isolates clients from the database URL,
   so no app code changes.
4. Re-run `bash e2e/run.sh` — nothing else in the harness or specs changes.

## Layout

```
e2e/
├── run.sh                  # the single entrypoint
├── playwright.config.mjs   # viewports, reporters, failure evidence
├── twin/                   # D1 digital twin (reset/teardown/seed/selftest)
├── harness/                # D3 measurement layer (measure, ux, login, env)
├── specs/                  # D2 six flow specs
└── report/                 # per-run outputs (gitignored): report.md,
                            #   playwright.json, measurements.ndjson, html/, artifacts/
```
