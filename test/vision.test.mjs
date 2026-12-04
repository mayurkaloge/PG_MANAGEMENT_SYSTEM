/* PG Manager V2 — OD-3 D2+D3 acceptance tests (node --test, no dependencies).
   Covers the spec's acceptance criteria testable without hardware or real
   model weights:
     * route guard — the camera view is manager-only (owner/tenant refused)
     * matching — cosine similarity, threshold, revocation, best candidate
     * frame sources — camera, video file and fixtures produce identical
       pipeline output downstream (the no-hardware requirement)
     * offline — confirmed camera events queue as JSON, replay through the
       same RPC without duplication (conflict-safe); frames and embeddings
       never enter the queue, snapshots or boot fetches
     * precache — the vendored vision assets are listed and on disk
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* ---------- browser shims so the classic scripts load under Node ---------- */
globalThis.window = globalThis;
globalThis.Views = {};
globalThis.document = { querySelector: () => null, getElementById: () => null };
globalThis.localStorage = (() => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
})();

const toasts = [];
/* h shim: the card node records its sub-parts by selector so tests can inspect
   buttons appended into a section (e.g. the match card's .actions). */
globalThis.h = (html) => {
  const mkPart = () => ({
    html: "", children: [],
    appendChild(c) { this.children.push(c); },
    addEventListener() {}, setAttribute() {},
    classList: { toggle() {} }, disabled: false, value: "",
  });
  const parts = {};
  const node = mkPart();
  node.html = html;
  node.querySelector = (sel) => (parts[sel] || (parts[sel] = mkPart()));
  return node;
};
globalThis.toast = (msg) => { toasts.push(msg); };
globalThis.saveError = () => {};
globalThis.esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
globalThis.currentProfile = () => ({ role: "manager", propertyIds: ["prop-1"] });
globalThis.todayISO = () => "2026-12-04";
globalThis.byId = () => null;

/* load order matters: camera-view.js reads PGM_VISION at call time */
const routes = (await import(path.join(ROOT, "routes.js"))).default;
const api = (await import(path.join(ROOT, "api.js"))).default;
const store = (await import(path.join(ROOT, "store.js"))).default;
const pgmOffline = (await import(path.join(ROOT, "offline.js"))).default;
const vision = (await import(path.join(ROOT, "vision/vision.js"))).default;
globalThis.PGM_VISION = vision;
const camView = (await import(path.join(ROOT, "vision/camera-view.js"))).default;

/* store.js and camera-view.js speak to the app's api global, exactly as in
   the browser where api.js defines it before them */
globalThis.api = api;
globalThis.pgmOffline = pgmOffline;

/* A tiny fake embedding provider — no model weights, no network. */
function stubProvider(descriptor) {
  return { label: "stub", async detect() { return [{ box: {}, descriptor }]; } };
}

/* ---------- route guard ---------- */

test("camera view is manager-only: owner and tenant are refused", () => {
  assert.equal(routes.canAccess("manager", "camera"), true, "manager opens the camera view");
  assert.equal(routes.canAccess("owner", "camera"), false, "owner must not open the camera view");
  assert.equal(routes.canAccess("tenant", "camera"), false, "tenant must not open the camera view");
  assert.equal(routes.canAccess("ghost", "camera"), false, "unknown role refused");
});

test("manager nav includes camera; labels exist; MVP tab mapping unchanged", () => {
  assert.ok(routes.ROLE_NAV.manager.includes("camera"), "manager nav lists camera");
  assert.ok(!routes.ROLE_NAV.owner.includes("camera"), "owner nav has no camera entry");
  assert.ok(!routes.ROLE_NAV.tenant.includes("camera"), "tenant nav has no camera entry");
  assert.equal(routes.NAV_LABELS.camera, "Camera");
  assert.equal(routes.TAB_MAPPING.length, 13, "MVP tab mapping still covers exactly the 13 tabs");
});

test("Views registration: camera-view.js registers into the shared registry", () => {
  assert.equal(typeof globalThis.Views.camera, "function", "Views.camera must be registered");
  assert.equal(typeof camView.cameraView, "function");
});

/* ---------- matching (pure) ---------- */

test("cosine similarity: identical is 1, orthogonal is 0, mismatched lengths 0", () => {
  assert.ok(Math.abs(vision.cosineSimilarity([1, 0, 1], [1, 0, 1]) - 1) < 1e-9);
  assert.ok(Math.abs(vision.cosineSimilarity([1, 0], [0, 1])) < 1e-9);
  assert.equal(vision.cosineSimilarity([1, 2, 3], [1, 2]), 0);
});

test("matchFace maps the RPC row; zero rows → null (a normal no-match)", async () => {
  api.__resetClient();
  const calls = [];
  globalThis.supabase = { createClient: () => ({ rpc: async (fn, args) => {
    calls.push({ fn, args });
    return { data: [{ tenant_id: "t1", match_score: 0.83, reference_photo_path: "t1/1.jpg" }], error: null };
  } }) };
  const m = await api.matchFace([1, 0]);
  assert.equal(calls[0].fn, "match_face");
  assert.deepEqual(calls[0].args, { p_embedding: [1, 0], p_threshold: 0.6 });
  assert.deepEqual(m, { tenantId: "t1", score: 0.83, photoPath: "t1/1.jpg" });
  // zero rows: an unmatched face, a normal outcome — never an error
  api.__resetClient(); // drop the cached stub before installing the next one
  globalThis.supabase = { createClient: () => ({ rpc: async () => ({ data: [], error: null }) }) };
  assert.equal(await api.matchFace([0, 1]), null);
});

/* ---------- frame sources: identical pipeline output downstream ---------- */

test("pipeline output is identical from camera, video-file and fixture sources", async () => {
  const descriptor = Array.from({ length: 128 }, (_, i) => (i % 7) / 10);
  const provider = stubProvider(descriptor);
  const collected = [];

  /* camera: shimmed getUserMedia + a fake video element */
  globalThis.navigator = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } };
  const fakeVideo = { readyState: 2, muted: false, srcObject: null, src: null, play: async () => {}, pause() {}, load() {}, removeAttribute() {} };
  const cam = vision.cameraSource(fakeVideo);
  await cam.open();
  assert.equal(cam.target(), fakeVideo, "camera source exposes the video element");

  /* video file: shimmed object URLs + the same fake video */
  globalThis.URL.createObjectURL = () => "blob:fake";
  globalThis.URL.revokeObjectURL = () => {};
  const file = { name: "walk-by.mp4" };
  const vid = vision.videoFileSource(fakeVideo, file);
  await vid.open();
  assert.equal(vid.label, "video-file");

  /* fixtures: a minimal document shim whose <img> "loads" synchronously */
  globalThis.document = {
    createElement: (tag) => {
      if (tag !== "img") return {};
      const el = { src: null };
      setTimeout(() => el.onload && el.onload(), 0);
      return el;
    },
  };
  const PX = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const fix = vision.fixtureSource([PX, PX]);
  await fix.open();
  assert.ok(fix.target(), "fixture source exposes its current image");

  /* the SAME pipeline drives each source; only the source differs */
  for (const source of [cam, vid, fix]) {
    const seen = [];
    const p = vision.createPipeline({
      source, provider,
      pollMs: 10,
      onDetections: (faces) => seen.push(faces),
    });
    p.start();
    await new Promise((r) => setTimeout(r, 60));
    p.stop();
    const flattened = seen.flat();
    assert.ok(flattened.length >= 1, source.label + ": pipeline produced detections");
    assert.deepEqual(flattened[0].descriptor, descriptor, source.label + ": identical event output downstream");
    collected.push(source.label);
  }
  assert.deepEqual(collected, ["camera", "video-file", "fixture"]);
  await cam.close(); await vid.close(); await fix.close();
});

test("fixture source exhausts in order and signals onExhausted", async () => {
  globalThis.document = {
    createElement: () => {
      const el = {};
      setTimeout(() => el.onload && el.onload(), 0);
      return el;
    },
  };
  let exhausted = false;
  const p = vision.createPipeline({
    source: vision.fixtureSource(["a", "b"]),
    provider: stubProvider([0]),
    pollMs: 5,
    onDetections: () => {},
    onExhausted: () => { exhausted = true; },
  });
  p.start();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(exhausted, true, "the ordered fixture set ends with onExhausted");
});

/* ---------- review logic ---------- */

test("sameFaceKey: one person produces one card and one match_face call", () => {
  const reviews = [
    { key: "f0", kind: "match", descriptor: [1, 0] },
    { key: "f1", kind: "dismissed", descriptor: [0, 1] },
  ];
  assert.equal(camView.sameFaceKey(reviews, [0.999, 0.04]), "f0", "a re-detection of the same face is absorbed");
  assert.equal(camView.sameFaceKey(reviews, [0.9, 0.44]), null, "a different face earns a new card");
  assert.equal(camView.sameFaceKey([], [1, 0]), null, "no reviews yet → new card");
});

test("MatchReviewCard: confirm only on a match; unmatched renders decline-only", () => {
  const ok = camView.MatchReviewCard({ kind: "match", tenantName: "Asha", score: 0.83, onConfirm() {}, onDecline() {} });
  const okActions = ok.querySelector(".actions").children.map((c) => c.html).join(";");
  assert.ok(ok.html.includes("Asha"), "a match card shows the tenant name");
  assert.ok(okActions.includes("Confirm attendance"), "a match card offers confirm");
  const un = camView.MatchReviewCard({ kind: "unmatched", onDecline() {} });
  const unActions = un.querySelector(".actions").children.map((c) => c.html).join(";");
  assert.ok(un.html.includes("Unmatched face"));
  assert.ok(!unActions.includes("Confirm attendance"), "an unmatched face cannot confirm attendance");
});

test("attendanceRows: today's events drive the manual fallback list", () => {
  const tenants = [
    { id: "t1", name: "Asha", status: "active" },
    { id: "t2", name: "Bilal", status: "active" },
    { id: "t3", name: "Gone", status: "checked_out" },
  ];
  const events = [{ tenantId: "t2", localDate: "2026-12-04", method: "manual", status: "open" }];
  const rows = camView.attendanceRows(tenants, events, "2026-12-04");
  assert.equal(rows.length, 2, "checked-out tenants are not listed");
  assert.equal(rows[0].method, null, "Asha not marked");
  assert.equal(rows[1].method, "manual", "Bilal marked manually");
});

/* ---------- offline: JSON queue, RPC replay, conflict safety ---------- */

function stubRpc() {
  const calls = [];
  api.__resetClient();
  let impl = null;
  globalThis.supabase = { createClient: () => ({ rpc(fn, args) { calls.push({ fn, args }); return impl(fn, args); } }) };
  return {
    calls,
    resolve(data) { impl = async () => ({ data: data == null ? null : data, error: null }); },
    fail(err) { impl = async () => ({ data: null, error: err }); },
  };
}

test("offline confirm queues event JSON and replays through record_attendance once", async () => {
  const rpc = stubRpc();
  rpc.fail({ code: "", message: "TypeError: Failed to fetch" }); // the device is offline
  const record = { tenantId: "t1", localDate: "2026-12-04", method: "face", matchScore: 0.82 };
  await store.commitCameraEvent("attendanceEvents", record);
  assert.equal(pgmOffline.queueSize(), 1, "the confirmed event is queued");
  const op = pgmOffline.pendingOps()[0];
  assert.equal(op.collection, "attendanceEvents");
  assert.equal(op.action, "rpc");
  assert.deepEqual(op.record, record, "the queue carries the event JSON");

  const queuedJson = localStorage.getItem("pgm-write-queue-v1");
  assert.ok(!/"embedding"/i.test(queuedJson), "queue never carries an embedding");
  assert.ok(!/"descriptor"/i.test(queuedJson), "queue never carries a descriptor");
  assert.ok(!queuedJson.includes("data:image"), "queue never carries a frame");

  // back online: the replay goes through the same audited RPC, snake_case args
  const pre = rpc.calls.length; // the initial failed attempt
  rpc.resolve({ id: "ev1" });
  const res = await pgmOffline.replayQueue(store.replayOne);
  assert.equal(res.replayed, 1);
  assert.equal(res.remaining, 0);
  assert.equal(rpc.calls.length - pre, 1, "the replay calls record_attendance exactly once");
  assert.equal(rpc.calls[rpc.calls.length - 1].fn, "record_attendance");
  assert.deepEqual(rpc.calls[0].args, {
    p_tenant_id: "t1", p_local_date: "2026-12-04", p_method: "face", p_match_score: 0.82,
  });
});

test("replay is conflict-safe: an already-recorded event is consumed, never duplicated", async () => {
  const rpc = stubRpc();
  // the device is offline at capture; by replay time another session has
  // already recorded the same event (the partial unique index fires)
  rpc.fail({ code: "", message: "TypeError: Failed to fetch" });
  await store.commitCameraEvent("attendanceEvents", { tenantId: "t1", localDate: "2026-12-04", method: "manual", matchScore: null });
  assert.equal(pgmOffline.queueSize(), 1);
  const pre = rpc.calls.length; // the initial failed attempt
  rpc.fail({ code: "23505", message: "an open attendance event already exists for tenant t1 on 2026-12-04" });
  const res = await pgmOffline.replayQueue(store.replayOne);
  assert.equal(res.replayed, 1, "the op is consumed — the work is already done");
  assert.equal(res.remaining, 0, "nothing stays queued");
  assert.equal(rpc.calls.length - pre, 1, "exactly one replay call — no duplication");
  assert.equal(pgmOffline.queueSize(), 0);
});

test("headcount events queue and replay through log_headcount", async () => {
  const rpc = stubRpc();
  rpc.fail({ code: "", message: "TypeError: Failed to fetch" });
  await store.commitCameraEvent("headcountEvents", { propertyId: "p1", capturedCount: 3, inFrameLimit: 3 });
  rpc.resolve({ id: "hc1" });
  const res = await pgmOffline.replayQueue(store.replayOne);
  assert.equal(res.replayed, 1);
  assert.equal(rpc.calls[0].fn, "log_headcount");
  assert.deepEqual(rpc.calls[0].args, { p_property_id: "p1", p_captured_count: 3, p_in_frame_limit: 3 });
});

test("a manual mark never carries a match score (record_attendance rejects it)", () => {
  const spec = store.CAMERA_RPC.attendanceEvents;
  const args = spec.toArgs({ tenantId: "t1", localDate: "2026-12-04", method: "manual", matchScore: null });
  assert.equal(args.p_method, "manual");
  assert.equal(args.p_match_score, null);
});

/* ---------- biometric exclusion: boot, blankDB, snapshots ---------- */

test("no boot collection maps to tenant_face_profiles; camera events excluded from boot fetch", () => {
  assert.ok(!Object.values(api.COLLECTION_TABLE).includes("tenant_face_profiles"), "face profiles are not a CRUD collection");
  assert.ok(api.COLLECTION_TABLE.attendanceEvents === "attendance_events", "attendance events ride COLLECTION_TABLE");
  assert.ok(!api.LIST_COLLECTIONS.includes("attendanceEvents"), "camera events are fetched on demand, not at boot");
  assert.ok(!api.LIST_COLLECTIONS.includes("headcountEvents"), "camera events are fetched on demand, not at boot");
  assert.ok(api.LIST_COLLECTIONS.every((c) => c !== "attendanceEvents" && c !== "headcountEvents"));
});

test("blankDB carries camera-event arrays and zero face data", () => {
  const blank = store.blankDB();
  assert.deepEqual(blank.attendanceEvents, []);
  assert.deepEqual(blank.headcountEvents, []);
  assert.ok(!("tenantFaceProfiles" in blank));
  assert.ok(!("faceProfiles" in blank));
});

test("snapshots never contain face-profile data", () => {
  pgmOffline.clearQueue();
  const db = store.blankDB();
  db.attendanceEvents.push({ tenantId: "t1", localDate: "2026-12-04", method: "face", matchScore: 0.9 });
  assert.equal(pgmOffline.saveSnapshot("manager", { role: "manager" }, db), true, "snapshot stored");
  const raw = localStorage.getItem("pgm-snapshot-manager");
  assert.ok(raw.includes("attendanceEvents"), "event JSON is snapshot-safe");
  assert.ok(!/embedding/i.test(raw), "snapshot never carries an embedding");
  assert.ok(!raw.includes("tenant_face_profiles"), "snapshot never carries face-profile data");
  pgmOffline.clearQueue();
});

/* ---------- precache: the vision assets ship ---------- */

function swMarkedBlock(marker) {
  const src = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  const m = src.match(new RegExp("/\\*<<" + marker + ">>\\*/" + "([\\s\\S]*?)" + "/\\*<</" + marker + ">>\\*/"));
  assert.ok(m, "sw.js must keep the " + marker + " markers");
  return m[1].split("\n").map((l) => l.trim().replace(/,$/, "").replace(/^"|"$/g, "")).filter((l) => l.length > 0);
}

test("precache: the shell lists the vision modules", () => {
  const shell = swMarkedBlock("PRECACHE");
  assert.ok(shell.includes("vision/vision.js"), "the pipeline module is precached");
  assert.ok(shell.includes("vision/camera-view.js"), "the camera view is precached");
});

test("precache: the vision block lists the bundle and every model asset, all on disk", () => {
  const listed = swMarkedBlock("VISION");
  assert.ok(listed.includes("vendor/vision/face-api.js"), "the vendored bundle is precached");
  const onDisk = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else onDisk.push(path.relative(ROOT, p));
    }
  })(path.join(ROOT, "vendor", "vision"));
  onDisk.sort().forEach((f) => assert.ok(listed.includes(f), "generator output must list " + f));
  assert.equal(listed.length, onDisk.length, "no stale or missing vision entries");
  listed.forEach((f) => assert.ok(fs.existsSync(path.join(ROOT, f)), "precache lists a file that is not on disk: " + f));
  assert.ok(!visionFilesIncludeRemote(listed), "no CDN URLs in the vision precache — same-origin only");
});

function visionFilesIncludeRemote(listed) {
  return listed.some((f) => /^https?:|^\/\//.test(f));
}

test("ensureFaceApi resolves immediately when the bundle global is already present", async () => {
  globalThis.faceapi = { stub: true };
  try {
    let docTouched = false;
    await vision.ensureFaceApi({ createElement: () => { docTouched = true; return {}; } });
    assert.equal(docTouched, false, "no script injection when faceapi exists");
  } finally { delete globalThis.faceapi; }
});

test("ensureFaceApi injects the same-origin script once, retries after failure", async () => {
  const injected = [];
  const doc = {
    createElement: (tag) => ({ tag }),
    head: { appendChild: (s) => injected.push(s) },
  };
  // first load fails — the memo clears so a later camera use can retry
  const p1 = vision.ensureFaceApi(doc);
  assert.equal(injected.length, 1, "injects on first use");
  assert.equal(injected[0].src, "vendor/vision/face-api.js", "same-origin path the precache lists");
  injected[0].onerror();
  await assert.rejects(p1, /could not load the face model bundle/);
  // retry injects again; concurrent callers share the one script element
  const p2 = vision.ensureFaceApi(doc);
  const p3 = vision.ensureFaceApi(doc);
  assert.equal(injected.length, 2, "one script element no matter how many callers");
  injected[1].onload();
  await p2; await p3;
  // a successful load is never repeated (the real onload defines faceapi)
  globalThis.faceapi = { stub: true };
  try {
    await vision.ensureFaceApi(doc);
    assert.equal(injected.length, 2, "a successful load is never repeated");
  } finally { delete globalThis.faceapi; }
});
