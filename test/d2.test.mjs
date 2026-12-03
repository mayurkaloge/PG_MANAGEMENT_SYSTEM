/* PG Manager V2 — D2 acceptance tests (node --test, no dependencies).
   Covers the spec's D2 acceptance criteria that are testable without a browser:
     * role gating — deep links to other roles' views are refused
     * tab-mapping — all 13 MVP tabs reachable, none orphaned
     * live-sync conflict — a stale save raises ConflictError, never overwrites
     * stub-server behaviour — auth, tenant row scoping, audited RPCs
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

const routesMod = (await import(path.join(ROOT, "routes.js"))).default;
assert.ok(routesMod && routesMod.canAccess, "routes.js must export its surface to Node");
const api = (await import(path.join(ROOT, "api.js"))).default;
assert.ok(api && api.updateRow, "api.js must export its surface to Node");

test("tab mapping: every MVP tab has a V2 destination", () => {
  const MVP_TABS = ["dashboard", "properties", "bookings", "tenants", "rent", "electricity",
    "meals", "complaints", "staff", "money", "tenantview", "history", "settings"];
  const map = new Map(routesMod.TAB_MAPPING.map((m) => [m.mvpTab, m]));
  for (const tab of MVP_TABS) {
    const entry = map.get(tab);
    assert.ok(entry, "MVP tab not mapped: " + tab);
    assert.ok(entry.routes && entry.routes.length > 0, "MVP tab maps to nothing: " + tab);
    assert.ok(entry.v2 && entry.v2.length > 0, "MVP tab has no V2 disposition note: " + tab);
  }
  assert.equal(routesMod.TAB_MAPPING.length, MVP_TABS.length, "mapping covers exactly the 13 MVP tabs, no orphans");
});

test("tab mapping: no destination is a dead view", () => {
  const existing = new Set(["dash", ...Object.keys(routesMod.ROUTE_ROLES)]);
  for (const entry of routesMod.TAB_MAPPING) {
    for (const d of entry.routes) assert.ok(existing.has(d), "tab " + entry.mvpTab + " maps to unknown view " + d);
  }
});

test("role gating: every role's nav entries are permitted and land on dash", () => {
  for (const role of ["owner", "manager", "tenant"]) {
    const nav = routesMod.ROLE_NAV[role];
    assert.ok(nav && nav.length > 0, role + " has no nav");
    assert.equal(nav[0], "dash", role + " must land on their dashboard first");
    for (const id of nav) assert.equal(routesMod.canAccess(role, id), true, role + " denied own nav entry " + id);
  }
});

test("role gating: deep links to other roles' views are refused", () => {
  assert.equal(routesMod.canAccess("tenant", "money"), false, "tenant must not open P&L");
  assert.equal(routesMod.canAccess("tenant", "properties"), false, "tenant must not open properties");
  assert.equal(routesMod.canAccess("tenant", "staff"), false, "tenant must not open staff");
  assert.equal(routesMod.canAccess("tenant", "tenants"), false, "tenant must not open tenant roster");
  assert.equal(routesMod.canAccess("manager", "settings"), false, "manager must not open settings");
  assert.equal(routesMod.canAccess("manager", "money"), false, "manager must not open P&L");
  assert.equal(routesMod.canAccess("owner", "money"), true, "owner opens everything");
  assert.equal(routesMod.canAccess("owner", "settings"), true, "owner opens settings");
  assert.equal(routesMod.canAccess("ghost", "dash"), false, "unknown role is refused");
});

/* ---------- api.js: naming + conflict machinery ---------- */

test("field mapping round-trips camelCase ↔ snake_case", () => {
  assert.equal(api.toCamel("waiver_status"), "waiverStatus");
  assert.equal(api.toSnake("waiverStatus"), "waiver_status");
  const row = { waiverStatus: "none", paidOn: null, dueDate: "2026-12-05" };
  const back = { waiver_status: "none", paid_on: null, due_date: "2026-12-05" };
  const snaked = api.stripServerFields(row);
  // stripServerFields keeps camelCase keys; toSnakeRow converts them
  const out = {};
  for (const k in snaked) out[api.toSnake(k)] = snaked[k];
  assert.deepEqual(out, back);
});

test("stripServerFields drops server-owned fields, keeps them for settings", () => {
  const rec = { id: "abc", updatedAt: "t1", createdAt: "t0", amount: 5 };
  assert.deepEqual(api.stripServerFields(rec), { amount: 5 });
  assert.deepEqual(api.stripServerFields(rec, true), { id: "abc", amount: 5 });
});

test("conflict: a stale updated_at raises ConflictError and changes nothing", async () => {
  // stub supabase client: PATCH matching nothing must surface as ConflictError
  api.__resetClient();
  globalThis.supabase = { createClient: () => ({
    from: () => {
      const q = {
        update() { return q; },
        eq() { return q; },
        async select() { return { data: [], error: null }; }, // empty = lost the race
      };
      return q;
    },
  }) };
  await assert.rejects(
    () => api.updateRow("rent", { id: "r1", updatedAt: "stale-token", paidAmount: 1 }),
    (err) => err.name === "ConflictError",
    "stale save must raise ConflictError",
  );
});

test("conflict-free update returns the fresh row", async () => {
  const saved = { id: "r1", paid_amount: 7000, waiver_status: "none", updated_at: "t2" };
  api.__resetClient();
  globalThis.supabase = { createClient: () => ({
    from: () => {
      const q = {
        update() { return q; },
        eq() { return q; },
        async select() { return { data: [saved], error: null }; },
      };
      return q;
    },
  }) };
  const out = await api.updateRow("rent", { id: "r1", updatedAt: "t1", paidAmount: 7000 });
  assert.equal(out.paidAmount, 7000);
  assert.equal(out.waiverStatus, "none");
});

test("insert: a camelCase record is posted as snake_case keys (backend rejects camelCase)", async () => {
  // Real backend (PostgREST) answers PGRST204 when the payload carries a
  // column the table does not have — which is what a camelCase key is.
  const saved = { id: "r9", paid_amount: 7000, waiver_status: "none", updated_at: "t2" };
  api.__resetClient();
  let sent = null;
  globalThis.supabase = { createClient: () => ({
    from: () => {
      const q = {
        insert(payload) {
          sent = payload;
          q.camelKeys = Object.keys(payload).filter((k) => /[A-Z]/.test(k));
          return q;
        },
        async select() {
          if (q.camelKeys && q.camelKeys.length) {
            return { data: null, error: { code: "PGRST204", message: `Could not find the '${q.camelKeys[0]}' column of 'rent' in the schema cache` } };
          }
          return { data: [saved], error: null };
        },
      };
      return q;
    },
  }) };
  const out = await api.insertRow("rent", { paidAmount: 7000, waiverStatus: "none" });
  assert.deepEqual(sent, { paid_amount: 7000, waiver_status: "none" }, "payload must be snake_case");
  assert.equal(out.paidAmount, 7000);
  assert.equal(out.waiverStatus, "none");
});

/* ---------- stub-server integration (the D2 dev harness) ---------- */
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

test("stub server: wrong password is rejected", async () => {
  const { proc, port } = await startStub();
  try {
    const base = "http://localhost:" + port;
    const bad = await stubSignIn(base, "owner@pg.test", "nope");
    assert.ok(bad.message, "expected an error message");
    const ok = await stubSignIn(base, "owner@pg.test", "owner1234");
    assert.ok(ok.access_token && ok.refresh_token, "owner sign-in works");
  } finally { proc.kill(); }
});

test("stub server: record_payment writes rent AND receipt; manager cannot decide waivers", async () => {
  const { proc, port } = await startStub();
  try {
    const base = "http://localhost:" + port;
    const owner = (await stubSignIn(base, "owner@pg.test", "owner1234")).access_token;
    const manager = (await stubSignIn(base, "manager@pg.test", "manager1234")).access_token;
    const H = (tok) => ({ "authorization": "Bearer " + tok, "content-type": "application/json" });

    const rentRows = await (await fetch(base + "/rest/v1/rent?select=*&status=eq.partial", { headers: H(owner) })).json();
    assert.ok(rentRows.length > 0, "seed has a partial rent row");
    const target = rentRows[0];
    const beforeReceipts = (await (await fetch(base + "/rest/v1/receipts", { headers: H(owner) })).json()).length;

    const receiptId = await (await fetch(base + "/rest/v1/rpc/record_payment", {
      method: "POST", headers: H(owner),
      body: JSON.stringify({ p_rent_id: target.id, p_amount: 3000, p_method: "UPI", p_paid_on: "2026-12-02", p_note: "test" }),
    })).json();
    assert.ok(typeof receiptId === "string" && receiptId.length > 20, "rpc returns the receipt id");

    const after = await (await fetch(base + "/rest/v1/rent?select=*&id=eq." + target.id, { headers: H(owner) })).json();
    assert.equal(after[0].paid_amount, Number(target.paid_amount) + 3000, "rent row moved");
    const receipts = await (await fetch(base + "/rest/v1/receipts", { headers: H(owner) })).json();
    assert.equal(receipts.length, beforeReceipts + 1, "receipt issued alongside the payment");

    const mgrTry = await fetch(base + "/rest/v1/rpc/approve_waiver", {
      method: "POST", headers: H(manager),
      body: JSON.stringify({ p_rent_id: target.id, p_approved: true, p_reason: "" }),
    });
    assert.equal(mgrTry.status, 403, "manager cannot approve waivers");
  } finally { proc.kill(); }
});

test("stub server: tenant token reads only their own rows", async () => {
  const { proc, port } = await startStub();
  try {
    const base = "http://localhost:" + port;
    const H = { "content-type": "application/json" };
    await fetch(base + "/auth/v1/otp", { method: "POST", headers: H, body: JSON.stringify({ phone: "9876500013" }) });
    const sess = await (await fetch(base + "/auth/v1/verify", { method: "POST", headers: H, body: JSON.stringify({ phone: "9876500013", token: "654321" }) })).json();
    assert.ok(sess.access_token && sess.refresh_token, "tenant OTP sign-in works");
    const tok = "Bearer " + sess.access_token;

    const tenants = await (await fetch(base + "/rest/v1/tenants", { headers: { authorization: tok } })).json();
    assert.equal(tenants.length, 1, "tenant sees exactly one tenant row: themself");
    const others = await (await fetch(base + "/rest/v1/rent", { headers: { authorization: tok } })).json();
    assert.ok(others.length >= 1 && others.every((r) => r.tenant_id === tenants[0].id), "every rent row is their own");
    const audit = await (await fetch(base + "/rest/v1/audit", { headers: { authorization: tok } })).json();
    assert.equal(audit.length, 0, "tenant sees no audit trail");
  } finally { proc.kill(); }
});

test("live-sync conflict end-to-end: stale update matches zero rows (no silent overwrite)", async () => {
  const { proc, port } = await startStub();
  try {
    const base = "http://localhost:" + port;
    const tok = (await stubSignIn(base, "owner@pg.test", "owner1234")).access_token;
    const H = { "authorization": "Bearer " + tok, "content-type": "application/json" };
    const rows = await (await fetch(base + "/rest/v1/rent?select=*&limit=1", { headers: H })).json();
    const row = rows[0];

    // session A saves first with the loaded token
    const first = await fetch(base + "/rest/v1/rent?id=eq." + row.id + "&updated_at=eq." + encodeURIComponent(row.updated_at), {
      method: "PATCH", headers: H, body: JSON.stringify({ paid_amount: 999 }),
    });
    const firstRows = await first.json();
    assert.equal(firstRows.length, 1, "first save lands");

    // session B still holds the old token: zero rows match → conflict, not overwrite
    const second = await fetch(base + "/rest/v1/rent?id=eq." + row.id + "&updated_at=eq." + encodeURIComponent(row.updated_at), {
      method: "PATCH", headers: H, body: JSON.stringify({ paid_amount: 1 }),
    });
    const secondRows = await second.json();
    assert.equal(secondRows.length, 0, "stale save matches nothing");

    const now = await (await fetch(base + "/rest/v1/rent?select=*&id=eq." + row.id, { headers: H })).json();
    assert.equal(now[0].paid_amount, 999, "the losing write did not overwrite the winner");
  } finally { proc.kill(); }
});
