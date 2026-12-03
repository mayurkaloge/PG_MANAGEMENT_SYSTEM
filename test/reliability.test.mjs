/* PG Manager V2 — OD-2 Deliverable A acceptance tests (node --test, no dependencies).
   Covers the reliability error surface:
     * classifier mapping — offline / conflict / denied / unexpected, with copy
     * the save() choke point — mapped toasts, Retry re-applies, no duplicates
     * conflict path unchanged — modal stays, retry-after-resolve re-applies
     * multi-record flows — completed steps reported, resume from the failure
     * connection banner — sync-poll failures surface to listeners, not console-only
     * stub-server e2e — a real HTTP 403 classifies as denied, a dead port as offline
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* browser shims so the classic-script modules load under Node */
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = { querySelector: () => null, getElementById: () => null };

const api = (await import(path.join(ROOT, "api.js"))).default;
assert.ok(api.classifyError && api.describeSaveError, "api.js must export the classifier surface");
globalThis.api = api; // store.js resolves `api` as a classic-script global

/* app.js collaborators the store calls, recorded so tests can assert on them */
const toasts = [];
const modals = [];
function fakeNode(html) {
  return {
    html,
    attrs: (html.match(/id="([^"]+)"/) || [])[1] || null,
    children: [],
    listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    querySelector(sel) {
      const id = sel.slice(1);
      for (const c of this.children) {
        if (c.attrs === id) return c;
        const found = c.querySelector && c.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    click(type) { const fn = this.listeners[type || "click"]; if (fn) fn(); },
  };
}
globalThis.h = (html) => fakeNode(html);
globalThis.toast = (msg, action) => { toasts.push({ msg, action }); };
globalThis.infoModal = (title, node) => { modals.push({ title, node }); };
globalThis.closeModal = () => {};
globalThis.render = () => {};

const store = (await import(path.join(ROOT, "store.js"))).default;
assert.ok(store.save && store.runFlow && store.__setDB, "store.js must export its Node test surface");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* A tiny Supabase-shaped stub with per-table server state, so reads (the
   post-failure resync) see exactly what the writes left behind. */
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
  };
  return { client, state, setInsert: (f) => { insertImpl = f; }, setUpdate: (f) => { updateImpl = f; } };
}
function install(stub) {
  api.__resetClient();
  globalThis.supabase = { createClient: () => stub.client };
}
function resetCaptures() { toasts.length = 0; modals.length = 0; }
function allHtml(node) {
  return JSON.stringify([node.html].concat(node.children.map(allHtml)));
}

/* ---------- classifier unit tests ---------- */

test("classifier maps a fetch failure to offline with the spec copy", () => {
  const d = api.describeSaveError(new TypeError("Failed to fetch"), "owner");
  assert.equal(d.kind, "offline");
  assert.equal(d.message, "You're offline — we'll retry.");
  assert.equal(d.retry, false, "offline retry belongs to the write queue, not a toast button");
});

test("classifier maps 42501 and RLS messages to denied, naming the role", () => {
  for (const err of [
    { code: "42501", message: "new row violates row-level security policy for table rent" },
    { code: "PGRST301", message: "JWT expired" },
    { name: "AuthError", message: "Invalid login credentials" },
  ]) {
    const d = api.describeSaveError(err, "manager");
    assert.equal(d.kind, "denied", JSON.stringify(err));
    assert.equal(d.message, "Your manager doesn't have permission for this action.");
  }
  const anon = api.describeSaveError({ code: "42501", message: "permission denied" });
  assert.equal(anon.message, "Your account doesn't have permission for this action.");
});

test("classifier keeps ConflictError as conflict", () => {
  const d = api.describeSaveError(new api.ConflictError(), "owner");
  assert.equal(d.kind, "conflict");
  assert.equal(d.retry, false, "conflicts recover through the modal, never a blind retry");
});

test("unexpected errors get a readable summary plus short code and a Retry affordance", () => {
  const d = api.describeSaveError({ message: "invalid input syntax for type integer: abc", code: "22P02" }, "owner");
  assert.equal(d.kind, "unexpected");
  assert.equal(d.retry, true);
  assert.ok(d.message.includes("invalid input syntax"), "summary is readable: " + d.message);
  assert.ok(d.message.includes("code 22P02"), "raw code is surfaced: " + d.message);
  assert.ok(d.message.includes("not applied"), "the user is told the save did not land");
});

/* ---------- the save() choke point ---------- */

test("save() maps an RLS denial to role-naming copy and never the raw Postgres message", async () => {
  resetCaptures();
  const stub = makeDbStub();
  stub.setInsert(() => ({ data: null, error: { code: "42501", message: "new row violates row-level security policy for table tenants" } }));
  install(stub);
  api.__setProfile({ userId: "u1", role: "manager" });
  store.__setDB({ tenants: [] });

  await store.save("tenants", { id: "t1", name: "Asha" }, "create", "label");
  await sleep(20); // let the post-failure resync settle

  assert.ok(toasts.some((t) => t.msg === "Your manager doesn't have permission for this action."), JSON.stringify(toasts));
  assert.ok(!toasts.some((t) => t.msg.includes("row-level")), "raw Postgres message must never reach the toast");
  assert.equal(stub.state.tenants.length, 0, "a denied create writes nothing");
  assert.equal(store.__db().tenants.length, 0, "the optimistic row is rolled back");
});

test("save() maps a network failure to offline copy, rolls back, and does not duplicate", async () => {
  resetCaptures();
  const stub = makeDbStub();
  stub.setInsert(() => { throw new TypeError("fetch failed"); });
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  store.__setDB({ tenants: [] });

  await store.save("tenants", { id: "t1", name: "Asha" }, "create", "label");
  await sleep(20);

  assert.equal(toasts[0].msg, "You're offline — we'll retry.");
  assert.equal(toasts[0].action, undefined, "offline gets no toast retry button (the queue owns that)");
  assert.equal(stub.state.tenants.length, 0);
  assert.equal(store.__db().tenants.length, 0, "no optimistic duplicate lingers after a failed create");
});

test("save() offers Retry on unexpected failures and re-applies the same save exactly once", async () => {
  resetCaptures();
  const stub = makeDbStub();
  let inserts = 0;
  stub.setInsert((table, payload) => {
    inserts++;
    if (inserts === 1) return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint \"tenants_phone_key\"" } };
    stub.state[table].push(payload);
    return { data: [payload], error: null };
  });
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  store.__setDB({ tenants: [] });

  const rec = { id: "t1", name: "Asha", phone: "9876500001" };
  await store.save("tenants", rec, "create", "label");

  const retryToast = toasts.find((t) => t.action);
  assert.ok(retryToast, "unexpected failure must offer a Retry affordance: " + JSON.stringify(toasts));
  assert.ok(retryToast.msg.includes("code 23505"), "readable summary carries the short code");
  assert.equal(retryToast.action.label, "Retry");

  retryToast.action.onClick(); // the Retry affordance re-runs this exact save
  await sleep(20);

  assert.equal(inserts, 2, "retry re-applied the save");
  assert.equal(stub.state.tenants.length, 1, "the retried save landed exactly once — no duplicate");
  assert.equal(stub.state.tenants[0].name, "Asha");
});

/* ---------- conflict path: modal unchanged, retry-after-resolve re-applies ---------- */

test("conflict keeps the modal path; retry after resolve re-applies cleanly", async () => {
  resetCaptures();
  const stub = makeDbStub();
  stub.state.rent = [{ id: "r1", paid_amount: 0, updated_at: "t1" }];
  let updates = 0;
  stub.setUpdate((table, payload) => {
    updates++;
    if (updates === 1) return { data: [], error: null }; // stale token matches zero rows → conflict
    const i = stub.state[table].findIndex((r) => r.id === "r1"); // the stub's update payload omits the eq id
    stub.state[table][i] = Object.assign({}, stub.state[table][i], payload, { updated_at: "t2" });
    return { data: [stub.state[table][i]], error: null };
  });
  install(stub);
  api.__setProfile({ userId: "u1", role: "owner" });
  store.__setDB({ rent: [{ id: "r1", paidAmount: 0, updatedAt: "t1" }] });

  // stale save → ConflictError → the existing conflictPrompt modal, no toast retry
  await store.save("rent", { id: "r1", paidAmount: 7000, updatedAt: "t1" }, "update", "label");
  assert.ok(modals.some((m) => m.title.includes("Changed elsewhere")), "the conflict modal still fires");
  assert.ok(!toasts.some((t) => t.action), "conflicts must not offer a blind retry toast");
  assert.equal(stub.state.rent[0].paid_amount, 0, "the losing write did not overwrite the winner");
  await sleep(20);
  assert.equal(store.__db().rent[0].paidAmount, 0, "optimistic edit rolled back after the conflict");

  // the user resolves (fresh data) and reapplies → the write lands cleanly
  const fresh = await store.commitRecord("rent", { id: "r1", paidAmount: 7000, updatedAt: "t2" }, "update", "label");
  assert.equal(fresh.paidAmount, 7000, "retry-after-resolve re-applies the change");
  assert.equal(stub.state.rent[0].paid_amount, 7000);
  assert.equal(stub.state.rent[0].updated_at, "t2");
});

/* ---------- multi-record flows ---------- */

test("runFlow reports completed steps, the reason, and resumes from the failed step", async () => {
  resetCaptures();
  const calls = [];
  let done = 0;
  let attempts = 0;
  const steps = [
    { label: "Tenant created", run: async () => { calls.push("one"); } },
    { label: "Bed occupied", run: async () => { calls.push("two"); if (++attempts === 1) throw new Error("bed row vanished"); } },
    { label: "Booking marked moved-in", run: async () => { calls.push("three"); } },
  ];
  await store.runFlow("Move in Asha", steps, () => { done++; });
  await sleep(10);

  assert.deepEqual(calls, ["one", "two"], "the flow stops at the failed step");
  assert.equal(done, 0, "onDone must not fire for a partial flow");

  const report = modals[modals.length - 1];
  assert.ok(report.title.includes("Move in Asha") && report.title.includes("partially completed"), report.title);
  const html = allHtml(report.node);
  assert.ok(html.includes("Tenant created"), "completed steps are reported");
  assert.ok(html.includes("Could not save") && html.includes("Your change was not applied"), "the reason is the mapped copy, not a bare throw");
  assert.ok(html.includes("Booking marked moved-in"), "not-applied steps are listed");
  assert.ok(html.includes("Bed occupied"), "the failed step is named");

  const resume = report.node.querySelector("#flowResume");
  assert.ok(resume, "the report offers a Resume affordance");
  resume.click();
  await sleep(10);
  assert.deepEqual(calls, ["one", "two", "two", "three"], "resume re-runs from the failed step, not from scratch");
  assert.equal(done, 1, "onDone fires once the flow completes");
});

test("runFlow with every step failing reports 'nothing yet' completed", async () => {
  resetCaptures();
  const steps = [{ label: "Only step", run: async () => { throw new Error("offline"); } }];
  await store.runFlow("Check out Ravi", steps, () => {});
  await sleep(10);
  const report = modals[modals.length - 1];
  const html = allHtml(report.node);
  assert.ok(html.includes("nothing yet"), "no step is claimed as completed");
});

/* ---------- connection banner: poll failures are visible, not console-only ---------- */

test("sync-poll failures surface through onConnectionChange and recover", async () => {
  const events = [];
  api.onConnectionChange((ok) => events.push(ok));

  api.__resetClient();
  globalThis.supabase = { createClient: () => { throw new TypeError("fetch failed"); } };
  api.startSync(() => {}, 20);
  await sleep(90);
  api.stopSync();
  assert.ok(events.includes(false), "a failing poll notifies offline: " + JSON.stringify(events));

  // the connection comes back: a good client restores the healthy state
  const stub = makeDbStub();
  api.__resetClient();
  globalThis.supabase = { createClient: () => stub.client };
  api.startSync(() => {}, 20);
  await sleep(90);
  api.stopSync();
  const falseIdx = events.indexOf(false);
  assert.ok(events.indexOf(true) > falseIdx, "recovery notifies online after the failure: " + JSON.stringify(events));
});

/* ---------- stub-server e2e: real HTTP failure shapes classify correctly ---------- */

function startStub() {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [path.join(ROOT, "dev", "stub-server.js"), String(0)], { cwd: ROOT });
    let buf = "";
    proc.stdout.on("data", (c) => {
      buf += c.toString();
      const m = buf.match(/http:\/\/localhost:(\d+)/);
      if (m) resolve({ proc, port: Number(m[1]) });
    });
  });
}
async function stubSignIn(base, email, password) {
  const res = await fetch(base + "/auth/v1/token?grant_type=password", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return res.json();
}

test("stub server: a manager's denied RPC classifies as denied with role copy", async () => {
  const { proc, port } = await startStub();
  try {
    const base = "http://localhost:" + port;
    const manager = (await stubSignIn(base, "manager@pg.test", "manager1234")).access_token;
    const rows = await (await fetch(base + "/rest/v1/rent?select=*&limit=1", {
      headers: { authorization: "Bearer " + manager },
    })).json();
    const res = await fetch(base + "/rest/v1/rpc/approve_waiver", {
      method: "POST",
      headers: { authorization: "Bearer " + manager, "content-type": "application/json" },
      body: JSON.stringify({ p_rent_id: rows[0].id, p_approved: true, p_reason: "" }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    // supabase-js surfaces this as a PostgrestError carrying the body's message
    const d = api.describeSaveError({ message: body.message }, "manager");
    assert.equal(d.kind, "denied", "real 403 body classifies as denied: " + body.message);
    assert.equal(d.message, "Your manager doesn't have permission for this action.");
  } finally { proc.kill(); }
});

test("a dead server classifies as offline (real fetch failure, no stub)", async () => {
  let err = null;
  try { await fetch("http://localhost:9/rest/v1/rent"); } catch (e) { err = e; }
  assert.ok(err, "fetch against a dead port must fail");
  const d = api.describeSaveError(err, "owner");
  assert.equal(d.kind, "offline", "real network failure classifies as offline: " + err.message);
  assert.equal(d.message, "You're offline — we'll retry.");
});
