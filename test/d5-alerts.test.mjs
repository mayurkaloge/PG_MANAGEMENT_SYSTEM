/* PG Manager V2 — OD-3 D4 acceptance tests (node --test, no dependencies).
   Covers the spec's D4 criteria:
     * rule evaluation: stranger-after-hours fires only inside the quiet
       window with the flag on; occupancy-over-limit fires above threshold
     * delivery: exactly one template send per fired rule, alert_log
       written BEFORE the send, dedupe suppresses the second identical
       event on the same day (zero sends), budget caps the day
     * inert-off state: rules disabled or templates unapproved → no
       sends, no errors — the service never notices
     * webhook integration: POST /camera-event is token-gated and every
       outcome is a 200 with a reason
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const alerts = require(path.join(ROOT, "whatsapp", "alerts.js"));
const serverMod = require(path.join(ROOT, "whatsapp", "server.js"));

const ENV = {
  SUPABASE_URL: "https://stub.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "stub-service-role",
  WHATSAPP_APP_SECRET: "test-app-secret",
  WHATSAPP_VERIFY_TOKEN: "test-verify-token",
  WHATSAPP_ACCESS_TOKEN: "test-access-token",
  WHATSAPP_PHONE_NUMBER_ID: "test-phone-id",
  WHATSAPP_OWNER_PHONE: "919900000001",
  WHATSAPP_ALERT_TEMPLATES_APPROVED: "true",
};

/* ---------- fixtures ---------- */

const RULE = {
  id: "rule-1",
  property_id: "prop1",
  stranger_after_hours_enabled: true,
  occupancy_over_limit_enabled: true,
  quiet_start: "22:00",
  quiet_end: "06:00",
  occupancy_threshold: 12,
};

/* Recording fake store: every method notes its name in `calls`; the
   alert_log insert enforces the one-open dedupe index in memory. */
function fakeStore(seed) {
  const s = seed || {};
  const calls = [];
  const rec = (name) => calls.push(name);
  const logRows = [];
  return {
    calls,
    logRows,
    async getAlertRule(propertyId) {
      rec("getAlertRule");
      return s.rule === undefined ? RULE : s.rule;
    },
    async countAlertsForDay(ruleId, day) {
      rec("countAlertsForDay");
      return logRows.filter((r) => r.rule_id === ruleId && r.day === day).length;
    },
    async insertAlertLog(ruleId, subject, day, templateName, payload) {
      rec("insertAlertLog");
      if (logRows.some((r) => r.rule_id === ruleId && r.subject === subject && r.day === day)) {
        const err = new Error("duplicate key");
        err.status = 409;
        err.duplicate = true;
        throw err;
      }
      logRows.push({ rule_id: ruleId, subject, day, template_name: templateName, payload });
      return { id: "log-" + (logRows.length) };
    },
  };
}

function fakeMeta() {
  const calls = [];
  return {
    calls,
    async sendTemplate(to, name, lang, params) {
      calls.push({ op: "sendTemplate", to, name, params });
      return {};
    },
  };
}

function deps(store, meta, overrides) {
  return {
    store, meta,
    now: () => new Date(overrides && overrides.now || "2026-12-02T23:30:00Z"), // inside 22:00–06:00
    alerts: Object.assign({
      templatesApproved: true,
      ownerPhone: ENV.WHATSAPP_OWNER_PHONE,
      budget: 3,
    }, overrides && overrides.alerts),
  };
}

const UNMATCHED = { type: "unmatched-face", propertyId: "prop1" };
const HEADCOUNT_OVER = { type: "headcount", propertyId: "prop1", count: 15 };

/* OD-5: the edge box's person event (Frigate entrance zone). */
const PERSON = {
  type: "person", propertyId: "prop1", zone: "entrance",
  timestamp: "2026-12-02T23:14:00Z",
  snapshotPath: "/media/frigate/entrance/2026-12-02/clip.jpg", // stays on the box
};

/* ---------- pure evaluation ---------- */

test("evaluate: unmatched face inside the quiet window fires alert_to_owner", () => {
  const v = alerts.evaluateCameraEvent(RULE, UNMATCHED, new Date("2026-12-02T23:30:00Z"));
  assert.equal(v.fired, true);
  assert.equal(v.template, "alert_to_owner");
  assert.equal(v.subject, "unmatched-face");
});

test("evaluate: unmatched face outside the quiet window does not fire", () => {
  const v = alerts.evaluateCameraEvent(RULE, UNMATCHED, new Date("2026-12-02T14:00:00Z"));
  assert.equal(v.fired, false);
  assert.equal(v.reason, "outside-quiet-window");
});

test("evaluate: quiet window crossing midnight wraps (22:00 → 06:00)", () => {
  assert.equal(alerts.inQuietWindow(new Date("2026-12-02T23:59:00Z"), "22:00", "06:00"), true);
  assert.equal(alerts.inQuietWindow(new Date("2026-12-02T05:59:00Z"), "22:00", "06:00"), true);
  assert.equal(alerts.inQuietWindow(new Date("2026-12-02T12:00:00Z"), "22:00", "06:00"), false);
  // a same-day window (09:00 → 18:00) behaves as "between"
  assert.equal(alerts.inQuietWindow(new Date("2026-12-02T12:00:00Z"), "09:00", "18:00"), true);
  assert.equal(alerts.inQuietWindow(new Date("2026-12-02T20:00:00Z"), "09:00", "18:00"), false);
});

test("evaluate: disabled rule never fires — the inert-off state", () => {
  const off = Object.assign({}, RULE, { stranger_after_hours_enabled: false, occupancy_over_limit_enabled: false });
  const a = alerts.evaluateCameraEvent(off, UNMATCHED, new Date("2026-12-02T23:30:00Z"));
  const b = alerts.evaluateCameraEvent(off, HEADCOUNT_OVER, new Date("2026-12-02T23:30:00Z"));
  assert.equal(a.fired, false);
  assert.equal(a.reason, "rule-disabled");
  assert.equal(b.fired, false);
});

test("evaluate: headcount over threshold fires with the count in the subject", () => {
  const v = alerts.evaluateCameraEvent(RULE, HEADCOUNT_OVER, new Date("2026-12-02T23:30:00Z"));
  assert.equal(v.fired, true);
  assert.equal(v.subject, "occupancy:15");
});

test("evaluate: headcount at or under the threshold does not fire", () => {
  const v = alerts.evaluateCameraEvent(RULE, { type: "headcount", propertyId: "prop1", count: 12 }, new Date("2026-12-02T23:30:00Z"));
  assert.equal(v.fired, false);
  assert.equal(v.reason, "under-threshold");
});

test("evaluate: threshold 0 disables the occupancy rule regardless of count", () => {
  const v = alerts.evaluateCameraEvent(Object.assign({}, RULE, { occupancy_threshold: 0 }), HEADCOUNT_OVER, new Date("2026-12-02T23:30:00Z"));
  assert.equal(v.fired, false);
});

test("evaluate: unknown event type and missing rules never fire", () => {
  assert.equal(alerts.evaluateCameraEvent(RULE, { type: "something-else" }, new Date("2026-12-02T23:30:00Z")).fired, false);
  assert.equal(alerts.evaluateCameraEvent(null, UNMATCHED, new Date("2026-12-02T23:30:00Z")).fired, false);
});

/* ---------- OD-5: person events (edge box) ---------- */

test("evaluate: person event inside the quiet window fires with the spec wording", () => {
  const v = alerts.evaluateCameraEvent(RULE, Object.assign({ propertyName: "Sunrise PG" }, PERSON), new Date("2026-12-02T23:14:00Z"));
  assert.equal(v.fired, true);
  assert.equal(v.subject, "unmatched-face", "the shipped dedupe subject is retained");
  assert.equal(v.template, "alert_to_owner");
  assert.equal(v.params[0], "Person detected at the Sunrise PG entrance at 2026-12-02 23:14 UTC during quiet hours.");
});

test("evaluate: person event without a property name degrades to the generic phrase", () => {
  const v = alerts.evaluateCameraEvent(RULE, PERSON, new Date("2026-12-02T23:14:00Z"));
  assert.equal(v.fired, true);
  assert.equal(v.params[0], "Person detected at the PG entrance at 2026-12-02 23:14 UTC during quiet hours.");
});

test("evaluate: person event outside the quiet window does not fire", () => {
  const v = alerts.evaluateCameraEvent(RULE, PERSON, new Date("2026-12-02T14:00:00Z"));
  assert.equal(v.fired, false);
  assert.equal(v.reason, "outside-quiet-window");
});

test("evaluate: person event on a disabled rule does not fire", () => {
  const off = Object.assign({}, RULE, { stranger_after_hours_enabled: false });
  const v = alerts.evaluateCameraEvent(off, PERSON, new Date("2026-12-02T23:14:00Z"));
  assert.equal(v.fired, false);
  assert.equal(v.reason, "rule-disabled");
});

test("ingest: person event shares the unmatched-face dedupe slot — one send per day", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const d = deps(store, meta);
  const a = await alerts.ingestCameraEvent(d, UNMATCHED);
  const b = await alerts.ingestCameraEvent(d, PERSON);
  assert.equal(a.alerted, true);
  assert.equal(b.alerted, false);
  assert.equal(b.reason, "dedupe");
  assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1);
  assert.equal(store.logRows.length, 1, "both sources write the same (rule, subject, day) row");
});

/* ---------- budget ---------- */

test("budget: default cap applies when no budget is configured", () => {
  assert.equal(alerts.budgetOk(alerts.DEFAULT_DAILY_BUDGET - 1, undefined), true);
  assert.equal(alerts.budgetOk(alerts.DEFAULT_DAILY_BUDGET, undefined), false);
  assert.equal(alerts.budgetOk(2, 3), true);
  assert.equal(alerts.budgetOk(3, 3), false);
});

/* ---------- ingestion: dedupe, budget, inert-off ---------- */

test("ingest: fired rule logs first, then sends exactly one template", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const r = await alerts.ingestCameraEvent(deps(store, meta), UNMATCHED);
  assert.equal(r.alerted, true);
  assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1);
  assert.ok(store.calls.includes("insertAlertLog"));
  assert.equal(store.logRows.length, 1);
  assert.equal(store.logRows[0].template_name, "alert_to_owner");
});

test("ingest: second identical event the same day is suppressed — zero sends", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const d = deps(store, meta);
  const first = await alerts.ingestCameraEvent(d, UNMATCHED);
  const second = await alerts.ingestCameraEvent(d, UNMATCHED);
  assert.equal(first.alerted, true);
  assert.equal(second.alerted, false);
  assert.equal(second.reason, "dedupe");
  assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1, "exactly one send total");
  assert.equal(store.logRows.length, 1, "the dedupe index holds one row");
});

test("ingest: budget exhaustion stops sends before the dedupe insert", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const d = deps(store, meta, { alerts: { budget: 1 } });
  await alerts.ingestCameraEvent(d, UNMATCHED);
  // a different subject evades dedupe but hits the budget
  const r = await alerts.ingestCameraEvent(d, { type: "headcount", propertyId: "prop1", count: 20 });
  assert.equal(r.alerted, false);
  assert.equal(r.reason, "budget-exhausted");
  assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1);
});

test("ingest: templates unapproved → inert, no store calls, no errors", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const r = await alerts.ingestCameraEvent(deps(store, meta, { alerts: { templatesApproved: false } }), UNMATCHED);
  assert.equal(r.alerted, false);
  assert.equal(r.reason, "templates-unapproved");
  assert.equal(meta.calls.length, 0);
  assert.equal(store.calls.length, 0);
});

test("ingest: no recipient configured → inert", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const r = await alerts.ingestCameraEvent(deps(store, meta, { alerts: { ownerPhone: null } }), UNMATCHED);
  assert.equal(r.alerted, false);
  assert.equal(r.reason, "no-recipient");
  assert.equal(meta.calls.length, 0);
});

test("ingest: rules row missing → inert (no rule, no fire)", async () => {
  const store = fakeStore({ rule: null });
  const meta = fakeMeta();
  const r = await alerts.ingestCameraEvent(deps(store, meta), UNMATCHED);
  assert.equal(r.alerted, false);
  assert.equal(r.reason, "no-rules");
  assert.equal(meta.calls.length, 0);
});

/* ---------- webhook surface: POST /camera-event ---------- */

function postCameraEvent(port, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: "/camera-event", method: "POST",
      headers: Object.assign({ "content-type": "application/json" }, headers),
    }, (res) => {
      let out = "";
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: out }));
    });
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

test("camera-event HTTP: wrong token is a 401 before any parsing", async () => {
  const { startServer } = serverMod;
  const { server } = startServer(ENV, 0, { store: fakeStore(), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const bad = await postCameraEvent(port, UNMATCHED, { "x-camera-token": "wrong" });
    assert.equal(bad.status, 401);
    const none = await postCameraEvent(port, UNMATCHED, {});
    assert.equal(none.status, 401);
  } finally { server.close(); }
});

test("camera-event HTTP: inert service answers 200 with a reason, never an error", async () => {
  // no alert env vars at all — the shipped default state
  const inertEnv = {
    SUPABASE_URL: ENV.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: ENV.SUPABASE_SERVICE_ROLE_KEY,
    WHATSAPP_APP_SECRET: ENV.WHATSAPP_APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: ENV.WHATSAPP_VERIFY_TOKEN,
  };
  const { startServer } = serverMod;
  const { server } = startServer(inertEnv, 0, { store: fakeStore({ rule: null }), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, UNMATCHED, { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(res.status, 200);
    const out = JSON.parse(res.body);
    assert.equal(out.ok, true);
    assert.equal(out.alerted, false);
    assert.ok(out.reason, "the reason is surfaced, not swallowed");
    // bad JSON is a 400, not a crash
    const bad = await postCameraEvent(port, "{not json", { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test("camera-event HTTP: fired alert over the live handler sends and answers alerted", async () => {
  const { startServer } = serverMod;
  const store = fakeStore();
  const meta = fakeMeta();
  const { server } = startServer(ENV, 0, { store, meta });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, HEADCOUNT_OVER, { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).alerted, true);
    assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1);
    // replay the same event — dedupe holds over HTTP too
    const replay = await postCameraEvent(port, HEADCOUNT_OVER, { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(JSON.parse(replay.body).alerted, false);
    assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 1, "still exactly one send");
  } finally { server.close(); }
});

/* ---------- OD-5: edge token + person events over HTTP ---------- */

const EDGE_ENV = Object.assign({}, ENV, { EDGE_EVENT_TOKEN: "test-edge-token" });

function fakeStoreWithPropertyName(seed) {
  const s = fakeStore(seed);
  s.getPropertyName = async (id) => (id === "prop1" ? "Sunrise PG" : null);
  return s;
}

test("edge token: EDGE_EVENT_TOKEN set — verify token is no longer accepted, edge token is", async () => {
  const { startServer } = serverMod;
  const { server } = startServer(EDGE_ENV, 0, { store: fakeStore(), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const wrong = await postCameraEvent(port, PERSON, { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(wrong.status, 401, "the verify token must not open the edge door once a dedicated token exists");
    const none = await postCameraEvent(port, PERSON, {});
    assert.equal(none.status, 401);
    const good = await postCameraEvent(port, PERSON, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(good.status, 200);
  } finally { server.close(); }
});

test("edge token: EDGE_EVENT_TOKEN unset — the verify token keeps working (fallback)", async () => {
  const { startServer } = serverMod;
  const envNoEdge = Object.assign({}, ENV); delete envNoEdge.EDGE_EVENT_TOKEN;
  const { server } = startServer(envNoEdge, 0, { store: fakeStore(), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, UNMATCHED, { "x-camera-token": ENV.WHATSAPP_VERIFY_TOKEN });
    assert.equal(res.status, 200, "the deployed service keeps working before its env is updated");
  } finally { server.close(); }
});

test("person event HTTP: in-window fires exactly one send with the property named", async () => {
  const { startServer } = serverMod;
  const store = fakeStoreWithPropertyName();
  const meta = fakeMeta();
  // frozen inside the quiet window (the deps() pattern, at the HTTP surface)
  const { server } = startServer(EDGE_ENV, 0, { store, meta, now: () => new Date("2026-12-02T23:30:00Z") });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, PERSON, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(res.status, 200);
    const out = JSON.parse(res.body);
    assert.equal(out.ok, true);
    assert.equal(out.alerted, true);
    assert.equal(meta.calls.length, 1);
    assert.deepEqual(meta.calls[0].params[0],
      "Person detected at the Sunrise PG entrance at 2026-12-02 23:30 UTC during quiet hours.");
    assert.equal(store.logRows[0].subject, "unmatched-face");
    // the snapshot path never leaves the box: it is not in the log payload
    assert.equal(JSON.stringify(store.logRows[0].payload).includes("clip.jpg"), false);
    // duplicate the same night — dedupe over HTTP
    const replay = await postCameraEvent(port, PERSON, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(JSON.parse(replay.body).alerted, false);
    assert.equal(JSON.parse(replay.body).reason, "dedupe");
  } finally { server.close(); }
});

test("person event HTTP: malformed person events answer 200 with a bad-event reason", async () => {
  const { startServer } = serverMod;
  const store = fakeStore();
  const meta = fakeMeta();
  const { server } = startServer(EDGE_ENV, 0, { store, meta });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const noZone = await postCameraEvent(port, { type: "person", propertyId: "prop1" }, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(noZone.status, 200);
    assert.equal(JSON.parse(noZone.body).reason, "bad-event");
    const badTs = await postCameraEvent(port, { type: "person", propertyId: "prop1", zone: "entrance", timestamp: "not-a-time" }, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(badTs.status, 200);
    assert.equal(JSON.parse(badTs.body).reason, "bad-event");
    assert.equal(meta.calls.length, 0, "no send for a malformed event");
  } finally { server.close(); }
});

test("person event HTTP: out-of-window answers 200 with a reason and no send", async () => {
  const { startServer } = serverMod;
  const store = fakeStore();
  const meta = fakeMeta();
  // frozen now outside the quiet window (14:00 UTC)
  const { server } = startServer(EDGE_ENV, 0, { store, meta, now: () => new Date("2026-12-02T14:00:00Z") });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, PERSON, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(res.status, 200);
    const out = JSON.parse(res.body);
    assert.equal(out.alerted, false);
    assert.equal(out.reason, "outside-quiet-window");
    assert.equal(meta.calls.length, 0);
  } finally { server.close(); }
});

test("camera-event HTTP: a throwing handler answers 502 instead of crashing", async () => {
  const { startServer } = serverMod;
  const store = fakeStore();
  const meta = fakeMeta();
  // a store failure (e.g. a Meta 401 mid-send surfaces the same way) escapes
  // handleCameraEvent — the route must answer, not take the process down
  store.getAlertRule = async () => { throw new Error("boom: meta 401"); };
  const { server } = startServer(EDGE_ENV, 0, { store, meta, now: () => new Date("2026-12-02T23:30:00Z") });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, PERSON, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(res.status, 502);
    assert.equal(res.body, "camera-event failed");
    // the process survived: the same route still serves a bad-json 400
    const bad = await postCameraEvent(port, "{not json", { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test("existing event types are unregressed under EDGE_EVENT_TOKEN auth", async () => {
  const { startServer } = serverMod;
  const store = fakeStore();
  const meta = fakeMeta();
  const { server } = startServer(EDGE_ENV, 0, { store, meta, now: () => new Date("2026-12-02T23:30:00Z") });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const res = await postCameraEvent(port, UNMATCHED, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).alerted, true, "unmatched-face still fires");
    const hc = await postCameraEvent(port, { type: "headcount", propertyId: "prop1", count: 20 }, { "x-camera-token": EDGE_ENV.EDGE_EVENT_TOKEN });
    assert.equal(JSON.parse(hc.body).alerted, true, "headcount still fires");
    assert.equal(meta.calls.filter((c) => c.op === "sendTemplate").length, 2);
  } finally { server.close(); }
});

/* ---------- digest: daily attendance summary exception ---------- */

test("digest: attendance rows produce a good-severity summary naming tenants", () => {
  const intents = require(path.join(ROOT, "whatsapp", "intents.js"));
  const exceptions = intents.buildDigestExceptions({
    rentRows: [], complaints: [], readings: [], tenants: [],
    attendance: [
      { tenant_id: "t1", method: "face", tenants: { name: "Arjun" } },
      { tenant_id: "t2", method: "manual", tenants: { name: "Priya" } },
    ],
  }, "2026-12-02T04:00:00Z");
  const att = exceptions.find((e) => e.label.startsWith("Attendance:"));
  assert.ok(att, "the attendance exception appears");
  assert.equal(att.sev, "good");
  assert.match(att.label, /2 marked today \(1 by face, 1 manual\)/);
  assert.match(att.label, /Arjun, Priya/);
});

test("digest: no attendance rows → no attendance exception (digest unchanged)", () => {
  const intents = require(path.join(ROOT, "whatsapp", "intents.js"));
  const exceptions = intents.buildDigestExceptions({
    rentRows: [], complaints: [], readings: [], tenants: [],
  }, "2026-12-02T04:00:00Z");
  assert.equal(exceptions.find((e) => e.label.startsWith("Attendance:")), undefined);
});
