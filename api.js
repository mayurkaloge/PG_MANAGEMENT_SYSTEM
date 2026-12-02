/* PG Manager V2 — D2: transport layer over Supabase (supabase-js).
   Everything the app knows about the server lives here:
     * auth — password sign-in for staff, phone OTP for tenants
     * data — per-row selects/inserts/updates/deletes (never a whole-blob write)
     * optimistic concurrency — every update carries the loaded updated_at, so
       a stale save is rejected instead of silently overwriting
     * rpc — the audited money paths from D1 (record_payment, approve_waiver)
     * live sync — poll for changes made by other sessions
   Requires the supabase-js UMD bundle and config.js to be loaded first. */
"use strict";

/* ---------- config ---------- */
function pgmConfig() {
  const cfg = (window.PGM_CONFIG || {});
  return {
    supabaseUrl: localStorage.getItem("pgm-supabase-url") || cfg.supabaseUrl || "",
    supabaseAnonKey: localStorage.getItem("pgm-supabase-anon-key") || cfg.supabaseAnonKey || "",
  };
}
function pgmConfigured() {
  const c = pgmConfig();
  return !!(c.supabaseUrl && c.supabaseAnonKey);
}

let _client = null;
function sb() {
  if (!_client) {
    const c = pgmConfig();
    _client = supabase.createClient(c.supabaseUrl, c.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
  }
  return _client;
}

/* ---------- naming: server is snake_case, the app is camelCase ---------- */
function toCamel(s) { return s.replace(/_([a-z])/g, (m, c) => c.toUpperCase()); }
function toSnake(s) { return s.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase()); }
function mapRows(rows) { return rows.map((r) => { const o = {}; for (const k in r) o[toCamel(k)] = r[k]; return o; }); }
function mapRow(r) { return mapRows([r])[0]; }
function stripServerFields(rec, keepId) {
  // id is server-generated (uuid); updated_at is trigger-owned; created_at too.
  // Exception: the settings singleton carries a real integer id.
  const o = {};
  for (const k in rec) {
    if (k === "updatedAt" || k === "createdAt" || (k === "id" && !keepId)) continue;
    o[k] = rec[k];
  }
  return o;
}
function toSnakeRow(rec) {
  const o = {};
  for (const k in rec) o[toSnake(k)] = rec[k];
  return o;
}

/* Postgres tables behind each of the app's camelCase collections. */
const COLLECTION_TABLE = {
  properties: "properties", rooms: "rooms", beds: "beds", tenants: "tenants",
  bookings: "bookings", agreements: "agreements", rent: "rent", receipts: "receipts",
  readings: "readings", charges: "charges", mealsMenu: "meals_menu",
  mealBookings: "meal_bookings", mealPasses: "meal_passes", complaints: "complaints",
  staff: "staff", attendance: "attendance", payrolls: "payrolls", expenses: "expenses",
  audit: "audit", settings: "settings",
};
/* settings is a singleton row, not a list; it is loaded separately. */
const LIST_COLLECTIONS = Object.keys(COLLECTION_TABLE).filter((c) => c !== "settings");

/* ---------- errors ---------- */
function ConflictError(message) { this.name = "ConflictError"; this.message = message || "This record changed elsewhere. Reload to see the latest before saving."; }
ConflictError.prototype = Object.create(Error.prototype);
function AuthError(message) { this.name = "AuthError"; this.message = message || "Sign-in failed."; }
AuthError.prototype = Object.create(Error.prototype);

/* ---------- auth ---------- */
async function getSession() {
  const { data, error } = await sb().auth.getSession();
  if (error) throw error;
  return data.session;
}
async function signInPassword(email, password) {
  const { data, error } = await sb().auth.signInWithPassword({ email, password });
  if (error) throw new AuthError(error.message);
  return data.session;
}
async function signInOtp(phone) {
  const { error } = await sb().auth.signInWithOtp({ phone });
  if (error) throw new AuthError(error.message);
}
async function verifyOtp(phone, token) {
  const { data, error } = await sb().auth.verifyOtp({ phone, token, type: "sms" });
  if (error) throw new AuthError(error.message);
  return data.session;
}
async function signOut() {
  await sb().auth.signOut();
  _profile = null;
}

let _profile = null;
/* The profile row decides the role (spec: the database, not the UI, is the
   enforcement point — this fetch only aims the UI at the right dashboard). */
async function fetchProfile() {
  const session = await getSession();
  if (!session) return null;
  const { data, error } = await sb().from("profiles")
    .select("user_id, role, phone, tenant_id, property_ids")
    .eq("user_id", session.user.id)
    .maybeSingle();
  if (error) throw error;
  _profile = data ? { userId: data.user_id, role: data.role, phone: data.phone, tenantId: data.tenant_id, propertyIds: data.property_ids || [] } : null;
  return _profile;
}
function cachedProfile() { return _profile; }

/* ---------- data ---------- */
async function fetchCollection(collection) {
  const table = COLLECTION_TABLE[collection];
  let q = sb().from(table).select("*");
  if (collection === "audit") q = q.order("seq", { ascending: true });
  const { data, error } = await q;
  if (error) throw error;
  return mapRows(data || []);
}

/* Loads every collection plus the settings singleton. Small single-PG data
   volumes make a full load per refresh reasonable; per-row writes keep it so. */
async function fetchAll() {
  const out = { settings: null };
  const promises = LIST_COLLECTIONS.map((c) => fetchCollection(c).then((rows) => { out[c] = rows; }));
  promises.push(
    sb().from("settings").select("*").eq("id", 1).maybeSingle()
      .then(({ data, error }) => { if (error) throw error; out.settings = data ? mapRow(data) : null; })
  );
  await Promise.all(promises);
  return out;
}

async function insertRow(collection, record) {
  const table = COLLECTION_TABLE[collection];
  const { data, error } = await sb().from(table)
    .insert(stripServerFields(record))
    .select();
  if (error) throw error;
  if (!data || !data.length) throw new Error("Server accepted the insert but returned no row.");
  return mapRow(data[0]);
}

/* Optimistic concurrency: the WHERE clause pins the row's updated_at to the
   value this session loaded. PostgREST answers 200 with zero rows when another
   session got there first — that is a conflict, never a silent overwrite. */
async function updateRow(collection, record) {
  const table = COLLECTION_TABLE[collection];
  let q = sb().from(table).update(toSnakeRow(stripServerFields(record))).eq("id", record.id);
  if (record.updatedAt) q = q.eq("updated_at", record.updatedAt);
  const { data, error } = await q.select();
  if (error) throw error;
  if (record.updatedAt && (!data || !data.length)) throw new ConflictError();
  if (data && data.length) return mapRow(data[0]);
  return null; // table without updated_at (none after migration 00005)
}

async function deleteRow(collection, id) {
  const table = COLLECTION_TABLE[collection];
  const { error } = await sb().from(table).delete().eq("id", id);
  if (error) throw error;
}

/* Back-compat shim for tables that never carried updated_at semantics in the
   MVP store (kept for tests that patch without a token). */
async function updateRowUnchecked(collection, record) {
  const table = COLLECTION_TABLE[collection];
  const { data, error } = await sb().from(table).update(toSnakeRow(stripServerFields(record))).eq("id", record.id).select();
  if (error) throw error;
  return data && data.length ? mapRow(data[0]) : null;
}

/* Settings singleton (id = 1): update, or insert when the project is fresh. */
async function saveSettingsRow(rec) {
  const payload = toSnakeRow(stripServerFields(rec, true));
  let { data, error } = await sb().from("settings").update(payload).eq("id", 1).select();
  if (error) throw error;
  if (data && data.length) return mapRow(data[0]);
  ({ data, error } = await sb().from("settings").insert(payload).select());
  if (error) throw error;
  return mapRow(data[0]);
}

async function rpc(fn, args) {
  const { data, error } = await sb().rpc(fn, args);
  if (error) throw error;
  return data;
}

/* ---------- D4 meter-photo evidence ---------- */
/* A short-lived signed URL for a meter photo in the private meter-photos
   bucket — the reviewer's browser fetches it directly; the photo itself is
   never public and the URL expires with the review session's need. */
async function photoUrl(path) {
  const { data, error } = await sb().storage.from("meter-photos").createSignedUrl(path, 600);
  if (error) throw error;
  return data.signedUrl;
}

/* ---------- live sync (poll) ---------- */
let _syncTimer = null;
let _lastSnapshot = "";

function snapshotOf(data) { return JSON.stringify(data); }

/* Poll for changes made by other sessions and hand the freshest data to
   onRefresh. The caller decides whether to re-render (e.g. skip when a form
   modal is open — unsaved work is protected by the conflict token anyway). */
function startSync(onRefresh, intervalMs) {
  stopSync();
  _lastSnapshot = "";
  _syncTimer = setInterval(async () => {
    try {
      const data = await fetchAll();
      const snap = snapshotOf(data);
      if (snap !== _lastSnapshot) {
        const first = _lastSnapshot === "";
        _lastSnapshot = snap;
        onRefresh(data, { first });
      }
    } catch (err) {
      console.error("live sync poll failed:", err.message);
    }
  }, intervalMs || 5000);
}
function stopSync() {
  if (_syncTimer) { clearInterval(_syncTimer); _syncTimer = null; }
}
/* Bump the snapshot after this session's own writes so the poll doesn't
   mistake them for foreign changes and re-render under the user's cursor. */
function markSynced(data) { _lastSnapshot = snapshotOf(data); }

/* Single browser-global surface (classic scripts, no build toolchain) — the
   same object Node tests require. */
const api = {
  toCamel, toSnake, mapRows, mapRow, stripServerFields, COLLECTION_TABLE, LIST_COLLECTIONS,
  ConflictError, AuthError, pgmConfig, pgmConfigured,
  getSession, signInPassword, signInOtp, verifyOtp, signOut, fetchProfile, cachedProfile,
  fetchCollection, fetchAll, insertRow, updateRow, updateRowUnchecked, deleteRow, rpc, saveSettingsRow,
  photoUrl,
  startSync, stopSync, markSynced,
  /* test hook: drop the cached client so a test can inject a fresh stub */
  __resetClient: () => { _client = null; },
};
if (typeof module !== "undefined" && module.exports) module.exports = api;
