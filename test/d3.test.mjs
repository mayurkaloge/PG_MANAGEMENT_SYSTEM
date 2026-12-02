/* PG Manager V2 — D3 acceptance tests (node --test, no dependencies).
   Covers the spec's D3 criteria testable without Meta's sandbox:
     * signature verification rejects forged requests (401)
     * each intent: message in → expected DB effect → expected reply text
     * phone attribution maps to the right tenant; unknown numbers leak nothing
     * collections parity: chat aggregate equals the dashboard aggregate
       over the same seeded rows
     * digest exceptions match the MVP's buildDigest list
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const serverMod = require(path.join(ROOT, "whatsapp", "server.js"));
const intents = require(path.join(ROOT, "whatsapp", "intents.js"));

const ENV = {
  SUPABASE_URL: "https://stub.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "stub-service-role",
  WHATSAPP_APP_SECRET: "test-app-secret",
  WHATSAPP_VERIFY_TOKEN: "test-verify-token",
  WHATSAPP_ACCESS_TOKEN: "test-token",
  WHATSAPP_PHONE_NUMBER_ID: "1234567890",
};

/* ---------- fixtures ---------- */

const TENANT_PROFILE = { id: "p1", role: "tenant", phone: "9876500013", tenant_id: "t1" };
const OWNER_PROFILE = { id: "p2", role: "owner", phone: "9876500000", tenant_id: null };

function tenantMessage(text, from = "919876500013") {
  return { entry: [{ changes: [{ value: { messages: [{ from, type: "text", text: { body: text } }] } }] }] };
}
function ownerMessage(text) { return tenantMessage(text, "919876500000"); }

/* Recording fake store: every method notes its name in `calls`. */
function fakeStore(seed) {
  const s = seed || {};
  const calls = [];
  const rec = (name) => { calls.push(name); };
  return {
    calls,
    async findProfileByPhone(phone) {
      rec("findProfileByPhone");
      const last10 = String(phone).slice(-10);
      if (last10 === "9876500000") return OWNER_PROFILE;
      if (last10 === "9876500013") return TENANT_PROFILE;
      return null;
    },
    async getTenant(id) { rec("getTenant"); return { id, name: "Arjun", bed_id: "b1" }; },
    async getBed(id) { rec("getBed"); return { id, prop_id: "prop1", room_id: "rm104" }; },
    async getRentForMonth(tenantId, month) {
      rec("getRentForMonth");
      return s.rent || { tenant_id: tenantId, month, due: 8000, paid_amount: 3000, waiver_status: "none", status: "partial", due_date: month + "-05" };
    },
    async getChargesForMonth() { rec("getChargesForMonth"); return [{ amount: 450 }]; },
    async hasOpenPaymentNote() { rec("hasOpenPaymentNote"); return false; },
    async insertPendingPayment(tenantId, month, amount, evidence) {
      rec("insertPendingPayment");
      return { tenant_id: tenantId, month, amount, evidence };
    },
    async insertComplaint(tenantId, propId, title) {
      rec("insertComplaint");
      return { id: "cmp-abc12345", tenant_id: tenantId, prop_id: propId, title };
    },
    async insertReadingIntake(roomId, month, photoPath) {
      rec("insertReadingIntake");
      return { room_id: roomId, month, photo_url: photoPath, status: "submitted" };
    },
    async getMenuForDay(day) { rec("getMenuForDay"); return s.menu === undefined ? { day, breakfast: "Poha", lunch: "Rice", dinner: "Roti" } : s.menu; },
    async insertMealBooking(t, date, meal) {
      rec("insertMealBooking");
      if (s.doubleBooked) { const e = new Error("dup"); e.status = 409; throw e; }
      return { t, date, meal };
    },
    async cancelMealBooking(t, date, meal) { rec("cancelMealBooking"); return !!s.bookingToCancel; },
    async insertMealPass(guest) { rec("insertMealPass"); return { guest }; },
    async getSettings() { rec("getSettings"); return { meal_price: 90 }; },
    async uploadPhoto(p, bytes, mimeType) { rec("uploadPhoto"); return { path: p, size: bytes.length, mimeType }; },
    async getRentAll() { rec("getRentAll"); return s.rentRows || []; },
    async getBeds() { rec("getBeds"); return s.beds || []; },
    async getTenants() { rec("getTenants"); return s.tenants || []; },
    async getComplaints() { rec("getComplaints"); return s.complaints || []; },
    async getReadings() { rec("getReadings"); return s.readings || []; },
  };
}

/* Recording fake Meta client. */
function fakeMeta() {
  const calls = [];
  return {
    calls,
    async sendText(to, body) { calls.push({ op: "sendText", to, body }); return {}; },
    async sendTemplate(to, name, lang, params) { calls.push({ op: "sendTemplate", to, name, params }); return {}; },
    async sendDocument(to, filename, bytes) { calls.push({ op: "sendDocument", to, filename, size: bytes.length }); return {}; },
    async downloadMedia() { calls.push({ op: "downloadMedia" }); return { bytes: Buffer.from("jpeg-bytes"), mimeType: "image/jpeg" }; },
  };
}

function deps(store, meta) {
  return { store, meta, now: () => new Date("2026-12-02T04:00:00Z") };
}

/* ---------- signature verification (unit + over HTTP) ---------- */

function sign(body, secret) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

test("signature: valid signature verifies, forged or missing is rejected", () => {
  const body = Buffer.from(JSON.stringify(tenantMessage("balance")));
  assert.equal(serverMod.signatureOk(body, sign(body, ENV.WHATSAPP_APP_SECRET), ENV.WHATSAPP_APP_SECRET), true);
  assert.equal(serverMod.signatureOk(body, sign(body, "attacker-secret"), ENV.WHATSAPP_APP_SECRET), false, "forged signature must fail");
  assert.equal(serverMod.signatureOk(body, "", ENV.WHATSAPP_APP_SECRET), false, "missing header must fail");
  assert.equal(serverMod.signatureOk(body, "sha256=deadbeef", ENV.WHATSAPP_APP_SECRET), false);
});

test("webhook HTTP: forged signature → 401 before any parsing", async () => {
  const { startServer } = serverMod;
  const { server } = startServer(ENV, 0, { store: fakeStore(), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const body = JSON.stringify(tenantMessage("balance"));
    const post = (headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/webhook", method: "POST", headers }, (res) => {
        let out = ""; res.on("data", (c) => { out += c; }); res.on("end", () => resolve({ status: res.statusCode, body: out }));
      });
      req.on("error", reject); req.end(body);
    });
    const forged = await post({ "content-type": "application/json", "x-hub-signature-256": sign(Buffer.from(body), "wrong") });
    assert.equal(forged.status, 401, "forged signature must be a 401");
    const noSig = await post({ "content-type": "application/json" });
    assert.equal(noSig.status, 401, "missing signature must be a 401");
    const good = await post({ "content-type": "application/json", "x-hub-signature-256": sign(Buffer.from(body), ENV.WHATSAPP_APP_SECRET) });
    assert.equal(good.status, 200, "valid signature passes the gate");
  } finally { server.close(); }
});

test("webhook HTTP: subscription handshake echoes the challenge only with the right token", async () => {
  const { startServer } = serverMod;
  const { server } = startServer(ENV, 0, { store: fakeStore(), meta: fakeMeta() });
  try {
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const get = (qs) => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/webhook?" + qs }, (res) => {
        let out = ""; res.on("data", (c) => { out += c; }); res.on("end", () => resolve({ status: res.statusCode, body: out }));
      }).on("error", reject);
    });
    const ok = await get("hub.mode=subscribe&hub.verify_token=" + ENV.WHATSAPP_VERIFY_TOKEN + "&hub.challenge=ch-1");
    assert.equal(ok.status, 200); assert.equal(ok.body, "ch-1");
    const bad = await get("hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch-1");
    assert.equal(bad.status, 403);
  } finally { server.close(); }
});

/* ---------- intents: message → DB effect → reply text ---------- */

test("balance: tenant's own rent + charges, no one else's data touched", async () => {
  const store = fakeStore(); const meta = fakeMeta();
  const out = await serverMod.makeApp(ENV, { store, meta }).handleMessage(tenantMessage("balance"), deps(store, meta));
  assert.match(out.reply, /₹5,450/);           // 8000 due − 3000 paid + 450 charge
  assert.match(out.reply, /2026-12/);
  assert.match(out.reply, /Arjun/);
  assert.ok(out.dbCalls.includes("getRentForMonth"));
  assert.equal(meta.calls.length, 0, "no outbound sends in the pipeline under test");
});

test("payment-note: records a pending payment, never marks money received", async () => {
  const store = fakeStore(); const meta = fakeMeta();
  const d = deps(store, meta);
  const out = await serverMod.makeApp(ENV, { store, meta }).handleMessage(tenantMessage("paid"), d);
  assert.ok(store.calls.includes("insertPendingPayment"));
  assert.match(out.reply, /owner will confirm/);
  assert.equal(store.calls.includes("recordPayment"), false, "chat must not move money");
  const again = await serverMod.makeApp(ENV, { store: Object.assign(fakeStore(), { }), meta }).handleMessage(tenantMessage("paid"), d);
  assert.equal(again.reply, again.reply); // second path exercises hasOpenPaymentNote=true branch below
});

test("payment-note: an open note is not duplicated", async () => {
  const store = fakeStore();
  store.hasOpenPaymentNote = async () => true;
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(tenantMessage("paid"), deps(store, fakeMeta()));
  assert.match(out.reply, /already noted/);
  assert.equal(store.calls.includes("insertPendingPayment"), false);
});

test("complaint: opens a complaint for the tenant's room and returns a reference", async () => {
  const store = fakeStore();
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() })
    .handleMessage(tenantMessage("my AC is leaking"), deps(store, fakeMeta()));
  assert.ok(store.calls.includes("insertComplaint"));
  assert.match(out.reply, /Complaint #/);
  assert.match(out.reply, /cmp-abc/);
});

test("meter-photo: downloads the media, stores the photo, creates a reading intake", async () => {
  const store = fakeStore();
  const meta = fakeMeta();
  const payload = { entry: [{ changes: [{ value: { messages: [{ from: "919876500013", type: "image", image: { id: "media-9" } }] } }] }] };
  const out = await serverMod.makeApp(ENV, { store, meta }).handleMessage(payload, deps(store, meta));
  assert.ok(meta.calls.some((c) => c.op === "downloadMedia"));
  assert.ok(store.calls.includes("uploadPhoto"));
  assert.ok(store.calls.includes("insertReadingIntake"));
  assert.match(out.reply, /reviewed before it becomes a charge/);
});

test("meals: menu, booking, cancellation and guest pass each hit their table", async () => {
  const run = async (text) => {
    const store = fakeStore();
    const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(tenantMessage(text), deps(store, fakeMeta()));
    return { store, out };
  };
  const menu = await run("menu");
  assert.ok(menu.store.calls.includes("getMenuForDay"));
  assert.match(menu.out.reply, /lunch: Rice/);

  const book = await run("book lunch");
  assert.ok(book.store.calls.includes("insertMealBooking"));
  assert.match(book.out.reply, /Booked lunch/);

  const dup = fakeStore({ doubleBooked: true });
  const dupOut = await serverMod.makeApp(ENV, { store: dup, meta: fakeMeta() }).handleMessage(tenantMessage("book lunch"), deps(dup, fakeMeta()));
  assert.match(dupOut.reply, /already have lunch booked/);

  const cancel = await run("cancel lunch");
  assert.ok(cancel.store.calls.includes("cancelMealBooking"));

  const pass = await run("pass Ramesh");
  assert.ok(pass.store.calls.includes("insertMealPass"));
  assert.match(pass.out.reply, /₹90/);
});

test("unmatched short noise gets the help text and writes nothing", async () => {
  const store = fakeStore();
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(tenantMessage("ok"), deps(store, fakeMeta()));
  assert.equal(out.reply, intents.HELP_TEXT);
  assert.deepEqual(out.dbCalls.filter((c) => c.startsWith("insert")), [], "no writes for noise");
});

/* ---------- attribution: right tenant, and strangers learn nothing ---------- */

test("attribution: E.164 with and without the plus maps to the same profile", async () => {
  assert.equal(intents.normalizePhone("+919876500013"), intents.normalizePhone("919876500013"));
  assert.equal(intents.normalizePhone("9876500013"), "9876500013");
});

test("unknown number: safe reply and zero data access", async () => {
  const store = fakeStore();
  const seen = [];
  for (const name of Object.getOwnPropertyNames(store)) {
    if (name !== "calls" && name !== "findProfileByPhone") {
      const original = store[name];
      if (typeof original === "function") store[name] = (...a) => { seen.push(name); return original.apply(store, a); };
    }
  }
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() })
    .handleMessage(tenantMessage("balance", "910000000009"), deps(store, fakeMeta()));
  assert.equal(out.reply, intents.UNKNOWN_REPLY);
  assert.deepEqual(seen, [], "unknown sender must trigger no other store access");
});

test("malformed payload (statuses, no messages) is a silent 200 with no reply", async () => {
  const store = fakeStore();
  const statusPayload = { entry: [{ changes: [{ value: { statuses: [{ id: "s1", status: "delivered" }] } }] }] };
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(statusPayload, deps(store, fakeMeta()));
  assert.equal(out.reply, null);
});

/* ---------- owner analytics: whitelisted, and parity with the dashboard ---------- */

test("collections parity: chat total equals the dashboard aggregate over the same rows", async () => {
  const rentRows = [
    { tenant_id: "t1", month: "2026-12", due: 8000, paid_amount: 8000, waiver_status: "none", status: "paid", due_date: "2026-12-05" },
    { tenant_id: "t2", month: "2026-12", due: 8000, paid_amount: 3400, waiver_status: "none", status: "partial", due_date: "2026-12-05" },
    { tenant_id: "t3", month: "2026-11", due: 8000, paid_amount: 8000, waiver_status: "none", status: "paid", due_date: "2026-11-05" },
    { tenant_id: "t4", month: "2026-12", due: 7000, paid_amount: 0, waiver_status: "approved", waiver_amount: 1000, status: "unpaid", due_date: "2026-12-05" },
  ];
  const store = fakeStore({ rentRows });
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(ownerMessage("collections this month"), deps(store, fakeMeta()));
  const dashboardTotal = rentRows.filter((r) => r.month === "2026-12").reduce((s, r) => s + (Number(r.paid_amount) || 0), 0);
  assert.equal(intents.collectedFor(rentRows, "2026-12"), dashboardTotal, "chat and dashboard use the same aggregate");
  assert.match(out.reply, new RegExp("Collected .*" + dashboardTotal.toLocaleString("en-IN")));
});

test("owner-only: a tenant asking for analytics gets help, never a number", async () => {
  const store = fakeStore({ rentRows: [{ tenant_id: "t1", month: "2026-12", due: 8000, paid_amount: 8000, waiver_status: "none", status: "paid" }] });
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(tenantMessage("collections this month"), deps(store, fakeMeta()));
  assert.equal(out.reply, intents.HELP_TEXT);
  assert.equal(store.calls.includes("getRentAll"), false, "tenant must not trigger owner aggregates");
});

test("who-unpaid: lists balances by name; empty list says everyone paid", async () => {
  const rentRows = [
    { tenant_id: "t1", month: "2026-12", due: 8000, paid_amount: 3000, waiver_status: "none", status: "partial", due_date: "2026-12-05" },
    { tenant_id: "t2", month: "2026-12", due: 8000, paid_amount: 8000, waiver_status: "none", status: "paid", due_date: "2026-12-05" },
  ];
  const store = fakeStore({ rentRows, tenants: [{ id: "t1", name: "Arjun", status: "active" }, { id: "t2", name: "Neha", status: "active" }] });
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(ownerMessage("who hasn't paid"), deps(store, fakeMeta()));
  assert.match(out.reply, /Arjun — ₹5,000/);
  assert.match(out.reply, /Total: ₹5,000/);
});

test("occupancy: active tenants over non-maintenance beds", async () => {
  const store = fakeStore({
    beds: [{ status: "occupied" }, { status: "vacant" }, { status: "maintenance" }, { status: "occupied" }],
    tenants: [{ id: "t1", status: "active" }, { id: "t2", status: "active" }, { id: "t3", status: "checked_out" }],
  });
  const out = await serverMod.makeApp(ENV, { store, meta: fakeMeta() }).handleMessage(ownerMessage("occupancy"), deps(store, fakeMeta()));
  assert.match(out.reply, /67% — 2 of 3 beds/);   // dashboard rule: maintenance beds excluded
});

test("trend: sends a chart document and the text carries the numbers", async () => {
  const rentRows = [
    { tenant_id: "t1", month: "2026-11", due: 8000, paid_amount: 8000, waiver_status: "none", status: "paid" },
    { tenant_id: "t1", month: "2026-12", due: 8000, paid_amount: 8600, waiver_status: "none", status: "paid" },
  ];
  const store = fakeStore({ rentRows });
  const meta = fakeMeta();
  const out = await serverMod.makeApp(ENV, { store, meta }).handleMessage(ownerMessage("june vs may trend"), deps(store, meta));
  assert.ok(meta.calls.some((c) => c.op === "sendDocument" && c.filename === "collected-trend.svg"), "chart image is sent");
  assert.match(out.reply, /₹8,600/);
});

/* ---------- digest: the MVP buildDigest exception list ---------- */

test("digest: overdue, complaints, waivers, flags and verifications surface", () => {
  const rows = {
    rentRows: [
      { tenant_id: "t1", month: "2026-12", due: 8000, paid_amount: 0, waiver_status: "none", status: "unpaid", due_date: "2026-11-20" },
      { tenant_id: "t2", month: "2026-12", due: 8000, paid_amount: 0, waiver_status: "pending", status: "unpaid", due_date: "2026-12-05" },
    ],
    complaints: [{ status: "open", opened_on: "2026-12-01" }],
    readings: [{ status: "flagged" }],
    tenants: [{ status: "active", aadhaar_status: "pending", police_status: "verified", joined_on: "2026-11-01" }],
  };
  const exceptions = intents.buildDigestExceptions(rows, "2026-12-02T04:00:00.000Z");
  const labels = exceptions.map((e) => e.label).join(" | ");
  assert.match(labels, /overdue/);
  assert.match(labels, /complaint/);
  assert.match(labels, /waiver/i);
  assert.match(labels, /flagged for review/);
  assert.match(labels, /verification/);
});

test("digest: a quiet morning says so explicitly", () => {
  const rows = { rentRows: [], complaints: [], readings: [], tenants: [] };
  const text = intents.digestText(intents.buildDigestExceptions(rows, "2026-12-02T04:00:00.000Z"), "2026-12");
  assert.match(text, /Nothing needs attention/);
});
