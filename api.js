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

/* Postgres tables behind each of the app's camelCase collections. The two
   camera-event collections (OD-3) are fetched on demand by the camera view —
   not at boot (see BOOT_EXCLUDED) — so snapshots and exports stay lean and
   the boot payload never grows with the event log. Face profiles are
   deliberately NOT here: matching runs inside the match_face RPC (below),
   so the table name never crosses this file and embeddings never leave the
   database (the biometric-exclusion locked decision). */
const COLLECTION_TABLE = {
  properties: "properties", rooms: "rooms", beds: "beds", tenants: "tenants",
  bookings: "bookings", agreements: "agreements", rent: "rent", receipts: "receipts",
  readings: "readings", charges: "charges", mealsMenu: "meals_menu",
  mealBookings: "meal_bookings", mealPasses: "meal_passes", complaints: "complaints",
  staff: "staff", attendance: "attendance", payrolls: "payrolls", expenses: "expenses",
  audit: "audit", settings: "settings",
  attendanceEvents: "attendance_events", headcountEvents: "headcount_events",
  tenantDocuments: "tenant_documents",
};
/* Collections added by later migrations: a project that has not run the
   migration yet loads them as empty instead of failing the whole boot. */
const OPTIONAL_COLLECTIONS = new Set(["tenantDocuments"]);
/* settings is a singleton row, not a list; it is loaded separately. */
const BOOT_EXCLUDED = new Set(["attendanceEvents", "headcountEvents"]);
const LIST_COLLECTIONS = Object.keys(COLLECTION_TABLE)
  .filter((c) => c !== "settings" && !BOOT_EXCLUDED.has(c));

/* ---------- errors ---------- */
function ConflictError(message) { this.name = "ConflictError"; this.message = message || "This record changed elsewhere. Reload to see the latest before saving."; }
ConflictError.prototype = Object.create(Error.prototype);
function AuthError(message) { this.name = "AuthError"; this.message = message || "Sign-in failed."; }
AuthError.prototype = Object.create(Error.prototype);

/* ---------- error classification (OD-2 Deliverable A) ---------- */
/* One classifier for every failed mutation, consumed by the save() choke point
   in store.js so failure copy is decided in exactly one place. Kinds:
     offline    — the request never reached the server (fetch/network failure)
     conflict   — stale updated_at; the caller keeps the ConflictError modal
     denied     — Postgres/PostgREST refused this role (42501, PGRST auth codes)
     unexpected — everything else; shown with a short code and a Retry button */
function classifyError(err) {
  const name = (err && err.name) || "";
  const code = err && err.code ? String(err.code) : "";
  const msg = String((err && err.message) || "");
  if (name === "ConflictError") return "conflict";
  if (name === "AuthError") return "denied";
  if (code === "42501" || code === "28P01" || /^PGRST30[0-9]$/.test(code)) return "denied";
  if (/row-level security|permission denied|insufficient privilege|not permitted|only the owner/i.test(msg)) return "denied";
  if (name === "TypeError" || name === "AuthRetryableFetchError" ||
      /failed to fetch|fetch failed|networkerror|network error|load failed|offline/i.test(msg)) return "offline";
  return "unexpected";
}

function shortErrorCode(err) {
  if (err && err.code) return String(err.code).slice(0, 12);
  if (err && err.status) return "HTTP " + err.status;
  return "unknown";
}

/* Plain-language copy per class, per the OD-2 spec. `retry` marks the classes
   where offering a Retry button can safely re-run the same save. Offline's
   retry belongs to the offline write queue, not to this toast. */
function describeSaveError(err, role) {
  const kind = classifyError(err);
  if (kind === "offline") return { kind, message: "You're offline — we'll retry.", retry: false };
  if (kind === "denied") {
    return {
      kind,
      message: role ? "Your " + role + " doesn't have permission for this action."
                    : "Your account doesn't have permission for this action.",
      retry: false,
    };
  }
  if (kind === "conflict") {
    return { kind, message: (err && err.message) || "This record changed elsewhere.", retry: false };
  }
  const summary = String((err && err.message) || "Unexpected error").slice(0, 120);
  return {
    kind,
    message: "Could not save — " + summary + " (code " + shortErrorCode(err) + "). Your change was not applied.",
    retry: true,
  };
}

/* ---------- connection status (OD-2 Deliverable A) ---------- */
/* The live-sync poll is the app's heartbeat: when it starts failing the user
   must see it (connection banner), not find it in the console. Listeners fire
   only on state change so the banner never flickers on every failed tick. */
let _connListeners = [];
let _connOk = null;
function onConnectionChange(fn) { _connListeners.push(fn); }
function notifyConnection(ok) {
  if (_connOk === ok) return;
  _connOk = ok;
  _connListeners.forEach((fn) => fn(ok));
}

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
    .select("*") // "*" so a newer column (name, active) never breaks sign-in
    .eq("user_id", session.user.id)
    .maybeSingle();
  if (error) throw error;
  _profile = data ? { userId: data.user_id, role: data.role, phone: data.phone, tenantId: data.tenant_id, propertyIds: data.property_ids || [],
    name: data.name || "", active: data.active !== false, email: session.user.email || "" } : null;
  return _profile;
}
function cachedProfile() { return _profile; }
/* Offline restore (OD-2 PR 2): re-arm the last saved profile when the app
   boots from a snapshot and cannot fetch the profile row from the server. */
function restoreProfile(p) { _profile = p; }

/* ---------- data ---------- */
async function fetchCollection(collection) {
  const table = COLLECTION_TABLE[collection];
  let q = sb().from(table).select("*");
  if (collection === "audit") q = q.order("seq", { ascending: true });
  const { data, error } = await q;
  if (error) {
    if (OPTIONAL_COLLECTIONS.has(collection) && /PGRST205|42P01|does not exist|schema cache/i.test(String(error.code || "") + " " + String(error.message || ""))) return [];
    throw error;
  }
  return mapRows(data || []);
}

/* Loads every collection plus the settings singleton. Small single-PG data
   volumes make a full load per refresh reasonable; per-row writes keep it so. */
async function fetchAll() {
  const out = { settings: null };
  /* every job is its own async fn so a sync throw (e.g. an unconfigured client)
     becomes a rejection Promise.all collects — never an orphaned rejection */
  const jobs = LIST_COLLECTIONS.map((c) => (async () => { out[c] = await fetchCollection(c); })());
  jobs.push((async () => {
    const { data, error } = await sb().from("settings").select("*").eq("id", 1).maybeSingle();
    if (error) throw error;
    out.settings = data ? mapRow(data) : null;
  })());
  await Promise.all(jobs);
  return out;
}

async function insertRow(collection, record) {
  const table = COLLECTION_TABLE[collection];
  const { data, error } = await sb().from(table)
    .insert(toSnakeRow(stripServerFields(record)))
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

/* ---------- OD-5: camera alert rules (owner settings card) ---------- */
/* alert_rules is deliberately NOT in COLLECTION_TABLE: it is not a list
   collection, it is one row per property fetched and PATCHed on demand —
   the same on-demand shape the camera-event collections use. RLS already
   scopes reads/writes to staff of the property; the audit trigger on the
   table records every change with the actor's identity. */
async function fetchAlertRule(propertyId) {
  const { data, error } = await sb().from("alert_rules").select("*")
    .eq("property_id", propertyId).maybeSingle();
  if (error) throw error;
  return data ? mapRow(data) : null;
}

/* PATCH the rule row; creates it on first save (00010 defaults the rest:
   flags false, quiet hours 22:00–06:00, threshold 0). Optimistic
   concurrency via updated_at, same as updateRow. */
async function saveAlertRule(propertyId, patch) {
  const payload = toSnakeRow(stripServerFields(patch));
  const existing = await fetchAlertRule(propertyId);
  if (!existing) {
    const { data, error } = await sb().from("alert_rules")
      .insert(Object.assign({ property_id: propertyId }, payload)).select();
    if (error) throw error;
    return mapRow(data[0]);
  }
  let q = sb().from("alert_rules").update(payload).eq("id", existing.id);
  if (existing.updatedAt) q = q.eq("updated_at", existing.updatedAt);
  const { data, error } = await q.select();
  if (error) throw error;
  if (!data || !data.length) throw new ConflictError();
  return mapRow(data[0]);
}

async function rpc(fn, args) {
  const { data, error } = await sb().rpc(fn, args);
  if (error) throw error;
  return data;
}

/* ---------- managers: the owner invites, the manager joins by link ---------- */
async function staffList() { return mapRows(await rpc("staff_list", {})); }
async function createStaffInvite(name, phone, propertyIds) {
  return mapRow(await rpc("create_staff_invite", { p_name: name, p_phone: phone, p_property_ids: propertyIds }));
}
async function staffInvites() {
  const { data, error } = await sb().from("staff_invites").select("*")
    .is("used_at", null).is("cancelled_at", null).gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false });
  if (error) throw error;
  return mapRows(data);
}
async function cancelStaffInvite(id) {
  const { error } = await sb().from("staff_invites").update({ cancelled_at: new Date().toISOString() }).eq("id", id);
  if (error) throw error;
}
async function updateManager(userId, patch) {
  const { data, error } = await sb().from("profiles").update(toSnake(patch)).eq("user_id", userId).select();
  if (error) throw error;
  if (!data || !data.length) throw new Error("Could not save. Is this still a manager?");
}
async function inviteInfo(code) {
  const data = await rpc("invite_info", { p_code: code });
  return data && data.length ? mapRow(data[0]) : null;
}
/* Sign-up carries the invite code; the database makes the manager profile and
   confirms the email (the owner vouched), so the password works at once. */
async function joinWithInvite(code, email, password) {
  const { error } = await sb().auth.signUp({ email, password, options: { data: { invite: code } } });
  if (error) throw new AuthError(error.message);
  return signInPassword(email, password);
}

/* ---------- D4 meter-photo evidence ---------- */
/* A short-lived signed URL for a private-bucket object — the reviewer's
   browser fetches it directly; the object itself is never public and the URL
   expires with the review session's need. Defaults to the meter-photos
   bucket; the OD-3 camera view passes "face-reference" for thumbnails. */
async function photoUrl(path, bucket) {
  const { data, error } = await sb().storage.from(bucket || "meter-photos").createSignedUrl(path, 600);
  if (error) throw error;
  return data.signedUrl;
}

/* ---------- OD-3 D2/D3: face matching through the match_face RPC ---------- */
/* Matching runs inside the match_face security-definer RPC (exact cosine over
   consenting, unrevoked profiles). This file deliberately never names the
   face-profile table and embeddings never leave the database — a stronger
   guarantee than holding them in page memory (the biometric-exclusion
   locked decision, asserted in test/d1-schema.test.mjs). Zero rows back
   means no match, a normal outcome the UI shows an unmatched card for —
   never an error. */
async function matchFace(descriptor, threshold) {
  const { data, error } = await sb().rpc("match_face", {
    p_embedding: descriptor,
    p_threshold: threshold == null ? 0.6 : threshold,
  });
  if (error) throw error;
  const row = (data || [])[0];
  return row ? { tenantId: row.tenant_id, score: row.match_score, photoPath: row.reference_photo_path } : null;
}

/* The one reference photo per consenting tenant, uploaded at enrollment
   into the private face-reference bucket at {tenant_id}/{ts}.jpg. */
async function uploadFaceReference(tenantId, blob) {
  const path = tenantId + "/" + Date.now() + ".jpg";
  const { error } = await sb().storage.from("face-reference").upload(path, blob, {
    contentType: "image/jpeg", upsert: false,
  });
  if (error) throw error;
  return path;
}

/* ---------- tenant profile documents (00012) ----------
   Files live in the private tenant-docs bucket under {tenant_id}/; the row in
   tenant_documents records kind, name and (server-stamped) uploader. */
async function uploadTenantDoc(tenantId, blob, meta) {
  const ext = (meta.mimeType === "application/pdf") ? "pdf" : (meta.mimeType === "image/png" ? "png" : "jpg");
  const path = tenantId + "/" + meta.kind + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7) + "." + ext;
  const { error } = await sb().storage.from("tenant-docs").upload(path, blob, { contentType: meta.mimeType, upsert: false });
  if (error) throw error;
  return insertRow("tenantDocuments", {
    tenantId, kind: meta.kind, path, fileName: meta.fileName || "", mimeType: meta.mimeType,
    sizeBytes: blob.size || 0, note: meta.note || "",
  });
}
/* Meter photo → private meter-photos bucket. Path starts with the room id
   (a uuid, never a tenant's), so tenant read rules never match it. */
async function uploadMeterPhoto(roomId, month, blob) {
  const path = roomId + "/" + month + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7) + ".jpg";
  const { error } = await sb().storage.from("meter-photos").upload(path, blob, { contentType: blob.type || "image/jpeg", upsert: false });
  if (error) throw error;
  return path;
}
/* Aadhaar Secure QR scan text, one row per tenant, fetched on demand. */
async function saveAadhaarQr(tenantId, payload, referenceId) {
  const { error } = await sb().from("tenant_aadhaar_qr")
    .upsert({ tenant_id: tenantId, payload, reference_id: referenceId || "" }, { onConflict: "tenant_id" });
  if (error) throw error;
}
async function fetchAadhaarQr(tenantId) {
  const { data, error } = await sb().from("tenant_aadhaar_qr").select("payload, reference_id, scanned_by, scanned_at").eq("tenant_id", tenantId).maybeSingle();
  if (error) throw error;
  return data ? mapRow(data) : null;
}
const _signed = {};
async function docUrl(path) {
  const hit = _signed[path];
  if (hit && hit.until > Date.now()) return hit.url;
  const { data, error } = await sb().storage.from("tenant-docs").createSignedUrl(path, 900);
  if (error) throw error;
  _signed[path] = { url: data.signedUrl, until: Date.now() + 800000 };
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
      notifyConnection(true);
    } catch (err) {
      console.error("live sync poll failed:", err.message);
      notifyConnection(false);
    }
  }, intervalMs || 5000);
  if (_syncTimer.unref) _syncTimer.unref(); // Node tests: never hold the process open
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
  getSession, signInPassword, signInOtp, verifyOtp, signOut, fetchProfile, cachedProfile, restoreProfile,
  fetchCollection, fetchAll, insertRow, updateRow, updateRowUnchecked, deleteRow, rpc, saveSettingsRow,
  fetchAlertRule, saveAlertRule,
  photoUrl, matchFace, uploadFaceReference, uploadTenantDoc, uploadMeterPhoto, docUrl, saveAadhaarQr, fetchAadhaarQr,
  startSync, stopSync, markSynced, onConnectionChange,
  staffList, createStaffInvite, staffInvites, cancelStaffInvite, updateManager, inviteInfo, joinWithInvite,
  classifyError, describeSaveError,
  /* test hook: drop the cached client so a test can inject a fresh stub */
  __resetClient: () => { _client = null; },
  /* test hook: pin a profile so error copy can be asserted without sign-in */
  __setProfile: (p) => { _profile = p; },
};
if (typeof module !== "undefined" && module.exports) module.exports = api;
