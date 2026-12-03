/* PG Manager V2 — OD-2 Deliverable B acceptance tests (node --test, no dependencies).
   Covers the offline PWA:
     * write queue (D3) — offline saves enqueue durably, replay in order on
       reconnect through the same save() path, conflicts are dropped and
       reported, an offline drop-out mid-replay keeps the rest queued in order
     * store snapshots (D4) — per-role persistence and the offline restore
     * precache list (D5) — generated list matches the files on disk
     * worker fetch handler — cross-origin (Supabase REST) is never intercepted
     * update prompt — controller-change wiring fires only on a real update
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* browser shims so the classic-script modules load under Node */
globalThis.window = globalThis;
globalThis.document = { querySelector: () => null, getElementById: () => null };
globalThis.location = { protocol: "https:", hostname: "test", reload: () => {} };

/* a working fake localStorage — the queue and snapshots are durable through it */
function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}
globalThis.localStorage = fakeStorage();

const toasts = [];
const modals = [];
globalThis.h = (html) => ({ html, appendChild() {}, addEventListener() {}, querySelector: () => null });
globalThis.toast = (msg, action) => { toasts.push({ msg, action }); };
globalThis.infoModal = (title, node) => { modals.push({ title, node }); };
globalThis.closeModal = () => {};
globalThis.render = () => {};
let signedInFlag = false;
globalThis.setSignedIn = (v) => { signedInFlag = !!v; };

const api = (await import(path.join(ROOT, "api.js"))).default;
globalThis.api = api;
const pgmOffline = (await import(path.join(ROOT, "offline.js"))).default;
globalThis.pgmOffline = pgmOffline;
const store = (await import(path.join(ROOT, "store.js"))).default;

function resetCaptures() { toasts.length = 0; modals.length = 0; }

/* A Supabase-shaped stub with per-table server state (same shape the
   reliability suite uses), plus injectable failure points. */
function makeDbStub() {
  const state = {};
  let insertImpl = null;
  let updateImpl = null;
  const client = {
    from(table) {
      if (!state[table]) state[table] = [];
      const q = {
        insert(payload) { q._ins = payload; return q; },
        update(payload) { q._upd = payload; return q; },
        delete() { return q; },
        eq(k, v) { q._f = Object.assign(q._f || {}, { [k]: v }); return q; },
        order() { return q; },
        select() { return q; },
        async maybeSingle() { return { data: null, error: null }; },
        then(res, rej) { return run().then(res, rej); },
      };
      async function run() {
        if (q._ins !== undefined) {
          if (insertImpl) return insertImpl(table, q._ins);
          state[table].push(q._ins);
          return { data: [q._ins], error: null };
        }
        if (q._upd !== undefined) {
          if (updateImpl) return updateImpl(table, q._upd);
          const rid = q._f && q._f.id;
          const i = state[table].findIndex((r) => r.id === rid);
          if (i >= 0) state[table][i] = Object.assign({}, state[table][i], q._upd, { updated_at: "fresh" });
          return { data: i >= 0 ? [state[table][i]] : [], error: null };
        }
        return { data: state[table], error: null };
      }
      return q;
    },
    rpc: async () => ({ data: null, error: null }),
    auth: { getSession: async () => ({ data: { session: null }, error: null }) },
  };
  return { client, state, setInsert: (f) => { insertImpl = f; }, setUpdate: (f) => { updateImpl = f; } };
}
function install(stub) {
  api.__resetClient();
  globalThis.supabase = { createClient: () => stub.client };
}

function seedStore() {
  store.__setDB({
    version: 2,
    settings: { id: 1, pgName: "Test PG", ownerVpa: "x@upi" },
    tenants: [{ id: "t1", name: "Asha", updatedAt: "loaded" }],
    rooms: [], beds: [], properties: [], rent: [], audit: [],
  });
}
function freshQueue() { globalThis.localStorage = fakeStorage(); pgmOffline.clearQueue(); }

/* ---------- write queue (D3) ---------- */

test("an offline save enqueues durably and tells the user, without touching the server again", async () => {
  freshQueue();
  seedStore();
  const stub = makeDbStub();
  stub.setUpdate(() => { throw new TypeError("Failed to fetch"); });
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  resetCaptures();

  await store.save("tenants", { id: "t1", name: "Asha B", updatedAt: "loaded" }, "update", "Tenant edit");
  assert.equal(pgmOffline.queueSize(), 1, "the failed write must be queued");
  const op = pgmOffline.pendingOps()[0];
  assert.equal(op.collection, "tenants");
  assert.equal(op.record.name, "Asha B");
  assert.match(toasts[toasts.length - 1].msg, /offline/i);
  assert.equal(modals.length, 0, "no conflict modal for a plain offline failure");
});

test("queued ops replay in order on reconnect and land on the server", async () => {
  freshQueue();
  seedStore();
  const stub = makeDbStub();
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  const applied = [];
  stub.setUpdate((table, payload) => {
    applied.push(payload.name);
    return { data: [Object.assign({ id: "t1", updated_at: "fresh" }, payload)], error: null };
  });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "t1", name: "First" }, action: "update", label: "one" });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "t1", name: "Second" }, action: "update", label: "two" });
  resetCaptures();

  const res = await store.replayWriteQueue();
  assert.deepEqual(applied, ["First", "Second"], "replay must preserve queue order");
  assert.equal(res.replayed, 2);
  assert.equal(res.remaining, 0);
  assert.ok(toasts.some((t) => /Queued changes synced/i.test(t.msg)), "the flush says so in plain language");
});

test("a replayed write that conflicts is dropped, reported through the conflict modal, and the rest continue", async () => {
  freshQueue();
  seedStore();
  const stub = makeDbStub();
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  // first op conflicts (zero rows updated), second succeeds
  const applied = [];
  let calls = 0;
  stub.setUpdate((table, payload) => {
    calls++;
    if (calls === 1) return { data: [], error: null }; // conflict: stale updated_at
    applied.push(payload.name);
    return { data: [Object.assign({ id: "t1", updated_at: "fresh" }, payload)], error: null };
  });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "t1", name: "Stale", updatedAt: "loaded" }, action: "update", label: "stale" });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "t1", name: "Fresh", updatedAt: "loaded" }, action: "update", label: "fresh" });
  resetCaptures();

  const res = await store.replayWriteQueue();
  assert.equal(res.replayed, 1, "only the non-conflicting op lands");
  assert.equal(res.remaining, 0, "the conflicted op is dropped, not retried forever");
  assert.deepEqual(applied, ["Fresh"], "the op after the conflict still replays");
  assert.equal(calls, 2);
  assert.ok(modals.some((m) => /Changed elsewhere/i.test(m.title)), "the conflict modal must report the dropped write");
});

test("losing the network mid-replay stops cleanly and keeps the rest queued in order", async () => {
  freshQueue();
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "a" }, action: "update", label: "a" });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "b" }, action: "update", label: "b" });
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "c" }, action: "update", label: "c" });

  const res = await pgmOffline.replayQueue(async (op) => {
    if (op.record.id === "b") throw new TypeError("Failed to fetch");
  });
  assert.equal(res.replayed, 1);
  assert.deepEqual(pgmOffline.pendingOps().map((o) => o.record.id), ["b", "c"], "order and membership preserved for the next reconnect");
});

test("a concurrent replay is ignored, never doubled", async () => {
  freshQueue();
  pgmOffline.enqueueOp({ collection: "tenants", record: { id: "a" }, action: "update", label: "a" });
  let resolveFirst;
  const gate = new Promise((r) => { resolveFirst = r; });
  let runnerRuns = 0;
  const first = pgmOffline.replayQueue(async () => { runnerRuns++; await gate; });
  const second = await pgmOffline.replayQueue(async () => {});
  assert.equal(second.busy, true, "the second call must be refused while one is running");
  resolveFirst();
  await first;
  assert.equal(runnerRuns, 1);
});

test("a corrupted queue resets to empty instead of blocking the app", () => {
  globalThis.localStorage = fakeStorage();
  globalThis.localStorage.setItem("pgm-write-queue-v1", "{not json");
  assert.equal(pgmOffline.queueSize(), 0);
  assert.deepEqual(pgmOffline.pendingOps(), []);
});

/* ---------- store snapshots + offline restore (D4) ---------- */

test("snapshots persist per role and load back by role or by last role", () => {
  globalThis.localStorage = fakeStorage();
  const ownerDb = { version: 2, settings: { pgName: "Owner View" }, tenants: [{ id: "t1" }], audit: [] };
  const tenantDb = { version: 2, settings: { pgName: "Tenant View" }, tenants: [], audit: [] };
  assert.ok(pgmOffline.saveSnapshot("owner", { role: "owner", userId: "u1" }, ownerDb));
  assert.ok(pgmOffline.saveSnapshot("tenant", { role: "tenant", userId: "u2" }, tenantDb));

  assert.equal(pgmOffline.loadSnapshot("owner").db.settings.pgName, "Owner View");
  assert.equal(pgmOffline.loadSnapshot("tenant").db.settings.pgName, "Tenant View");
  assert.equal(pgmOffline.loadSnapshot().db.settings.pgName, "Tenant View", "no-arg load uses the last role saved");
});

test("quota pressure trims audit history but keeps operational data", () => {
  const m = new Map();
  const tiny = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    removeItem: (k) => m.delete(k),
    setItem: (k, v) => { if (String(v).length > 4000) throw new DOMException("quota", "QuotaExceededError"); m.set(k, String(v)); },
  };
  globalThis.localStorage = tiny;
  const bigAudit = { version: 2, settings: {}, tenants: [{ id: "t1", name: "keep me" }], audit: Array.from({ length: 400 }, (_, i) => ({ id: "a" + i })) };
  assert.ok(pgmOffline.saveSnapshot("owner", { role: "owner" }, bigAudit));
  const loaded = pgmOffline.loadSnapshot("owner");
  assert.equal(loaded.db.tenants[0].name, "keep me");
  assert.ok(loaded.db.audit.length <= 200, "history is trimmed before the snapshot is abandoned");
});

test("a signed-in user whose load fails offline is restored from the snapshot, not locked out", () => {
  globalThis.localStorage = fakeStorage();
  const snapDb = { version: 2, settings: { pgName: "Snapshot PG" }, tenants: [{ id: "t1", name: "Asha" }], audit: [] };
  pgmOffline.saveSnapshot("owner", { role: "owner", userId: "u1", tenantId: null }, snapDb);
  api.__setProfile(null);
  signedInFlag = false;
  seedStore(); // whatever stale in-memory state existed before the reload

  assert.equal(store.tryOfflineRestore(), true);
  assert.equal(store.isOfflineMode(), true);
  assert.equal(signedInFlag, true, "the restored session is signed in");
  assert.equal(api.cachedProfile().role, "owner");
  assert.equal(store.__db().settings.pgName, "Snapshot PG");
  assert.equal(store.__db().tenants[0].name, "Asha");

  // no snapshot → no restore
  globalThis.localStorage = fakeStorage();
  assert.equal(store.tryOfflineRestore(), false, "nothing is restored without a snapshot");
});

/* ---------- precache list (D5) ---------- */

function swSource() { return fs.readFileSync(path.join(ROOT, "sw.js"), "utf8"); }
function precacheList() {
  const m = swSource().match(/\/\*<<PRECACHE>>\*\/([\s\S]*?)\/\*<<\/PRECACHE>>\*\//);
  assert.ok(m, "sw.js must keep the generated precache markers");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
function expectedShell() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const refs = [];
  for (const m of html.matchAll(/<script\s+src="([^"]+)"/g)) refs.push(m[1]);
  for (const m of html.matchAll(/<link[^>]+href="([^"]+)"/g)) refs.push(m[1]);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  (manifest.icons || []).forEach((i) => refs.push(i.src));
  refs.push("index.html");
  return [...new Set(refs.filter((r) => !/^[a-z]+:|^\/\//i.test(r)))].sort();
}

test("the precache list matches the files the app actually loads, and every file exists", () => {
  const listed = precacheList().filter((f) => f !== "./");
  assert.deepEqual(listed.sort(), expectedShell());
  for (const f of listed) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), "precache lists a file that is not on disk: " + f);
  }
});

test("the cache name is version-stamped, not the rotted hand-written one", () => {
  assert.doesNotMatch(swSource(), /pgmanager-v1/);
  assert.match(swSource(), /const CACHE = "pgmanager-shell-[A-Za-z0-9._-]+";/);
});

/* ---------- worker fetch handler: cross-origin exclusion ---------- */

function workerSandbox(opts) {
  opts = opts || {};
  const listeners = {};
  const puts = [];
  const matchable = new Map();
  const cachesStub = {
    open: async () => ({ put: async (req, res) => { puts.push(req.url || req); matchable.set(req.url || req, res); } }),
    match: async (req) => matchable.get(typeof req === "string" ? req : req.url),
    keys: async () => [],
    delete: async () => true,
  };
  const sandbox = {
    self: {
      location: { origin: "https://app.example" },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => {},
    },
    caches: cachesStub,
    URL,
    console,
    fetch: opts.fetch || (async () => ({ ok: true, clone() { return this; } })),
    Response: { error: () => "ResponseError" },
  };
  vm.runInNewContext(swSource(), sandbox, { filename: "sw.js" });
  return {
    listeners, puts, matchable,
    fetchEvent(request) {
      const ev = { request, responses: [], respondWith(p) { this.responses.push(p); } };
      listeners.fetch(ev);
      return ev;
    },
  };
}

test("the worker never intercepts cross-origin requests — Supabase REST is passed to the browser default", () => {
  const w = workerSandbox();
  const cross = w.fetchEvent({ method: "GET", url: "https://abc123.supabase.co/rest/v1/tenants?select=*" });
  assert.equal(cross.responses.length, 0, "cross-origin GETs must not be cached or answered from cache");
  const crossPost = w.fetchEvent({ method: "POST", url: "https://abc123.supabase.co/auth/v1/token" });
  assert.equal(crossPost.responses.length, 0, "non-GETs are never intercepted");
});

test("same-origin GETs keep network-first with cache fallback", async () => {
  const w = workerSandbox();
  const same = w.fetchEvent({ method: "GET", url: "https://app.example/app.js" });
  assert.equal(same.responses.length, 1, "same-origin GETs are handled by the worker");
  await same.responses[0];
  assert.deepEqual(w.puts, ["https://app.example/app.js"], "a successful network response is cached");
});

test("same-origin Supabase service paths are never intercepted — a self-hosted backend can share the app's origin", () => {
  const w = workerSandbox();
  for (const url of [
    "https://app.example/rest/v1/tenants?select=*",
    "https://app.example/auth/v1/user",
    "https://app.example/storage/v1/object/public/avatars/x.png",
  ]) {
    const ev = w.fetchEvent({ method: "GET", url });
    assert.equal(ev.responses.length, 0, url + " must reach the network default");
  }
});

test("an offline navigation to / falls back to the precached index, not a blank page", async () => {
  const w = workerSandbox({ fetch: async () => { throw new TypeError("Failed to fetch"); } });
  w.matchable.set("https://app.example/index.html", "precached-index");
  const ev = w.fetchEvent({ method: "GET", url: "https://app.example/", mode: "navigate" });
  assert.equal(ev.responses.length, 1, "the navigation is handled by the worker");
  const reply = await ev.responses[0];
  assert.notEqual(reply, "ResponseError", "the precached index answers the navigation");
});

/* ---------- update prompt wiring ---------- */

function fakeServiceWorker(initialController) {
  const listeners = {};
  return {
    controller: initialController || null,
    listeners,
    addEventListener(type, fn) { listeners[type] = fn; },
    fire(type) { listeners[type] && listeners[type](); },
  };
}

test("a controller change after a deployment prompts an update; first activation does not", () => {
  let prompted = 0;
  const sw = fakeServiceWorker({ /* an existing controller — an update is coming */ });
  pgmOffline.watchForServiceWorker(sw, { onUpdate: () => prompted++ });

  sw.fire("controllerchange");
  assert.equal(prompted, 1, "a real deployment (controller existed) prompts");

  const firstRun = fakeServiceWorker(null);
  let firstPrompted = 0;
  pgmOffline.watchForServiceWorker(firstRun, { onUpdate: () => firstPrompted++ });
  firstRun.fire("controllerchange"); // the very first activation
  assert.equal(firstPrompted, 0, "first activation is not an update");
});
