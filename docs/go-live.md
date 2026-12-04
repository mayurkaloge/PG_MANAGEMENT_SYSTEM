# WhatsApp service go-live guide

How to take the WhatsApp webhook service (D3/D4, `whatsapp/server.js`, port
8787) from code to live Meta Cloud API delivery — including the OD-3 alert
templates, whose approval is an operational prerequisite with day-scale lead
time.

## Environment

The service reads everything from the environment — nothing is hardcoded:

| Variable | Required | Purpose |
|---|---|---|
| `WHATSAPP_APP_SECRET` | yes | HMAC verification of Meta webhook deliveries |
| `WHATSAPP_VERIFY_TOKEN` | yes | Meta subscription handshake; also the `/camera-event` token |
| `WHATSAPP_ACCESS_TOKEN` | yes | Cloud API bearer token |
| `WHATSAPP_PHONE_NUMBER_ID` | yes | The business number's sender id |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | yes | Store access (service-role, audited paths only) |
| `WHATSAPP_OWNER_PHONE` | for digests/alerts | Recipient for bot-initiated templates |
| `WHATSAPP_ALERT_TEMPLATES_APPROVED` | for alerts | Set to `true` ONLY after Meta approves the alert template |
| `WHATSAPP_ALERT_DAILY_BUDGET` | optional | Daily send cap per rule (default 20) |

## Meta alert templates (OD-3 D4)

Alerts outside a tenant's 24-hour reply window are template-only. The
`daily_digest` template is approved; the alert template below is NOT — apply
for it in the Meta Business console (WhatsApp Manager → Message templates →
Create template) while the build runs. **The alert rules ship disabled and
the service is inert until this approval arrives and you flip the flag.**

Apply for ONE template covering both v1 rules — the variable parts are body
parameters, so the same template serves stranger-after-hours and
occupancy-over-limit:

- **Name:** `alert_to_owner`
- **Category:** `UTILITY` (operational notification about the property)
- **Language:** `en`
- **Body (exact suggested wording):**

```
PG Manager alert: {{1}}.

{{2}}

You can disable these alerts in the manager app's alert settings.
```

- **Parameter notes:** `{{1}}` is the alert title (`Unmatched face at the
  entrance during quiet hours` / `Occupancy over limit`); `{{2}}` is the
  detail line (timestamp + "no tenant matched", or the count vs the limit).
  Sample values for submission: `{{1}}` = `Occupancy over limit`, `{{2}}` =
  `Headcount capture read 15 people in frame — over the limit of 12.`

Submission notes: UTILITY with factual wording approves fastest; avoid words
like "security threat" or "intruder" (Meta reads them as surveillance and
may reject or re-categorize). Approval takes days — this is why the spec
sequences alerts last.

## Going live with alerts (in order)

1. Submit `alert_to_owner` per the wording above; wait for approval.
2. In the manager app, create the property's `alert_rules` row (all flags
   default **false** — the inert-by-default posture) and enable only the
   rules you want.
3. Set `WHATSAPP_OWNER_PHONE` (with country code, digits only).
4. Set `WHATSAPP_ALERT_TEMPLATES_APPROVED=true` and restart the service.
5. Verify: post a test headcount event over the limit with
   `x-camera-token: $WHATSAPP_VERIFY_TOKEN` to `/camera-event` — the owner
   phone receives exactly one `alert_to_owner` message; a second identical
   event the same day is suppressed by the dedupe index (no send).

## Limitations (documented, accepted)

- **Single process, no locks.** Rule evaluation runs inline in the one Node
  service; the `alert_log` one-open unique index is the only concurrency
  guard. Acceptable at one property; revisit if the service is ever scaled
  out.
- **At-most-once alerts.** The alert_log row is written before the send; a
  crash between the two loses that alert for the day. This is the accepted
  tradeoff — the alternative (send first, log after) can spam WhatsApp on
  retries, which is the worse failure.
- **Local-time quiet window.** The quiet window evaluates in the service's
  local time; run the service in the property's timezone.
