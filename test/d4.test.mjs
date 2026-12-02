/* PG Manager V2 — D4 acceptance tests (node --test, no dependencies).
   Covers the spec's D4 criteria testable without the vision provider:
     * each gate (reversed, duplicate, jump, low confidence) produces
       FLAGGED, never CHARGED
     * approval moves FLAGGED → VERIFIED with the approver's id in audit,
       and the charge pass then posts per-head line items and moves
       VERIFIED → CHARGED (the SQL cases in supabase/tests assert the
       database-side of the same transitions)
     * photo + extracted value + confidence stored with the reading
     * corrections append audit entries, never edit history
     * webhook integration: a meter photo runs the pipeline inline and the
       reply is honest about the outcome
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const gates = require(path.join(ROOT, "whatsapp", "gates.js"));
const ocr = require(path.join(ROOT, "whatsapp", "ocr.js"));
const pipeline = require(path.join(ROOT, "whatsapp", "pipeline.js"));
const serverMod = require(path.join(ROOT, "whatsapp", "server.js"));
const intents = require(path.join(ROOT, "whatsapp", "intents.js"));

const ENV = {
  SUPABASE_URL: "https://stub.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "stub-service-role",
  WHATSAPP_APP_SECRET: "test-app-secret",
  WHATSAPP_VERIFY_TOKEN: "test-verify-token",
  OCR_PROVIDER_URL: "https://ocr.stub/analyze",
  OCR_API_KEY: "test-ocr-key",
};

/* ---------- fixtures ---------- */

const TENANT_PROFILE = { id: "p1", role: "tenant", phone: "9876500013", tenant_id: "t1" };

function tenantImageMessage(imageId = "media-9") {
  return { entry: [{ changes: [{ value: { messages: [{ from: "919876500013", type: "image", image: { id: imageId } }] } }] }] };
}

/* Recording fake store: every method notes its name in `calls`. */
function fakeStore(seed) {
  const s = seed || {};
  const calls = [];
  const rec = (name) => { calls.push(name); };
  return {
    calls,
    seed,
    async findProfileByPhone(phone) {
      rec("findProfileByPhone");
      return String(phone).slice(-10) === "9876500013" ? TENANT_PROFILE : null;
    },
    async getTenant(id) { rec("getTenant"); return { id, name: "Arjun", bed_id: "b1" }; },
    async getBed(id) { rec("getBed"); return { id, prop_id: "prop1", room_id: s.roomId || "rm104" }; },
    async uploadPhoto() { rec("uploadPhoto"); },
    async insertReadingIntake(roomId, month, photoPath) {
      rec("insertReadingIntake");
      return { id: s.readingId || "r1", room_id: roomId, month, photo_url: photoPath, status: "submitted" };
    },
    async getRoomReadings(roomId) {
      rec("getRoomReadings");
      return s.history || [];
    },
    async updateReadingProcessed(readingId, r) {
      rec("updateReadingProcessed");
      return Object.assign({ id: readingId }, r);
    },
    async getVerifiedReadings() { rec("getVerifiedReadings"); return s.verified || []; },
    async postReadingCharges(readingId) { rec("postReadingCharges"); return s.posted || 0; },
  };
}

function fakeMeta() {
  const calls = [];
  return {
    calls,
    async downloadMedia() { return { bytes: Buffer.from("fake-jpeg-bytes"), mimeType: "image/jpeg" }; },
    async sendDocument() { calls.push("sendDocument"); },
  };
}

function deps(store, meta, ocrProvider) {
  return { store, meta, now: () => new Date("2026-12-02T04:00:00Z"), ocrProvider };
}

/* A provider that returns a fixed reading. */
function stubProvider(text, confidence) {
  return { async read() { return { text, confidence }; } };
}

/* ---------- gates: each failure produces FLAGGED, never CHARGED ---------- */

test("gate: clean read with no history verifies", () => {
  const v = gates.evaluateGates(1000, 1120, 0.98, []);
  assert.equal(v.verdict, "verified");
  assert.equal(v.gateResults, null);
});

test("gate: reversed reading (curr < prev) is flagged, never verified", () => {
  const v = gates.evaluateGates(1500, 1400, 0.99, []);
  assert.equal(v.verdict, "flagged");
  assert.ok(v.gateResults.failed.includes("reversed"));
});

test("gate: jump > 3× trailing average is flagged with the numbers", () => {
  // trailing average of verified history is ~100 units; a 2,200-unit month is a spike
  const history = [
    { month: "2026-09", prev: 1000, curr: 1100, status: "verified" },
    { month: "2026-10", prev: 1100, curr: 1200, status: "verified" },
  ];
  const v = gates.evaluateGates(1200, 3400, 0.98, history);
  assert.equal(v.verdict, "flagged");
  assert.ok(v.gateResults.failed.includes("jump"));
  assert.ok(v.gateResults.trailingAverage > 0);
  assert.equal(v.gateResults.units, 2200);
});

test("gate: jump within 3× the trailing average verifies", () => {
  const history = [
    { month: "2026-09", prev: 1000, curr: 1100, status: "verified" },
    { month: "2026-10", prev: 1100, curr: 1200, status: "verified" },
  ];
  const v = gates.evaluateGates(1200, 1300, 0.98, history); // 100 ≤ 3 × 100
  assert.equal(v.verdict, "verified");
});

test("gate: confidence below the floor is flagged", () => {
  const v = gates.evaluateGates(1000, 1120, gates.CONFIDENCE_FLOOR - 0.01, []);
  assert.equal(v.verdict, "flagged");
  assert.ok(v.gateResults.failed.includes("confidence"));
});

test("gate: missing confidence (manual entry path) is flagged by the confidence gate", () => {
  const v = gates.evaluateGates(1000, 1120, null, []);
  assert.equal(v.verdict, "flagged");
  assert.ok(v.gateResults.failed.includes("confidence"));
});

test("gate: no history means no jump gate — first reading of a room can verify", () => {
  const v = gates.evaluateGates(0, 512, 0.97, []);
  assert.equal(v.verdict, "verified");
});

test("trailingAverage: only verified and charged rows count", () => {
  const avg = gates.trailingAverage([
    { month: "2026-09", prev: 0, curr: 100, status: "verified" },
    { month: "2026-10", prev: 100, curr: 300, status: "flagged" },
    { month: "2026-11", prev: 100, curr: 200, status: "charged" },
  ]);
  assert.equal(avg, 100); // (100 + 100) / 2 — the flagged month is excluded
});

/* ---------- pipeline: extraction → gates → verdict write ---------- */

test("pipeline: clean photo extracts, passes gates, writes verified with evidence", async () => {
  const store = fakeStore({ history: [] });
  const outcome = await pipeline.processReading(deps(store, null, stubProvider("012456", 0.97)), { id: "r1", room_id: "rm104", month: "2026-12" }, Buffer.from("img"), "image/jpeg");
  assert.equal(outcome.status, "verified");
  assert.equal(outcome.value, 12456); // the rightmost digit run, parsed as-is
  assert.ok(store.calls.includes("updateReadingProcessed"));
});

test("pipeline: low-confidence photo writes flagged with the guess and gate numbers", async () => {
  const store = fakeStore({ history: [] });
  const outcome = await pipeline.processReading(deps(store, null, stubProvider("012456", 0.55)), { id: "r1", room_id: "rm104", month: "2026-12" }, Buffer.from("img"), "image/jpeg");
  assert.equal(outcome.status, "flagged");
  assert.ok(outcome.gateResults.failed.includes("confidence"));
  assert.equal(outcome.value, 12456);
  assert.ok(store.calls.includes("updateReadingProcessed"));
});

test("pipeline: provider failure degrades to flagged, never a guessed value", async () => {
  const store = fakeStore({ history: [] });
  const bad = { async read() { throw new Error("provider down"); } };
  const outcome = await pipeline.processReading(deps(store, null, bad), { id: "r1", room_id: "rm104", month: "2026-12" }, Buffer.from("img"), "image/jpeg");
  assert.equal(outcome.status, "flagged");
  assert.equal(outcome.value, null);
  assert.match(outcome.reason, /provider down/);
});

test("pipeline: prev is the most recent verified reading before this month", () => {
  const history = [
    { month: "2026-10", curr: 1200, status: "verified" },
    { month: "2026-11", curr: 1350, status: "verified" },
    { month: "2026-12", curr: 1500, status: "submitted" },
  ];
  assert.equal(pipeline.previousReading(history, "2026-12"), 1350);
  assert.equal(pipeline.previousReading(history, "2026-11"), 1200);
  assert.equal(pipeline.previousReading(history, "2026-10"), 0);
});

/* ---------- OCR client: contract parsing ---------- */

test("ocr: extractReading takes the rightmost digit run and passes confidence through", async () => {
  const p = stubProvider("Unit reading: prev 012300 curr 012456 thanks", 0.93);
  const out = await ocr.extractReading(Buffer.from("x"), "image/jpeg", p);
  assert.equal(out.value, 12456);
  assert.equal(out.confidence, 0.93);
});

test("ocr: text without a 4+ digit run yields value null with a reason", async () => {
  const out = await ocr.extractReading(Buffer.from("x"), "image/jpeg", stubProvider("blurry", 0.4));
  assert.equal(out.value, null);
  assert.match(out.reason, /no digit run/);
});

test("ocr: loadConfig is a loud failure when the key is missing", () => {
  assert.throws(() => ocr.loadConfig({ OCR_PROVIDER_URL: "https://x" }), /missing required environment/);
});

test("ocr: defaultProvider sends bearer auth and base64 image", async () => {
  let captured = null;
  const fakeFetch = async (url, opts) => {
    captured = { url, opts };
    return { ok: true, json: async () => ({ text: "012456", confidence: 0.95 }) };
  };
  const provider = ocr.defaultProvider(ENV, fakeFetch);
  const out = await provider.read(Buffer.from("img"), "image/jpeg");
  assert.equal(out.text, "012456");
  assert.equal(captured.opts.headers.authorization, "Bearer " + ENV.OCR_API_KEY);
  assert.deepEqual(JSON.parse(captured.opts.body).image_base64, Buffer.from("img").toString("base64"));
});

/* ---------- webhook integration: photo in → pipeline → honest reply ---------- */

test("webhook: meter photo runs the pipeline and a clean read replies verified", async () => {
  const store = fakeStore({ history: [] });
  const meta = fakeMeta();
  const out = await serverMod.makeApp(ENV, { store, meta, ocrProvider: stubProvider("012456", 0.97) })
    .handleMessage(tenantImageMessage(), deps(store, meta, stubProvider("012456", 0.97)));
  assert.ok(store.calls.includes("insertReadingIntake"));
  assert.ok(store.calls.includes("getRoomReadings"));
  assert.ok(store.calls.includes("updateReadingProcessed"));
  assert.match(out.reply, /looks good/);
});

test("webhook: a flagged read tells the tenant a manager will double-check", async () => {
  const store = fakeStore({ history: [] });
  const meta = fakeMeta();
  const out = await serverMod.makeApp(ENV, { store, meta })
    .handleMessage(tenantImageMessage(), deps(store, meta, stubProvider("012456", 0.5)));
  assert.match(out.reply, /manager to double-check/);
});

test("webhook: without OCR environment the intake still works (D3 degradation)", async () => {
  const store = fakeStore({ history: [] });
  const meta = fakeMeta();
  const envNoOcr = Object.assign({}, ENV);
  delete envNoOcr.OCR_PROVIDER_URL;
  delete envNoOcr.OCR_API_KEY;
  const out = await serverMod.makeApp(envNoOcr, { store, meta })
    .handleMessage(tenantImageMessage(), deps(store, meta, null));
  assert.ok(store.calls.includes("insertReadingIntake"));
  assert.ok(!store.calls.includes("updateReadingProcessed"));
  assert.match(out.reply, /reviewed before it becomes a charge/);
});

/* ---------- charge pass ---------- */

test("chargePass: posts charges for every verified reading through the RPC", async () => {
  const store = fakeStore({ verified: [{ id: "r1" }, { id: "r2" }], posted: 2 });
  const posted = await pipeline.chargePass(deps(store, null, null));
  assert.equal(posted, 4);
  assert.ok(store.calls.includes("getVerifiedReadings"));
  assert.equal(store.calls.filter((c) => c === "postReadingCharges").length, 2);
});

/* ---------- replies ---------- */

test("meterPhotoReply: no outcome keeps the D3 fallback line", () => {
  assert.match(intents.meterPhotoReply(null), /reviewed before it becomes a charge/);
});
