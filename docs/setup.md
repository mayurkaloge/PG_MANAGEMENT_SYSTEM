# Setup on any machine

How to bring PG Manager up from a fresh clone of this repository — the local
demo first, then the full Supabase stack and the WhatsApp service. Docker is
only needed for the optional edge stack (see [docs/edge-runbook.md](edge-runbook.md)).

## Prerequisites

- **Node.js ≥ 18** (18 or 20 LTS) — `node --version` to confirm. The app and
  the WhatsApp service use only the standard library.
- **git** — nothing else for Options A and B.

## Option A — Local demo, zero config

No accounts, no keys, no network beyond the install:

```bash
git clone https://github.com/mayurkaloge/PG_MANAGEMENT_SYSTEM.git
cd PG_MANAGEMENT_SYSTEM
node dev/stub-server.js
```

Then open http://localhost:8888.

**Verify:** the login page renders (no "not configured yet" notice — the stub
serves its own config) and signing in with the seeded accounts works: staff
tab `owner@pg.test` / `owner1234` and `manager@pg.test` / `manager1234`;
tenant tab phone `9876500013`, any 6-digit code. The seeded property, rooms,
tenants, rent, complaints and meals are visible under the staff accounts. The
PWA install prompt also works here (the service worker registers on
`localhost`).

The stub server serves the PWA, emulates the Supabase auth/REST surface the
app touches, and holds seeded data in memory — it is for dogfooding, never
production. (Opening `index.html` from the file system also loads the app, but
shows a "not configured yet" notice; the stub is the better first run.)

## Option B — Full stack with Supabase

### 1. Create the Supabase project

Create a project at [supabase.com](https://supabase.com). Note the project URL
and keys from Project Settings → API; you will need the **URL**, the **anon
key** (browser) and the **service role key** (WhatsApp service only — it
bypasses RLS and must never reach the browser).

### 2. Apply the migrations, in filename order

The migrations are plain SQL and run on vanilla Postgres — `psql` or the
Supabase SQL editor, in this order:

```bash
psql "$SUPABASE_DB_URL" -f supabase/migrations/00001_schema.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00002_functions.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00003_rls.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00004_storage.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00005_updated_at.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00006_whatsapp.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00007_meter_pipeline.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00008_booking_status_check.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00009_import_v1.sql
psql "$SUPABASE_DB_URL" -f supabase/migrations/00010_camera_attendance.sql
```

(or `supabase db push` with the Supabase CLI, which applies
`supabase/migrations/` in order automatically — see
[supabase/README.md](../supabase/README.md)).

The Supabase CLI manages role grants (`anon`/`authenticated`/`service_role`)
itself. With raw `psql` against the Supabase-hosted project, the grants the
migrations rely on (`grant ... to authenticated`, plus the explicit grants in
00007/00010) apply because those roles already exist there — no extra step.

**Verify:** `psql "$SUPABASE_DB_URL" -c "\dt public.*"` lists the tables
(properties, rooms, beds, tenants, profiles, audit, …), and

```bash
psql "$SUPABASE_DB_URL" -c "select id from storage.buckets"
```

shows both private buckets the code expects: `meter-photos` (created by
00004) and `face-reference` (created by 00010). Nothing else to create by
hand — the migrations create the buckets.

### 3. Point the app at the project

The PWA reads its config from `config.js`:

```js
window.PGM_CONFIG = {
  supabaseUrl: "https://YOUR-PROJECT.supabase.co",
  supabaseAnonKey: "YOUR-ANON-KEY",
};
```

(For development without editing the file, set the `pgm-supabase-url` and
`pgm-supabase-anon-key` localStorage keys instead.)

**Verify:** serve the folder (`python3 -m http.server 8080`), open the app —
the "not configured yet" notice is gone and the login form reaches Supabase.

### 4. Create the first owner account

There is no self-serve signup: the signup trigger `handle_new_user`
(supabase/migrations/00003_rls.sql) gives every new auth user a `tenant`
profile by default, and reads `raw_user_meta_data->>'role'` when present. So
the first owner signs up with `owner` in their user metadata — e.g. from the
Supabase dashboard (Authentication → Add user), then promote the profile:

```sql
update public.profiles set role = 'owner'
where user_id = (select id from auth.users where email = 'owner@example.com');
```

Everyone after that is created by the owner inside the app (managers) or
links themselves as a tenant (OTP login keyed to their phone).

**Verify:** sign in as that user in the app — the owner dashboard loads
(all tabs), and the `profiles` row for the user has `role = 'owner'`.

### 5. Run the WhatsApp service

All secrets come from the environment — the service refuses to start without
the two required keys (whatsapp/server.js `REQUIRED_KEYS`). The service reads
everything at boot; restart it to pick up changes.

| Variable | Required | Purpose |
|---|---|---|
| `WHATSAPP_APP_SECRET` | yes | HMAC verification of Meta webhook deliveries |
| `WHATSAPP_VERIFY_TOKEN` | yes | Meta subscription handshake; also the `/camera-event` token fallback |
| `WHATSAPP_ACCESS_TOKEN` | yes | Cloud API bearer token for sending |
| `WHATSAPP_PHONE_NUMBER_ID` | yes | The business number's sender id |
| `SUPABASE_URL` | yes | Store access (PostgREST) |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Store access (service-role, audited paths only) |
| `EDGE_EVENT_TOKEN` | recommended | Shared secret for edge `/camera-event` posts; when unset the service falls back to `WHATSAPP_VERIFY_TOKEN` |
| `OCR_PROVIDER_URL` / `OCR_API_KEY` | optional | External OCR provider for meter photos; without them, photos are stored and flagged for manual review |
| `WHATSAPP_OWNER_PHONE` | for digests/alerts | Recipient for bot-initiated templates |
| `WHATSAPP_ALERT_TEMPLATES_APPROVED` | for alerts | Set to `true` ONLY after Meta approves the alert template |
| `WHATSAPP_ALERT_DAILY_BUDGET` | optional | Daily send cap per rule (default 20) |

Run it (no `npm install` — there are no dependencies). `whatsapp/server.js`
is a module, so a one-line launcher starts it with the process environment:

```bash
WHATSAPP_APP_SECRET=... \
WHATSAPP_VERIFY_TOKEN=... \
WHATSAPP_ACCESS_TOKEN=... \
WHATSAPP_PHONE_NUMBER_ID=... \
SUPABASE_URL=https://YOUR-PROJECT.supabase.co \
SUPABASE_SERVICE_ROLE_KEY=... \
node -e "require('./whatsapp/server.js').startServer(process.env, 8787)"
```

**Verify:**

```bash
curl http://localhost:8787/healthz   # → 200, liveness
```

The webhook verification handshake: Meta calls
`GET /webhook?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`; the
service responds with the challenge only when `hub.verify_token` equals
`WHATSAPP_VERIFY_TOKEN`. Registering the webhook URL with Meta is a
Meta-console job with its own ordering and prerequisites — follow
[docs/go-live.md](go-live.md), which also covers the alert template approval
the alerts need before they can send.

### 6. Full check

```bash
npm run check
```

**Verify:** the linter passes every file and node --test reports 171 passing
tests, exit code 0.

## Option C — Edge stack (optional, on-premises camera box)

The entrance-camera pilot runs on its own mini-PC at the property: Frigate,
Mosquitto, frigate-notify (and MediaMTX as a fake test camera) under Docker
Compose, forwarding person-presence events to the WhatsApp service's
`/camera-event` endpoint. It has its own runbook with its own acceptance gate:
[docs/edge-runbook.md](edge-runbook.md). Nothing in Options A or B requires it.

## Hosting notes

- **The WhatsApp service needs an always-on host with public HTTPS** — Meta
  delivers webhooks to it and retries on 5xx. A laptop that sleeps will drop
  messages.
- **The footprint is modest.** The app is static files; the service is one
  Node process measured around tens of MB of RSS — the app tier fits an
  8 GB laptop comfortably.
- **Supabase free tier** covers a single property with headroom: 500 MB
  database, 1 GB file storage (meter photos are the main consumer, capped at
  10 MiB each by the bucket policy). If self-hosting ever makes sense, the
  schema, policies and functions run on vanilla Postgres — the OD-4 test
  twin proves it; Supabase Auth and Storage are the only pieces that would
  need replacing.
- Keep every token in the environment or your secret store. Nothing in this
  repo's docs or source names a real credential — `config.js` ships empty on
  purpose.
