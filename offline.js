/* PG Manager V2 — OD-2 Deliverable B: offline support primitives.
   Three pieces, all deliberately small and testable:

     * write queue (D3) — mutations that failed because the device was offline
       are persisted here in order; on reconnect they replay through the same
       save() path, so conflict handling and error mapping apply unchanged.
     * store snapshots (D4) — after each successful load the app's own store
       (already role-filtered by RLS-authenticated fetches) is persisted to
       localStorage per role. The service worker never caches cross-origin
       Supabase REST responses, so an offline reload renders from this
       snapshot instead of another account's cached API data.
     * update wiring — a controller-change listener so a new deployment
       surfaces an "Update available — Refresh" prompt instead of silently
       swapping the app under the user.

   Classic script (no build toolchain): browser uses the `pgmOffline` global,
   Node tests use module.exports. The queue reads through to localStorage on
   every call — durability across reloads comes free and tests can swap the
   storage shim. */
"use strict";

const QUEUE_KEY = "pgm-write-queue-v1";
const SNAPSHOT_KEY = "pgm-snapshot-";
const LAST_ROLE_KEY = "pgm-last-role";

function backingStore() {
  return (typeof localStorage !== "undefined" && localStorage) ? localStorage : null;
}

/* ---------- write queue (D3) ---------- */

function readQueue() {
  const ls = backingStore();
  if (!ls) return [];
  try {
    const raw = ls.getItem(QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    // A corrupted queue must never block the app: drop it, say so.
    console.warn("Write queue was unreadable — starting an empty queue:", err && err.message);
    try { ls.removeItem(QUEUE_KEY); } catch (_) { /* storage itself is gone; nothing durable to clear */ }
    return [];
  }
}

function writeQueue(ops) {
  const ls = backingStore();
  if (!ls) return;
  try {
    ls.setItem(QUEUE_KEY, JSON.stringify(ops));
  } catch (err) {
    console.warn("Could not persist the write queue:", err && err.message);
  }
}

function enqueueOp(op) {
  const ops = readQueue();
  ops.push(op);
  writeQueue(ops);
  return ops.length;
}

function pendingOps() {
  return readQueue();
}

function queueSize() {
  return readQueue().length;
}

function clearQueue() {
  writeQueue([]);
}

let _replaying = false;
function isReplaying() { return _replaying; }

/**
 * Replay queued mutations in order through `runner(op)` — the caller passes
 * the same save() path user actions use, so replayed writes inherit conflict
 * handling and error mapping.
 *
 *   * runner resolves        → the op is dequeued, replay continues.
 *   * runner rejects offline → replay stops; the op and everything after it
 *     stay queued in order (the connection dropped mid-replay).
 *   * runner rejects otherwise → the op is dropped; the runner's error surface
 *     (conflict modal / denied copy / retry toast) has already reported why.
 *
 * Returns { replayed, remaining }. Concurrent invocations are ignored —
 * reconnect events and poll recovery can both fire; only one replay runs.
 */
async function replayQueue(runner, opts) {
  const classify = (opts && opts.classify) ||
    ((err) => (typeof api !== "undefined" && api && api.classifyError) ? api.classifyError(err) : "unexpected");
  if (_replaying) return { replayed: 0, remaining: queueSize(), busy: true };
  _replaying = true;
  try {
    let replayed = 0;
    let ops = readQueue();
    while (ops.length) {
      const op = ops[0];
      try {
        await runner(op);
        replayed++;
        ops = readQueue().slice(1); // re-read: the runner may itself touch the queue
        writeQueue(ops);
      } catch (err) {
        if (classify(err) === "offline") break; // stay queued, in order
        ops = readQueue().slice(1); // non-offline failure: already reported, drop
        writeQueue(ops);
      }
    }
    return { replayed, remaining: readQueue().length };
  } finally {
    _replaying = false;
  }
}

/* ---------- store snapshots (D4) ---------- */

/* The audit collection is server-owned history and the only unbounded one;
   if storage is tight it is trimmed before the operational data is. */
function snapshotPayload(profile, db) {
  return { savedAt: new Date().toISOString(), profile, db };
}

function persistPayload(key, payload) {
  try {
    localStorage.setItem(key, JSON.stringify(payload));
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Persist the store for one role. Returns true when a snapshot is on disk.
 * On quota pressure the audit history is trimmed first — operational data
 * (tenants, rent, readings) survives even when history does not.
 */
function saveSnapshot(role, profile, db) {
  const ls = backingStore();
  if (!ls || !role) return false;
  const key = SNAPSHOT_KEY + role;
  let payload = snapshotPayload(profile, db);
  if (!persistPayload(key, payload)) {
    const trimmed = Object.assign({}, db, { audit: (db.audit || []).slice(-200) });
    payload = snapshotPayload(profile, trimmed);
    if (!persistPayload(key, payload)) {
      console.warn("Offline snapshot could not be stored (storage full) — offline reload will show the login screen.");
      return false;
    }
  }
  try { ls.setItem(LAST_ROLE_KEY, role); } catch (err) { console.warn("Could not record the last signed-in role:", err && err.message); }
  return true;
}

/**
 * Load the snapshot for a role — or, with no argument, for the last role
 * that saved one (the offline-reload path has no profile to ask yet).
 */
function loadSnapshot(role) {
  const ls = backingStore();
  if (!ls) return null;
  const key = role || ls.getItem(LAST_ROLE_KEY);
  if (!key) return null;
  try {
    const raw = ls.getItem(SNAPSHOT_KEY + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && parsed.db && parsed.profile) ? parsed : null;
  } catch (err) {
    console.warn("Offline snapshot was unreadable — starting fresh:", err && err.message);
    return null;
  }
}

/* ---------- update prompt wiring ---------- */

/**
 * Listen for controller change so a new deployment prompts instead of
 * silently activating (the worker already skipWaiting()s). The very first
 * activation also fires controllerchange — it is not an update, so the
 * prompt fires only when a controller existed before the change.
 */
function watchForServiceWorker(serviceWorker, opts) {
  if (!serviceWorker || typeof serviceWorker.addEventListener !== "function") return;
  let hadController = !!serviceWorker.controller;
  serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && opts && typeof opts.onUpdate === "function") opts.onUpdate();
    hadController = true;
  });
}

/* Single browser-global surface; Node tests import the same object. */
const pgmOffline = {
  enqueueOp, pendingOps, queueSize, clearQueue, replayQueue, isReplaying,
  saveSnapshot, loadSnapshot, watchForServiceWorker,
  /* test hooks: swap storage and the clock's stamp for assertions */
  __setStorage: (s) => { globalThis.localStorage = s; },
};
if (typeof module !== "undefined" && module.exports) module.exports = pgmOffline;
