# Edge-box runbook — entrance camera (OD-5 Phase One)

How to stand up the on-premises detection box that keeps the pitch's
safety promise — _if an unknown person enters the property, you will know
within minutes, on WhatsApp._ One RTSP camera at the entrance, one
Frigate instance detecting **person** presence in the **entrance zone**,
and a small JSON event forwarded to the WhatsApp service's
`POST /camera-event` endpoint, which applies the owner's alert rule,
quiet window, daily dedupe and send budget before messaging the owner.

This is the phase-one boundary, on purpose:

- **No identification of anyone.** Presence detection only — no face
  recognition, no matching against tenant profiles (that is the
  consent-gated `match_face`, a phase-two candidate).
- **Media never leaves the box.** Snapshots stay in `edge/media/` for
  three days. The WhatsApp alert is text-only.
- **One property, one camera, one rule.** The mess counter, extra
  cameras and multi-property routing are separate work orders.

The true acceptance gate is NOT this document: it is the **fresh
mini-PC dry run** (a blank box reaching a test alert end-to-end by
following only this guide) and the **seven-day live soak** at the pilot
property — both performed on-site, owner-side. Everything below is
rehearsed and validated as far as the build environment allows; the
dry run is where a real camera and real network surprise us.

## Components (what runs where)

| Piece | Image (pinned) | Role |
|---|---|---|
| Frigate | `ghcr.io/blakeblackshear/frigate:0.18.4` | NVR: RTSP in, person detection, zones, snapshots |
| Mosquitto | `eclipse-mosquitto:2` | MQTT broker — Frigate's only native event push |
| frigate-notify | `ghcr.io/0x2142/frigate-notify:v0.5.4` | Bridge: MQTT event -> HTTP POST `/camera-event` |
| mediamtx *(test rig)* | `bluenviron/mediamtx:1.22.1-ffmpeg` | Fake camera: loops `edge/sample/entrance-loop.mp4` over RTSP |
| WhatsApp service | this repo, `whatsapp/server.js` (unchanged) | Receives the event, evaluates rules, sends the alert |

> **Why frigate-notify?** Frigate (0.18.x) has no built-in HTTP webhook —
> its native event output is MQTT only. The documented bridge is
> frigate-notify, which subscribes to the broker and POSTs a JSON body
> you define. This is a deviation from the spec's "Frigate forwards over
> HTTP" phrasing; the spec's intent (events reach `/camera-event` over
> HTTP) is unchanged.

## Prerequisites

- Mini-PC (4 GB RAM minimum; any recent Intel N100-class box is ample
  for one 720p camera), on the property's network, wired preferred.
- Debian 12 + Docker Engine (Frigate's recommended base; see Frigate's
  installation docs). `docker compose` v2 available.
- An RTSP camera at the entrance (H.264, 720p+; give it a static IP or
  DHCP reservation). You need its stream URL: usually
  `rtsp://<user>:<pass>@<camera-ip>:554/<stream-path>` — check the
  camera manual or ONVIF Device Manager.
- The pilot property's **UUID** in PG Manager (Properties view).
- Outbound HTTPS from the box to `graph.facebook.com` is NOT needed
  (the service sends, not the box) — the box only needs to reach the
  WhatsApp service and, for the real camera, the LAN.

## Environment

Everything the edge stack reads lives in `edge/.env` (create from
`edge/.env.example`); the WhatsApp service's own variables are in
`docs/go-live.md` and are NOT repeated here except the one new key:

| Variable | Where | Required | Purpose |
|---|---|---|---|
| `EDGE_EVENT_TOKEN` | edge box **and** WhatsApp service | yes | Shared secret; the box sends it as `x-camera-token`, the service compares it. Generate with `openssl rand -hex 32`. The service falls back to `WHATSAPP_VERIFY_TOKEN` when unset — that fallback is for pre-upgrade compatibility only; **set the dedicated token and treat it as a required step.** |
| `EDGE_PROPERTY_ID` | edge box | yes | The pilot property's UUID; lands in the event payload. |
| `WHATSAPP_SERVICE_URL` | edge box | yes | Base URL of the WhatsApp service as reachable FROM the box (e.g. `http://<host-ip>:8787`). |
| `RTSP_URL` | edge box | yes | The camera stream; the test rig default is `rtsp://mediamtx:8554/entrance`. |
| `FRIGATE_UI_USERNAME` / `FRIGATE_UI_PASSWORD` | edge box | yes | Viewer credentials frigate-notify uses against Frigate's UI/API. |
| `WHATSAPP_OWNER_PHONE` | WhatsApp service | for alerts | Recipient of the owner alert. |
| `WHATSAPP_ALERT_TEMPLATES_APPROVED` | WhatsApp service | for alerts | `true` only after Meta approves `alert_to_owner` (see go-live.md — approval was still pending as of this spec). |

## Bringing the stack up

Run from `edge/`:

1. **Configure**: `cp .env.example .env` and fill every value. The
   `EDGE_EVENT_TOKEN` you generate here must be set on the WhatsApp
   service's environment too (restart the service after adding it).
2. **Create the media dir**: `mkdir -p media` (snapshots land here).
3. **Start**: `docker compose up -d`. Expect first pull to take a few
   minutes (Frigate's image is ~1 GB).
4. **Watch**: `docker compose logs -f frigate` — the first boot prints
   the generated admin password. Log into `https://<box-ip>:8971` to
   confirm the UI is up (the admin login is for you, not for
   frigate-notify), then `docker compose up -d frigate-notify` to
   apply. frigate-notify needs no UI credentials: it reads events over
   MQTT and talks to Frigate's internal, unauthenticated API port on
   the compose network (see edge/docker-compose.yml).
5. **Draw the zone**: in Frigate's UI → Settings → Camera
   configuration → Masks/Zones → adjust the `entrance_zone` polygon to
   your actual frame (the zone is named `entrance_zone`, not `entrance`
   — a Frigate zone may not share its camera's name), then copy the
   coordinates back into
   `edge/frigate/config.yml` (or edit via the UI, which writes the same
   config). Restart frigate after editing the file directly.

## Verification at each step

| Step | Check | Expected |
|---|---|---|
| Compose up | `docker compose ps` | All services `running` (or `Up`) |
| Camera stream | `docker compose logs frigate \| grep -i "error\|rtsp"` | No repeated RTSP connect errors |
| Detection | Frigate UI → camera → Debug view, walk past the entrance | `person` boxes appear; entering the zone thickens the zone line |
| MQTT leg | `docker compose logs frigate-notify` | "Connected to MQTT", later "Received event" lines |
| Forward leg | frigate-notify logs after a person event | HTTP 200 from the service (or the reason codes below) |

## The event contract (byte-identical payload)

The bridge POSTs this exact JSON to `<WHATSAPP_SERVICE_URL>/camera-event`
with header `x-camera-token: <EDGE_EVENT_TOKEN>`:

```json
{"type": "person", "propertyId": "<uuid>", "zone": "entrance", "timestamp": "2026-12-02T23:14:00Z"}
```

- `timestamp` must be a parseable ISO 8601 string (the bridge fills it
  from the event time).
- `zone` MUST be `entrance` — the service rejects anything else.
- `snapshotPath` (path on the box) is accepted and dropped by the
  service; the bridge omits it — snapshots never leave the box.
- `count` is accepted (headcount capture's field) and ignored for
  person events.

To test the service by hand, from the box (or anywhere that can reach
it) — this is the same payload the bridge sends:

```bash
curl -s -X POST "http://<service-host>:8787/camera-event" \
  -H "Content-Type: application/json" \
  -H "x-camera-token: $EDGE_EVENT_TOKEN" \
  -d '{"type": "person", "propertyId": "<uuid>", "zone": "entrance", "timestamp": "2026-12-02T23:14:00Z"}'
```

Responses — always HTTP 200 with a JSON body, never a 500:

| Body | Meaning |
|---|---|
| `{"ok":true,"alerted":true,"reason":null}` | Alert fired: rule enabled, inside quiet window, first for this subject today, sent to the owner |
| `{"ok":true,"alerted":false,"reason":"outside-quiet-window"}` | Rule on but current time is outside the quiet window |
| `{"ok":true,"alerted":false,"reason":"dedupe"}` | Already alerted for this subject today (one alert per subject per day) |
| `{"ok":true,"alerted":false,"reason":"rule-disabled"}` | The rule exists but the toggle is off |
| `{"ok":true,"alerted":false,"reason":"no-rules"}` | No `alert_rules` row for this property yet |
| `{"ok":true,"alerted":false,"reason":"templates-unapproved"}` | Service's `WHATSAPP_ALERT_TEMPLATES_APPROVED` is not `true` |
| `{"ok":true,"alerted":false,"reason":"no-recipient"}` | `WHATSAPP_OWNER_PHONE` not set on the service |
| `{"ok":true,"alerted":false,"reason":"bad-event"}` | Malformed: missing `propertyId`, wrong `zone`, or unparseable `timestamp` |
| `{"ok":true,"alerted":false,"reason":"budget-exhausted"}` | Daily send budget (default 20) used up |

A wrong or missing token answers **401 unauthorized** before the body
is read. This is the check the mini-PC dry run hinges on.

## Verifying the alert actually landed

1. **alert_log row** (Supabase, service_role or the owner's SQL editor):

   ```sql
   select day, subject, channel, template_name, created_at
   from alert_log
   where subject = 'unmatched-face'   -- the shipped dedupe subject for this rule
   order by created_at desc limit 5;
   ```

   A fired event inserts one row for today; a second same-day event
   must NOT add a second row (unique index on `(rule_id, subject, day)`).
2. **Owner's WhatsApp**: with the template approved and the flag set,
   the owner's phone receives the `alert_to_owner` template, whose
   person-event wording is
   _"Person detected at the <property> entrance at <time> during quiet hours."_
   Until Meta approves the template, the same event path stops at
   `templates-unapproved` — expected, not a bug.

## Testing without hardware (the bundled rig)

`edge/docker-compose.yml` includes a fourth service, `mediamtx`, which
serves the bundled 15-second clip (`edge/sample/entrance-loop.mp4`) as
an endless RTSP stream at `rtsp://mediamtx:8554/entrance`. With
`RTSP_URL` left at its test default, the full chain — Frigate
detection → MQTT → frigate-notify → service → (inert until approved)
WhatsApp — runs on the box with no camera. What the loop demonstrates:
detection, zoning and the forward all work; it cannot demonstrate the
quiet-window boundary (the loop fires whenever the wall clock is inside
the window), which is what the manual curl above is for.

What was validated in the build environment (recorded, not assumed):
compose file parses; the looped RTSP stream serves; the curl above
against a locally run `whatsapp/server.js` with `EDGE_EVENT_TOKEN` set
returns the in-window `{alerted:true}` and out-of-window
`{alerted:false, reason:"outside-quiet-window"}` responses against a
locally created `alert_rules` row. See the PR description for the
exact commands and outputs.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Service answers `401` to the bridge | `EDGE_EVENT_TOKEN` mismatch: the value in `edge/.env` differs from the service's env. Both must be identical, byte for byte. Restart both sides after changing. |
| `reason: "no-rules"` | No `alert_rules` row for `EDGE_PROPERTY_ID`. The owner's Settings → Camera alerts card creates it (toggle the stranger alert on and save). |
| `reason: "templates-unapproved"` | Expected until Meta approves `alert_to_owner` (docs/go-live.md). Nothing to fix on the box. |
| `reason: "dedupe"` right after a fired alert | Working as designed — one alert per subject per day. |
| No detection in the Frigate UI | Camera stream not reaching the box (check `docker compose logs frigate`); or the person is outside the drawn zone (Debug view shows the zone line thicken only on entry). |
| frigate-notify logs MQTT errors | Mosquitto not up (`docker compose ps`), or the broker address changed. The compose default (`mosquitto:1883`) needs no edit. |
| Alert wording says "the PG entrance" instead of the property name | The service could not resolve the property name for `EDGE_PROPERTY_ID` — check the UUID (the event still processes; the wording degrades gracefully). |
| Frigate UI unreachable | First boot generates an admin password — `docker compose logs frigate`. Also confirm 8971 is not blocked by the box's firewall. |
| Service 500s on an event | Out of the ordinary (a camera event should answer 200 with a reason). Check the service logs; a store outage is the usual suspect. |

## Roll the stack forward (real camera)

1. Point `RTSP_URL` at the camera's stream, `docker compose up -d`.
2. Remove the `mediamtx` service (and `edge/mediamtx.yml` +
   `edge/sample/`) or leave them dormant — they are inert unless
   referenced.
3. Re-draw the entrance zone for the real frame.
4. Schedule the seven-day soak: quiet-window alerts on the owner's real
   WhatsApp, zero daytime alerts, ≤2 false alerts/day budget, owner
   toggles the rule off from the PWA and alerting stops. Log every
   anomaly; the soak log is the pilot's go/no-go artifact.
