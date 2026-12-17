/* PG Manager V2 — data layer.
   The MVP kept everything in one localStorage blob read-modify-written on every
   mutation (pgm-db-v1); two devices overwrote each other silently. D2 moves the
   truth to the shared Supabase Postgres (D1 schema + RLS):
     * `db` is an in-memory cache shaped exactly like the MVP's blob, so the
       MVP's views and domain helpers work unchanged.
     * every mutation is a per-row server write (api.js) with the row's
       loaded updated_at as a concurrency token — a stale save is rejected,
       never silently overwritten.
     * audit is written by server triggers with the real actor's id; the client
       never writes audit rows.
     * payments and waiver approvals run through the D1 audited RPCs.
   `startLiveSync` polls for other sessions' changes and re-renders. */
"use strict";

/* ---------- helpers ---------- */
function uid(prefix) {
  // Local-only ids for optimistic rendering before the server assigns a uuid.
  return "tmp_" + prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function todayISO() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function nowISO() {
  return new Date().toISOString();
}
function monthKey(d) {
  // accepts a Date, a "YYYY-MM-DD" string, or nothing (today)
  const dt = d instanceof Date ? d : (d ? new Date(d + "T00:00:00") : new Date());
  return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0");
}
function thisMonth() {
  return monthKey();
}
function fmtMonth(mk) {
  if (!mk) return "—";
  const [y, m] = mk.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}
function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso.length === 10 ? iso + "T00:00:00" : iso);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}
function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function fmtINR(n) {
  const num = Number(n) || 0;
  return "₹" + num.toLocaleString("en-IN", { maximumFractionDigits: 0 });
}
function daysBetween(isoA, isoB) {
  return Math.round((new Date(isoB + "T00:00:00") - new Date(isoA + "T00:00:00")) / 86400000);
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* ---------- db (in-memory cache of the server) ---------- */
let db = null;

function blankDB() {
  return {
    version: 2,
    settings: {
      pgName: "My PG",
      ownerName: "",
      ownerVpa: "", // UPI VPA, e.g. name@upi — rent is paid straight to the owner
      elecRate: 10, // ₹ per unit
      mealPrice: 0, // per-plate price for guest passes
    },
    properties: [],
    rooms: [],
    beds: [],
    tenants: [],
    bookings: [],
    agreements: [],
    rent: [],
    receipts: [],
    readings: [],
    charges: [],
    mealsMenu: [],
    mealBookings: [],
    mealPasses: [],
    complaints: [],
    staff: [],
    attendance: [],
    payrolls: [],
    expenses: [],
    audit: [],
    /* OD-3 camera events — JSON only, filled by the camera view's on-demand
       fetch, never by boot; frames and embeddings can never land here. */
    attendanceEvents: [],
    headcountEvents: [],
    tenantDocuments: [],
  };
}

/* The logged-in profile decides what this session reaches; the database's RLS
   is the real enforcement (boundary invariant), this only aims the UI. */
function currentProfile() { return api.cachedProfile(); }
function myTenantId() {
  const p = currentProfile();
  return p && p.role === "tenant" ? p.tenantId : null;
}

/* Standard failure surface for a save the server refused: the classifier maps
   the error once, here, to readable copy — never a raw Postgres/PostgREST
   message — plus a resync so the cache cannot drift from the server. */
function saveError(err, retrySave) {
  console.error("Save failed:", err);
  if (err && err.name === "ConflictError") { conflictPrompt(); return; }
  const d = api.describeSaveError(err, (currentProfile() || {}).role);
  if (d.retry && typeof retrySave === "function") {
    toast(d.message, { label: "Retry", onClick: retrySave });
  } else {
    toast(d.message); // offline's automatic retry belongs to the write queue (OD-2 PR 2)
  }
  refreshFromServer();
}

/* ---------- offline mode (OD-2 Deliverable B) ---------- */
/* Offline render (D4): when the network is down but a snapshot of this role's
   store exists, the app signs the user in against the snapshot instead of
   dying at the login screen — data carries an as-of banner, never a silent
   stale read. The queue (D3) holds writes made offline; onBackOnline replays
   them through save(), which reuses conflict handling and error mapping. */
let offlineMode = false;

function showOfflineBanner(savedAt) {
  const el = document.getElementById("offlinebanner");
  if (!el) return;
  const when = savedAt ? new Date(savedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "";
  el.textContent = "You're offline — showing data as of " + when + ". Changes you make will sync when you're back online.";
  el.hidden = false;
}
function hideOfflineBanner() {
  const el = document.getElementById("offlinebanner");
  if (el) el.hidden = true;
}

function isOfflineMode() { return offlineMode; }

/* Restore the last snapshot when a signed-in reload cannot reach the server.
   Returns true when the app is now rendering from the snapshot. */
function tryOfflineRestore() {
  if (typeof pgmOffline === "undefined") return false;
  const snap = pgmOffline.loadSnapshot();
  if (!snap) return false;
  db = Object.assign(blankDB(), snap.db);
  if (!db.settings) db.settings = blankDB().settings;
  api.restoreProfile(snap.profile);
  offlineMode = true;
  if (typeof setSignedIn === "function") setSignedIn(true);
  showOfflineBanner(snap.savedAt);
  render();
  /* The poll is the recovery probe: it keeps failing quietly while the
     network is down, and its first success fires onConnectionChange(true) —
     which leaves offline mode and replays the queue. Without it, an offline
     restore entered from a dead server would never come back. */
  startLiveSync();
  return true;
}

/* Persist the current store for the signed-in role after each successful
   server load — the snapshot an offline reload later renders from. */
function saveSnapshotFromDB() {
  if (typeof pgmOffline === "undefined") return;
  const p = api.cachedProfile();
  if (p) pgmOffline.saveSnapshot(p.role, p, db);
}

/* Replay queued mutations through save() — the same commit path user actions
   take, so replayed writes inherit conflict handling and error mapping. */
function replayWriteQueue() {
  if (typeof pgmOffline === "undefined" || !pgmOffline.queueSize()) return Promise.resolve({ replayed: 0, remaining: 0 });
  return pgmOffline.replayQueue(replayOne)
    .then((res) => {
      if (res.replayed && res.remaining) toast(res.replayed + " of " + (res.replayed + res.remaining) + " queued changes synced — the rest will retry when online.");
      else if (res.replayed) toast("Queued changes synced.");
      return res;
    });
}

/* Reconnect: leave offline mode, pull fresh data, and flush what was queued. */
function onBackOnline() {
  hideOfflineBanner();
  offlineMode = false;
  if (!api.cachedProfile()) return;
  refreshFromServer().then(() => startLiveSync());
  replayWriteQueue();
}

async function loadFromServer() {
  const data = await api.fetchAll();
  db = Object.assign(blankDB(), data);
  if (!db.settings) db.settings = blankDB().settings;
  saveSnapshotFromDB();
}

async function refreshFromServer() {
  try {
    const data = await api.fetchAll();
    Object.assign(db, data);
    if (!db.settings) db.settings = blankDB().settings;
    api.markSynced(db);
    saveSnapshotFromDB();
    // never re-render under an open form — unsaved work stays on screen
    if (!document.querySelector(".overlay")) render();
  } catch (err) {
    console.error("Refresh failed:", err);
    toast("Lost contact with the server — retrying.");
  }
}

function startLiveSync() {
  /* Sync-poll failures surface as a quiet banner (index.html #connbanner),
     not console-only — the poll is this session's heartbeat. */
  api.onConnectionChange((ok) => {
    const el = document.getElementById("connbanner");
    if (el) el.hidden = !!ok || offlineMode; // offline mode carries its own banner
    if (ok) {
      hideOfflineBanner();
      offlineMode = false;
      replayWriteQueue();
    }
  });
  api.startSync((data, meta) => {
    Object.assign(db, data);
    if (!db.settings) db.settings = blankDB().settings;
    saveSnapshotFromDB();
    /* The camera view holds a live frame source (getUserMedia or a playing
       video file); a background sync re-render would run the view cleanup
       and kill detection mid-run. Sync data still lands in db and replays
       when the view re-renders on navigation. */
    if (!meta.first && !document.querySelector(".overlay") && !window.__pgmCameraActive) render();
  }, 5000);
}

/**
 * Single mutation entry point for entity CRUD.
 * collection: db key; record: full new record.
 * action: create | delete | anything else (replaces the existing record).
 * The local cache mutates immediately (optimistic UI); the server write
 * follows and replaces the local row with the server's version. Returns a
 * promise — call sites attach .catch(saveError).
 */
function commitRecord(collection, record, action, label) {
  label; // audit summaries are written by the server trigger with the real actor
  const coll = db[collection];
  if (action === "create") {
    const temp = Object.assign({}, record, { id: record.id || uid(collection) });
    coll.push(temp);
    return api.insertRow(collection, temp).then((saved) => {
      const i = coll.findIndex((r) => r.id === temp.id);
      if (i >= 0) coll[i] = saved;
      return saved;
    }).catch((err) => {
      const i = coll.findIndex((r) => r.id === temp.id);
      if (i >= 0) coll.splice(i, 1); // undo the optimistic insert
      throw err;
    });
  }
  if (action === "delete") {
    const i = coll.findIndex((r) => r.id === record.id);
    if (i < 0) return Promise.reject(new Error("Record not found: " + record.id));
    const removed = coll.splice(i, 1)[0];
    return api.deleteRow(collection, record.id).catch((err) => {
      coll.push(removed); // undo the optimistic delete
      throw err;
    });
  }
  // update — the record carries the updated_at this session loaded
  const i = coll.findIndex((r) => r.id === record.id);
  if (i < 0) return Promise.reject(new Error("Record not found: " + record.id));
  const prev = coll[i];
  coll[i] = Object.assign({}, record, { id: record.id });
  return api.updateRow(collection, coll[i]).then((saved) => {
    if (saved) coll[i] = saved;
    return saved;
  }).catch((err) => {
    coll[i] = prev; // undo the optimistic edit; refresh shows the server truth
    throw err;
  });
}

/* The MVP's client-side audit() and logAction() are gone: server triggers
   append every mutation with the real actor (D1). Nothing for the client to
   write here — settings edits are the only untracked op and are harmless. */
function logAction() { /* server-owned audit trail */ }

/* Fire-and-forget save surface for views: optimistic UI first, and a server
   failure surfaces through the mapped error surface — never a silent loss.
   A retriable failure (unexpected) offers a Retry that re-runs this exact save. */
function handleSaveError(err, retrySave) {
  saveError(err, retrySave);
}
function save(collection, record, action, label) {
  return commitRecord(collection, record, action, label)
    .catch((err) => {
      // Offline failure (D3): queue the op durably and say so — replaying on
      // reconnect is the retry, so no toast Retry competes with the queue.
      if (typeof pgmOffline !== "undefined" && api.classifyError(err) === "offline") {
        pgmOffline.enqueueOp({ collection, record, action, label, queuedAt: nowISO() });
        toast(api.describeSaveError(err, (currentProfile() || {}).role).message);
        return;
      }
      handleSaveError(err, () => save(collection, record, action, label));
    });
}

/* The queue's replay runner: the same commit path user actions take, errors
   reported through the mapped surface, then rethrown so the queue can
   classify — offline keeps the op queued, other failures drop it (already
   reported). Camera-event ops (action "rpc") replay through their D1 RPC;
   a "already exists" rejection means the event was recorded before the
   queue saw it — the op is consumed, never duplicated (conflict-safe). */
function replayOne(op) {
  const spec = op && op.action === "rpc" ? CAMERA_RPC[op.collection] : null;
  const run = spec
    ? () => api.rpc(spec.rpc, spec.toArgs(op.record)).catch((err) => {
        if (/already exists/i.test(String(err && err.message || ""))) return; // already recorded — done
        throw err;
      })
    : () => commitRecord(op.collection, op.record, op.action, op.label);
  return run().catch((err) => {
    // Offline failures are reported by replayWriteQueue's summary toast —
    // saveError's extra "lost contact" resync toast would only repeat it.
    if (api.classifyError(err) !== "offline") handleSaveError(err);
    throw err;
  });
}

/* ---------- multi-record flows (OD-2 Deliverable A) ---------- */
/* A flow is an ordered list of server writes that only make sense together
   (move-in = tenant + bed + booking). If a step fails, earlier steps have
   already landed — report exactly what completed, name the mapped reason, and
   offer a resume that re-runs from the failed step. Never a silent partial
   state; the modal's Resume owns recovery, so no toast-level Retry competes
   with it. */
function runFlow(name, steps, onDone) {
  const completed = [];
  function runFrom(i) {
    if (i >= steps.length) { if (onDone) onDone(); return Promise.resolve(); }
    return Promise.resolve()
      .then(steps[i].run)
      .then(() => { completed.push(steps[i].label); return runFrom(i + 1); })
      .catch((err) => {
        handleSaveError(err);
        partialStateModal(name, completed, steps.slice(i), api.describeSaveError(err, (currentProfile() || {}).role).message, () => runFrom(i));
      });
  }
  return runFrom(0);
}

/* The partial-state report: what landed, what did not, why, and a Resume. */
function partialStateModal(name, completed, remaining, reason, resume) {
  const body = h('<div class="flowreport"></div>');
  body.appendChild(h("<p><b>What happened:</b> " + esc(reason) + "</p>"));
  if (completed.length) {
    body.appendChild(h("<p><b>Completed:</b> " + completed.map(esc).join(" · ") + "</p>"));
  } else {
    body.appendChild(h("<p><b>Completed:</b> nothing yet.</p>"));
  }
  body.appendChild(h("<p><b>Not applied:</b> " + remaining.map((s) => esc(s.label)).join(" · ") + "</p>"));
  const actions = h('<div class="modalactions"></div>');
  const resumeBtn = h('<button type="button" class="btn primary" id="flowResume">Resume</button>');
  resumeBtn.addEventListener("click", () => { closeModal(); resume(); });
  actions.appendChild(resumeBtn);
  const closeBtn = h('<button type="button" class="btn" id="flowClose">Close</button>');
  closeBtn.addEventListener("click", closeModal);
  actions.appendChild(closeBtn);
  body.appendChild(actions);
  infoModal(name + " — partially completed", body);
}

/* Settings singleton: update the row, inserting it on a fresh project. */
function saveSettings(patch) {
  const next = Object.assign({}, db.settings, patch);
  return api.saveSettingsRow(Object.assign({ id: 1 }, next)).then((saved) => {
    db.settings = Object.assign({}, next, saved);
    return refreshFromServer();
  });
}

/* Audit rows carry the actor's auth id; history screens show a readable name. */
function actorLabel(actorId) {
  const p = api.cachedProfile();
  if (p && p.userId === actorId) return p.role + " (you)";
  return actorId || "system";
}

/* Conflicting save: tell the user plainly, never overwrite. */
function conflictPrompt() {
  infoModal("Changed elsewhere", h(
    '<div><p>Another session saved a new version of this record while you were working. ' +
    'Your change was <b>not</b> applied and nothing was overwritten.</p>' +
    '<p class="sub">Refresh is loading the latest data — open the record again to reapply your change.</p></div>'
  ));
  refreshFromServer();
}

function byId(collection, id) {
  return (db[collection] || []).find((r) => r.id === id) || null;
}
function displayName(kind, id) {
  const r = byId(kind, id);
  return r ? (r.name || r.title || r.no || id) : "—";
}

/* ---------- domain lookups ---------- */
function activeTenants() {
  return db.tenants.filter((t) => t.status === "active");
}
function tenantByBed(bedId) {
  return activeTenants().find((t) => t.bedId === bedId) || null;
}
function bedsOfRoom(roomId) {
  return db.beds.filter((b) => b.roomId === roomId);
}
function roomsOfProp(propId) {
  return db.rooms.filter((r) => r.propId === propId);
}
function bedRent(bed) {
  if (bed.rent) return Number(bed.rent);
  const room = byId("rooms", bed.roomId);
  return room ? Number(room.rent) || 0 : 0;
}
function occupancy() {
  const total = db.beds.filter((b) => b.status !== "maintenance").length;
  const used = activeTenants().length;
  return { total, used, pct: total ? Math.round((used / total) * 100) : 0 };
}

/* Rent record for tenant+month. Views call this at render time; the bootstrap
   (`ensureMonthRecords` at load) created the server rows already, so this is a
   cache lookup. If the row is genuinely missing (new tenant), it is created —
   the server's unique (tenant, month) constraint keeps it single. */
function ensureRentRecord(tenantId, month) {
  const mk = month || thisMonth();
  let rec = db.rent.find((r) => r.tenantId === tenantId && r.month === mk);
  if (rec) return rec;
  const tenant = byId("tenants", tenantId);
  if (!tenant) return null;
  const bed = tenant.bedId ? byId("beds", tenant.bedId) : null;
  rec = {
    tenantId,
    month: mk,
    due: bedRent(bed),
    paidAmount: 0,
    status: "pending", // pending | partial | paid
    dueDate: mk + "-05",
    paidOn: null,
    method: "",
    waiverStatus: "none", // none | pending | approved | rejected
    waiverAmount: 0,
    waiverNote: "",
    notes: "",
  };
  commitRecord("rent", rec, "create", "Rent generated for " + (tenant.name || "tenant")).catch(saveError);
  return rec;
}
function ensureMonthRecords(month) {
  activeTenants().forEach((t) => ensureRentRecord(t.id, month));
}

function rentDue(rec) {
  const waived = rec.waiverStatus === "approved" ? Number(rec.waiverAmount) || 0 : 0;
  return Math.max(0, Number(rec.due) - waived);
}
function rentBalance(rec) {
  return rentDue(rec) - (Number(rec.paidAmount) || 0);
}
/* Everything still owed, all months up to and including `upTo` (default:
   this month). Old months never drop out of the total just because a new
   month started. */
function owedRows(upTo) {
  const lim = upTo || thisMonth();
  return db.rent.filter((r) => r.month <= lim && rentBalance(r) > 0);
}
/* What a tenant owes from months before `month`, oldest first */
function earlierOwed(tenantId, month) {
  return db.rent.filter((r) => r.tenantId === tenantId && r.month < month && rentBalance(r) > 0)
    .sort((a, b) => a.month.localeCompare(b.month));
}
/* Notice: active tenants with a leaving date. Days are counted from today
   (negative = the date has passed and they are still marked as staying). */
function daysUntil(iso) { return Math.round((new Date(iso + "T00:00:00") - new Date(todayISO() + "T00:00:00")) / 86400000); }
function leavingTenants(withinDays) {
  return db.tenants.filter((t) => t.status === "active" && t.leavingOn && (withinDays == null || daysUntil(t.leavingOn) <= withinDays))
    .sort((a, b) => a.leavingOn.localeCompare(b.leavingOn));
}
function leavingWords(t) {
  const d = daysUntil(t.leavingOn);
  if (d < 0) return "Was leaving " + fmtDate(t.leavingOn) + " · check out now";
  if (d === 0) return "Leaving today";
  if (d === 1) return "Leaving tomorrow";
  return "Leaving " + fmtDate(t.leavingOn) + " (in " + d + " days)";
}
function isOverdue(rec) {
  return rec.status !== "paid" && rentBalance(rec) > 0 && rec.dueDate < todayISO();
}

function upiLink(rec) {
  const tenant = byId("tenants", rec.tenantId);
  const amt = rentBalance(rec) > 0 ? rentBalance(rec) : rentDue(rec);
  const params = new URLSearchParams({
    pa: db.settings.ownerVpa || "",
    pn: db.settings.pgName || "PG Owner",
    am: String(amt),
    cu: "INR",
    tn: "Rent " + fmtMonth(rec.month) + (tenant ? " - " + tenant.name : ""),
  });
  return "upi://pay?" + params.toString();
}

function electricityBill(reading) {
  const units = Math.max(0, (Number(reading.curr) || 0) - (Number(reading.prev) || 0));
  const amount = Math.round(units * (Number(reading.rate) || 0));
  const room = byId("rooms", reading.roomId);
  const occupants = room ? bedsOfRoom(room.id).filter((b) => tenantByBed(b.id)).length : 0;
  return { units, amount, occupants, perHead: occupants ? Math.ceil(amount / occupants) : amount };
}

/* ---------- the audited money paths (D1 functions) ---------- */
/* Payment + receipt in one server transaction; the receipt number is issued
   by the server sequence. Returns the receipt id. */
function recordPayment(rentId, amount, method, paidOn, note) {
  return api.rpc("record_payment", {
    p_rent_id: rentId, p_amount: amount, p_method: method,
    p_paid_on: paidOn, p_note: note || "",
  }).then((receiptId) => refreshFromServer().then(() => receiptId));
}

/* Owner-only waiver decision through the security-definer function. */
function approveWaiverRpc(rentId, approve, note) {
  return api.rpc("approve_waiver", {
    p_rent_id: rentId, p_approve: approve, p_note: note || "",
  }).then(() => refreshFromServer());
}

/* ---------- D4 meter pipeline: the audited review + charge paths ---------- */
/* The manager's one-tap decision runs through the security-definer function —
   never a bare readings row update, so the approver's id lands in the audit
   trail server-side. action: "approve" | "correct" | "reject". */
function reviewReadingRpc(readingId, action, correctedValue) {
  return api.rpc("review_reading", {
    p_reading_id: readingId, p_action: action, p_corrected_value: correctedValue ?? null,
  }).then(() => refreshFromServer());
}

/* Charge posting: the verified reading becomes the room's per-head
   electricity line item(s) server-side (post_reading_charges also moves
   verified → charged and writes the audit entry). */
function postChargesRpc(readingId) {
  return api.rpc("post_reading_charges", { p_reading_id: readingId })
    .then((posted) => refreshFromServer().then(() => posted));
}

/* ---------- OD-3 D2/D3: camera events — audited RPCs, offline-queued ---------- */
/* The camera view's only write paths go through the D1 security-definer RPCs
   (never a bare table insert), so the audit trigger and the one-open idempotency
   guard hold for every writer. Offline, the confirmed event queues as plain
   JSON and replays through the same RPC — an "already exists" reply on replay
   means the work is already done (the one-open index), so the op is consumed
   without duplicating: conflict-safe by construction. */
const CAMERA_RPC = {
  attendanceEvents: {
    rpc: "record_attendance",
    toArgs: (r) => ({
      p_tenant_id: r.tenantId, p_local_date: r.localDate,
      p_method: r.method, p_match_score: r.matchScore == null ? null : r.matchScore,
    }),
  },
  headcountEvents: {
    rpc: "log_headcount",
    toArgs: (r) => ({
      p_property_id: r.propertyId, p_captured_count: r.capturedCount,
      p_in_frame_limit: r.inFrameLimit == null ? null : r.inFrameLimit,
    }),
  },
};

function commitCameraEvent(collection, record) {
  const spec = CAMERA_RPC[collection];
  if (!spec) return Promise.reject(new Error("Unknown camera event collection: " + collection));
  return api.rpc(spec.rpc, spec.toArgs(record)).catch((err) => {
    if (api.classifyError(err) === "offline") {
      // queue the event JSON only — never a frame, never an embedding
      pgmOffline.enqueueOp({ collection, record, action: "rpc", label: spec.rpc, queuedAt: nowISO() });
      toast(api.describeSaveError(err, (currentProfile() || {}).role).message);
      return;
    }
    throw err;
  });
}

/* ---------- digest (daily owner alerts) ---------- */
function buildDigest() {
  const today = todayISO();
  const out = [];
  ensureMonthRecords(thisMonth());

  let overdueCount = 0, overdueAmt = 0, dueSoonCount = 0;
  db.rent.forEach((r) => {
    if (r.month !== thisMonth() || r.status === "paid") return;
    const bal = rentBalance(r);
    if (bal <= 0) return;
    if (isOverdue(r)) { overdueCount++; overdueAmt += bal; }
    else if (daysBetween(today, r.dueDate) <= 3) dueSoonCount++;
  });
  if (overdueCount) out.push({ sev: "bad", label: overdueCount + " rent payment" + (overdueCount > 1 ? "s" : "") + " overdue — " + fmtINR(overdueAmt) + " pending", tab: "rent" });
  if (dueSoonCount) out.push({ sev: "warn", label: dueSoonCount + " rent due within 3 days", tab: "rent" });

  const openComplaints = db.complaints.filter((c) => c.status !== "resolved");
  const newComplaints = db.complaints.filter((c) => c.openedOn && daysBetween(c.openedOn, today) <= 2);
  if (newComplaints.length) out.push({ sev: "warn", label: newComplaints.length + " new complaint" + (newComplaints.length > 1 ? "s" : "") + " in last 2 days", tab: "complaints" });
  else if (openComplaints.length) out.push({ sev: "warn", label: openComplaints.length + " open complaint" + (openComplaints.length > 1 ? "s" : ""), tab: "complaints" });

  const pendingWaivers = db.rent.filter((r) => r.waiverStatus === "pending");
  if (pendingWaivers.length) out.push({ sev: "warn", label: pendingWaivers.length + " discount/waiver request" + (pendingWaivers.length > 1 ? "s" : "") + " awaiting approval", tab: "rent" });

  const flaggedReadings = db.readings.filter((r) => r.status === "flagged");
  if (flaggedReadings.length) out.push({ sev: "warn", label: flaggedReadings.length + " meter reading" + (flaggedReadings.length > 1 ? "s" : "") + " flagged for review", tab: "electricity" });

  const unverified = activeTenants().filter((t) => t.aadhaarStatus !== "verified" || t.policeStatus !== "verified");
  if (unverified.length) out.push({ sev: "warn", label: unverified.length + " tenant" + (unverified.length > 1 ? "s" : "") + " with pending verification (Aadhaar/police)", tab: "tenants" });

  /* V2: real tenancy state replaces the MVP's audit-string matching. */
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const moveIns = db.tenants.filter((t) => t.status === "active" && t.joinedOn && new Date(t.joinedOn + "T00:00:00").toISOString() >= dayAgo).length;
  const moveOuts = db.tenants.filter((t) => t.status === "checked_out" && t.checkedOutOn && new Date(t.checkedOutOn + "T00:00:00").toISOString() >= dayAgo).length;
  if (moveIns) out.push({ sev: "good", label: moveIns + " move-in" + (moveIns > 1 ? "s" : "") + " in last 24h", tab: "tenants" });
  if (moveOuts) out.push({ sev: "good", label: moveOuts + " move-out" + (moveOuts > 1 ? "s" : "") + " in last 24h", tab: "tenants" });

  return out;
}

/* ---------- export (backup of what this session can see) ---------- */
function exportJSON() {
  const blob = new Blob([JSON.stringify(db, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "pg-manager-backup-" + todayISO() + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- profile-name lookup for the audit views ---------- */
function actorLabel(actorUuid) {
  if (!actorUuid) return "system";
  const p = currentProfile();
  if (p && p.userId === actorUuid) return p.role + " (you)";
  return actorUuid.slice(0, 8) + "…";
}

/* Node test surface (the browser loads these as globals via index.html). */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    save, commitRecord, handleSaveError, saveError, runFlow, replayOne,
    isOfflineMode, tryOfflineRestore, replayWriteQueue, onBackOnline, saveSnapshotFromDB,
    commitCameraEvent, CAMERA_RPC,
    __setDB: (d) => { db = d; }, __db: () => db, blankDB,
  };
}
