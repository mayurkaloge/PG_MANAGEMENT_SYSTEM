# PG Manager — Phase 1 (Foundation)

A mobile-first, installable PWA for running a PG (paying guest accommodation), hostel or co-living property. Built for owners: rent collected over UPI straight to the owner's account, meals, complaints, staff, P&L — and a **locked, append-only history** of every change so records come from what actually happens, not from what someone types in later.

**No backend, no build step.** Open `index.html` (or serve the folder with any static server) and it works. All data lives in your browser's localStorage; export/import a JSON backup from Settings.

## Run it

```bash
# option 1: just open the file
open index.html

# option 2: serve it (enables the service worker / offline install)
python3 -m http.server 8080
# then visit http://localhost:8080
```

First run offers **Load demo data** (1 property, 3 rooms, 7 beds, 4 tenants, rent history, a pending waiver, complaints, staff, expenses) or **Start clean**. Demo data can also be loaded/erased from Settings at any time.

## What's inside (Phase 1 scope)

| Area | Where | What you can do |
|---|---|---|
| Today | Today tab | Daily owner digest: overdue rent, rent due soon, new/open complaints, unapproved waivers, pending verifications, move-ins/move-outs in last 24h, occupancy & collection stats |
| Property | Property tab | Properties → rooms → beds; bed status (vacant / occupied / maintenance), per-bed rent |
| Bookings | Bookings tab | Enquiries → contacted → confirmed → move-in (creates tenant + occupies bed), waitlist, close |
| Tenants | Tenants tab | Tenant records with Aadhaar e-KYC and police verification status flags (Phase 1 placeholder — references noted, uploads in Phase 2), e-signed agreements, check-out |
| Rent | Rent tab | Monthly rent per tenant (auto-generated from bed rent), UPI payment deep links (`upi://pay?...` to the owner's VPA), record payments → numbered digital receipts (printable), reminders-due filter, discount/waiver request → owner approval |
| Electricity | Electricity tab | Manual monthly meter readings per room; units × rate, split equally across occupied beds |
| Meals | Meals tab | Weekly food menu, per-meal plate counts for the kitchen, paid guest meal passes counter (income) |
| Complaints | Complaints tab | Log with priority, open → in progress → resolved, threaded notes |
| Staff | Staff tab | Staff list, daily attendance, monthly salary paid |
| P & L | P & L tab | Monthly rent collected + pass income − expenses − salaries = profit/loss; expense log |
| Tenant view | Tenant view tab | Read-only portal per tenant: balance + UPI pay button, receipts, today's meals, complaints, signed agreement |
| History | History tab | The full locked log, filterable; every record also has its own History button |
| Settings | Settings tab | PG name / owner UPI VPA, JSON export & import, demo data, clean start |

## Locked history — how it works

Every mutation (create, edit, delete, payment, approval, note) appends a snapshot entry to `db.audit` with a sequence number, timestamp, actor, entity, action and a human-readable summary. The app never edits or removes audit entries — an edit adds a new entry. Per-record history is shown from these entries; the History tab shows the whole log. Because the log is just data in your backup file, an export proves what was recorded and when.

## Tech notes

- Plain HTML/CSS/JS (ES2018+, no framework, no dependencies), matching the owner's loan-planner PWA pattern.
- `manifest.json` + `sw.js` (network-first with cache fallback) make it installable and offline-capable; the service worker only registers over http(s).
- Currency INR (₹), English UI, mobile-first layout with light/dark theme toggle.
- Single localStorage key `pgm-db-v1`; export/import moves the entire database including history.

## Roadmap

Phase 1 (this repo) is the Foundation. Next per the approved proposal: Phase 2 Smart Verification (photo/AI-assisted Aadhaar & police verification), Phase 3 Vision AI (meter photo reading, gate evidence), Phase 4 Predictive Intelligence, Phase 5 Platform Expansion.

## Camera attendance (OD-3)

The manager's camera view marks tenant attendance from a phone at the
entrance. Three things it will never do: record video, stream frames off the
device, or identify a stranger — unmatched faces are counted and timestamped,
never identified.

### Enrollment & consent

Enrollment happens once per tenant, on the manager's phone, with the tenant
present:

1. Open the tenant's record → **Enroll face**. The camera captures one
   reference photo.
2. The consent screen shows a plain-language explanation (what is stored: one
   reference photo and a 128-number face signature; what it is used for:
   attendance matching only; how to undo it) and records the tenant's
   agreement plus a free-text basis note (e.g. "verbal at move-in").
3. The embedding is computed on-device and stored in
   `tenant_face_profiles`; the photo goes to the private `face-reference`
   bucket. Neither ever appears in backups, exports, or audit data.

**Revocation** is a deletion, not a flag: revoking consent nulls the
embedding, deletes the reference photo, and stops matching the same session.
The tenant's attendance falls back to the manual mark.

### Manual fallback

A tenant without consent is never matched and never blocks attendance. The
same camera view lists every tenant with today's state; anyone can be marked
by tap (`method: manual`). The camera is an accelerator, never a gate.

### Alerts

Condition alerts (stranger after hours, occupancy over limit) deliver through
the WhatsApp service and require both an enabled rule and an approved Meta
template — see `docs/go-live.md` for the template wording and the go-live
order. Rules ship disabled; the service is inert until you turn them on.
For the OD-5 entrance-camera pilot (on-prem Frigate box forwarding person
events to this service), see `docs/edge-runbook.md` and `edge/`.
