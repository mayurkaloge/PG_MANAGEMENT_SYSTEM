/* PG Manager V2 — OD-3 D1 acceptance tests (node --test, no dependencies).
   Covers the spec's D1 criteria the SQL harness cannot see — the client-side
   biometric exclusion (locked decision, "absolute"):
     * export/import collections: no face-profile tables in COLLECTION_TABLE
     * blankDB / localStorage snapshot shape: no biometric collection
     * the export (exportJSON) and snapshot payloads cannot contain biometrics
     * the offline queue registry cannot carry biometric tables
   Run: node --test test/d1-schema.test.mjs (also part of npm run check) */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* the same browser shims offline.test.mjs uses before importing the modules */
function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}
globalThis.localStorage = fakeStorage();
globalThis.window = globalThis;
globalThis.h = (html) => ({ html, appendChild() {}, addEventListener() {}, querySelector: () => null });
globalThis.toast = () => {};
globalThis.infoModal = () => {};
globalThis.closeModal = () => {};
globalThis.render = () => {};
let signedInFlag = false;
globalThis.setSignedIn = (v) => { signedInFlag = !!v; };

const api = (await import(path.join(ROOT, "api.js"))).default;
globalThis.api = api;
const store = (await import(path.join(ROOT, "store.js"))).default;
assert.ok(typeof store.blankDB === "function", "store.js must expose blankDB for tests");

/* the locked decision bans these from every exported surface */
const BANNED = ["tenant_face_profiles", "face-reference"];

test("export collections: no biometric table is exportable or queued", () => {
  const tables = Object.values(api.COLLECTION_TABLE);
  for (const banned of BANNED) {
    assert.ok(!tables.includes(banned), `COLLECTION_TABLE must not carry ${banned}`);
  }
});

test("blankDB shape: no biometric collection exists in the db cache", () => {
  const db = store.blankDB();
  for (const banned of BANNED) {
    assert.ok(!(banned in db), `blankDB must not carry a ${banned} collection`);
  }
});

test("exportJSON payload: a blank export cannot contain biometric keys", () => {
  /* exportJSON stringifies the db cache; the cache shape is blankDB's —
     a biometric key in either leaks into every backup download */
  const exported = JSON.stringify(store.blankDB());
  for (const banned of BANNED) {
    assert.ok(!exported.includes(banned), `a blank export must not contain ${banned}`);
  }
});

test("snapshot payload: the persisted localStorage shape excludes biometrics", () => {
  /* saveSnapshot persists {profile, db}; the db half is blankDB's shape —
     asserted above. This pins the snapshot payload contract at the source:
     pgmOffline.saveSnapshot must never see a db carrying a biometric key. */
  const src = readFileSync(path.join(ROOT, "offline.js"), "utf8");
  for (const banned of BANNED) {
    assert.ok(!src.includes(banned), `offline.js snapshot layer must never reference ${banned}`);
  }
});

test("api.js: the offline queue registry never references the face table", () => {
  const src = readFileSync(path.join(ROOT, "api.js"), "utf8");
  assert.ok(!src.includes("tenant_face_profiles"),
    "api.js must never reference tenant_face_profiles");
});
