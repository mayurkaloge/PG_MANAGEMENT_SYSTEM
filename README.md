# PG Manager

A mobile-first, installable PWA for running a PG (paying guest accommodation),
hostel or co-living property. Owner, manager and tenant roles get separate,
route-guarded dashboards over the same audited data: rent collected over UPI
straight to the owner's account, numbered receipts, monthly meter readings with
photo OCR, meals, complaints, staff, and P&L — every change appended to a
**locked, append-only history** so records come from what actually happened,
not from what someone types in later.

The app works offline: when the network drops, a snapshot of the signed-in
role's data keeps the screens working and writes queue durably, replaying
through the same commit path on reconnect.

A Node.js WhatsApp Business service gives tenants a chat channel (balance,
receipts, complaints, meter-photo intake by chat) and sends the owner a daily
digest plus condition-based alerts. Camera attendance is consent-gated and
human-confirmed: a tenant without consent is never matched and never blocks
attendance, face data never enters backups or the audit trail, and revoking
consent deletes the embedding and reference photo outright. The entrance-camera
pilot (OD-5) forwards person-presence events from an on-premises Frigate box to
WhatsApp — text-only alerts; snapshots never leave the edge machine.

## Architecture

Four pieces, no build step anywhere in the app tier:

| Piece | What it is | Where |
|---|---|---|
| **PWA** | Plain HTML/CSS/JS (ES2018+, zero dependencies beyond a vendored Supabase client); `manifest.json` + `sw.js` make it installable and offline-capable | Any static host |
| **WhatsApp service** | Single dependency-free Node.js process (`whatsapp/server.js`, default port 8787): webhook signature gate → phone attribution → audited intent, plus `/camera-event` intake for the edge box and a 9am digest scheduler | Always-on host with public HTTPS |
| **Supabase** | Postgres + Auth + Storage + PostgREST, with Row Level Security on every table; two private Storage buckets (`meter-photos`, `face-reference`) created by migrations | Supabase project |
| **Edge stack (optional)** | Frigate + Mosquitto + frigate-notify (+ MediaMTX as a test camera) via Docker Compose on a mini-PC; forwards person-presence JSON to the service's `/camera-event` endpoint | On-property box |

The schema, policies and functions are vanilla Postgres — the test suite runs
them on a disposable Postgres 17 "digital twin" — so self-hosting Postgres is
possible if Supabase ever stops fitting; Auth and Storage are the
Supabase-specific pieces.

## Repo layout

```
index.html, app.js, api.js, auth.js, store.js, offline.js, dashboards.js,
routes.js, import.js, config.js, sw.js, manifest.json
            The PWA itself: role dashboards, offline snapshots and write
            queue, audited store, V1-import, runtime config.
vision/     Camera attendance + headcount capture (on-device embedding).
whatsapp/   The Node.js WhatsApp webhook service (no npm dependencies).
supabase/   Migrations (schema, functions, RLS, storage, meter pipeline,
            camera attendance), SQL test harness, README.
edge/       Docker Compose stack for the entrance-camera pilot: Frigate,
            Mosquitto, frigate-notify, MediaMTX test rig, sample clip.
dev/        Stub server: a dependency-free stand-in for the Supabase surface,
            with seeded data — the zero-config demo.
test/       Node's built-in test runner suite + the dependency-free linter.
e2e/        Headless Playwright suite against a disposable Postgres-17
            digital twin (twin reset, gateway, three-persona specs, reports).
docs/       setup.md, go-live.md (WhatsApp/Meta), edge-runbook.md (camera box).
```

## Run the demo

The fastest way to see the app with data is the stub server — a stand-in for
the Supabase surface with seeded staff, a tenant, rent, complaints and meals:

```bash
node dev/stub-server.js     # then visit http://localhost:8888
# staff:   owner@pg.test / owner1234 · manager@pg.test / manager1234
# tenant:  phone 9876500013, any 6-digit code
```

Opening `index.html` directly, or serving the folder with
`python3 -m http.server 8080`, runs the same PWA without a backend: it loads
and shows a login screen explaining that the app is not configured yet — real
data needs either the stub server or a Supabase project (see
[docs/setup.md](docs/setup.md)).

The stub is for dogfooding only, never production.

## Testing

```bash
npm run check        # dependency-free lint + node --test (171 tests)
bash e2e/run.sh      # headless Playwright e2e against the disposable
                     # Postgres-17 digital twin; writes e2e/report/report.md
```

`npm run check` needs nothing but Node. The e2e suite additionally needs
Postgres 17 on port 5433 and a Playwright Chromium — see [e2e/README.md](e2e/README.md).

## Setup and operations

| Document | Covers |
|---|---|
| [docs/setup.md](docs/setup.md) | Bringing the app up on any machine: local demo, full Supabase stack, WhatsApp service configuration |
| [docs/go-live.md](docs/go-live.md) | Taking the WhatsApp service live with Meta: templates, alert approval, webhook registration |
| [docs/edge-runbook.md](docs/edge-runbook.md) | The entrance-camera edge box: Frigate config, wiring to `/camera-event`, safety boundary |
