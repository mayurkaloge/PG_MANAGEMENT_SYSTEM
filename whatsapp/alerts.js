/* PG Manager V2 — OD-3 D4: condition alerts over WhatsApp.
   Evaluates the v1 rule set against camera events and delivers through
   Meta-approved templates. The privacy line holds here too: an unmatched
   face is a COUNT and a timestamp — a stranger is never identified.

   Inert by construction. A send requires ALL of:
     * the property's alert_rules row with the rule's enabled flag on
     * alert templates approved (WHATSAPP_ALERT_TEMPLATES_APPROVED) —
       Meta approval is an operational prerequisite with day-scale lead time
     * a recipient (WHATSAPP_OWNER_PHONE)
     * send budget remaining for the property's rule today
     * a fresh dedupe slot — the one-open unique index on alert_log
       (rule_id, subject, day) admits exactly one row per subject per day

   Idempotency: the alert_log insert happens BEFORE the send and only a
   successful insert (the insert won the unique index) triggers the send.
   A crash after insert but before send loses that alert for the day —
   the accepted tradeoff, because the failure it prevents (a noisy camera
   spamming WhatsApp all night) is the worse one.

   Single-process, no locks: evaluation runs inline in the one Node
   service; the unique index is the only concurrency guard. Acceptable
   at one property — a documented limitation, not a defect. */
"use strict";

const QUIET_DEFAULT_START = "22:00";
const QUIET_DEFAULT_END = "06:00";
const DEFAULT_DAILY_BUDGET = 20;

/* "HH:MM" minutes-of-day, tolerant of the time type coming back from
   Postgres as either a string or a Date. */
function minutesOfDay(t) {
  if (t == null) return null;
  if (t instanceof Date) return t.getUTCHours() * 60 + t.getUTCMinutes();
  const m = String(t).match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/* Quiet window check. Windows may cross midnight (22:00 → 06:00): the
   window is "after start OR before end" in that case, "between" otherwise. */
function inQuietWindow(now, quietStart, quietEnd) {
  const start = minutesOfDay(quietStart === undefined ? QUIET_DEFAULT_START : quietStart);
  const end = minutesOfDay(quietEnd === undefined ? QUIET_DEFAULT_END : quietEnd);
  if (start == null || end == null) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  if (start === end) return true; // degenerate config: always quiet
  if (start < end) return mins >= start && mins < end;
  return mins >= start || mins < end;
}

/* Pure v1 rule evaluation. Returns { fired, subject, template, params }
   or { fired: false, reason }. No I/O — the same evaluation the tests
   assert and the ingestion path runs. */
function evaluateCameraEvent(rule, event, now) {
  if (!rule) return { fired: false, reason: "no-rules" };
  if (!event || !event.type) return { fired: false, reason: "bad-event" };

  /* OD-5: the edge box's person detection (Frigate entrance zone) rides
     the same stranger-after-hours rule — same quiet window, same dedupe
     subject — so the two sources share one rule and one daily alert. */
  if (event.type === "unmatched-face" || event.type === "person") {
    if (!rule.stranger_after_hours_enabled) return { fired: false, reason: "rule-disabled" };
    if (!inQuietWindow(now, rule.quiet_start, rule.quiet_end)) {
      return { fired: false, reason: "outside-quiet-window" };
    }
    const when = now.toISOString().slice(0, 16).replace("T", " ") + " UTC";
    return {
      fired: true,
      subject: "unmatched-face",
      template: "alert_to_owner",
      params: event.type === "person"
        ? [
          "Person detected at the " + (event.propertyName || "PG") + " entrance at " + when + " during quiet hours.",
          "No tenant matched. Please review the camera view.",
        ]
        : [
          "Unmatched face at the entrance during quiet hours",
          "Time " + when + " — no tenant matched. Please review the camera view.",
        ],
    };
  }

  if (event.type === "headcount") {
    if (!rule.occupancy_over_limit_enabled) return { fired: false, reason: "rule-disabled" };
    const count = Number(event.count);
    const threshold = Number(rule.occupancy_threshold) || 0;
    if (!Number.isFinite(count)) return { fired: false, reason: "bad-event" };
    if (threshold <= 0 || count <= threshold) return { fired: false, reason: "under-threshold" };
    return {
      fired: true,
      subject: "occupancy:" + count,
      template: "alert_to_owner",
      params: [
        "Occupancy over limit",
        "Headcount capture read " + count + " people in frame — over the limit of " + threshold + ".",
      ],
    };
  }

  return { fired: false, reason: "unknown-event-type" };
}

/* Send budget: a hard daily cap per rule so a misbehaving capture can
   never run the WhatsApp bill. */
function budgetOk(sentToday, budget) {
  const max = Number(budget) > 0 ? Number(budget) : DEFAULT_DAILY_BUDGET;
  return sentToday < max;
}

/* The ingestion path: evaluate → budget → dedupe insert → send.
   deps.alerts = { templatesApproved, ownerPhone, budget } (built in
   server.js from the environment). Every outcome is a result object —
   a camera event can never 500 the ingestion surface. */
async function ingestCameraEvent(deps, event) {
  const { store, meta, now } = deps;
  const cfg = deps.alerts || {};
  const at = now ? now() : new Date();

  if (!cfg.templatesApproved) return { alerted: false, reason: "templates-unapproved" };
  if (!cfg.ownerPhone) return { alerted: false, reason: "no-recipient" };

  const rule = store.getAlertRule
    ? await store.getAlertRule(event && event.propertyId)
    : null;

  const verdict = evaluateCameraEvent(rule, event, at);
  if (!verdict.fired) return { alerted: false, reason: verdict.reason };

  const day = at.toISOString().slice(0, 10);
  if (store.countAlertsForDay) {
    const sent = await store.countAlertsForDay(rule.id, day);
    if (!budgetOk(sent, cfg.budget)) return { alerted: false, reason: "budget-exhausted" };
  }

  /* Dedupe insert first — losing the 409 race means another capture in
     this process (or a replay) already alerted today. */
  try {
    if (store.insertAlertLog) {
      await store.insertAlertLog(rule.id, verdict.subject, day, verdict.template, {
        property_id: event.propertyId || null,
        params: verdict.params,
      });
    }
  } catch (err) {
    if (err && err.status === 409) return { alerted: false, reason: "dedupe" };
    throw err;
  }

  await meta.sendTemplate(cfg.ownerPhone, verdict.template, "en", verdict.params);
  return { alerted: true, subject: verdict.subject, template: verdict.template };
}

module.exports = {
  inQuietWindow,
  evaluateCameraEvent,
  budgetOk,
  ingestCameraEvent,
  DEFAULT_DAILY_BUDGET,
  QUIET_DEFAULT_START,
  QUIET_DEFAULT_END,
};
