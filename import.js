/* PG Manager V2 — OD-2 Deliverable D: import from a Foundation-MVP (V1) backup.
   The V1 format is a version-1 blob with settings plus 18 collections of
   string-id records (recovered from git 7e84d87). This module:
     * validates EVERY record client-side against the constraint list taken
       from the migrations (FKs, enums, NOT NULL, CHECK ranges) — D6
     * renders the per-record report (collection, id, reason)
     * only when every record is valid, calls ONE security-definer RPC
       (migration 00009) that applies everything in a single transaction
   Node tests consume the pure surfaces; the browser gets them as globals. */
"use strict";

/* The V1 export's collections, in dependency order, and the V2 table each
   becomes. charges does not exist in V1 — nothing maps to it. */
const V1_COLLECTIONS = [
  { key: "properties", required: true },
  { key: "rooms", required: true },
  { key: "beds", required: true },
  { key: "tenants", required: true },
  { key: "bookings" },
  { key: "agreements", required: true },
  { key: "rent", required: true },
  { key: "receipts", required: true },
  { key: "readings", required: true },
  { key: "mealsMenu", required: true },
  { key: "mealBookings" },
  { key: "mealPasses" },
  { key: "complaints" },
  { key: "staff" },
  { key: "attendance" },
  { key: "payrolls" },
  { key: "expenses" },
  { key: "audit" },
];

/* Constraint list, extracted from supabase/migrations (00001 + 00008):
   enums are the CHECK lists; integers the CHECK ranges; monthFormat the
   is_month regex; refs the FK graph; uniques the UNIQUE constraints/indexes.
   Fields the V1 wrote that V2 renamed are handled by REMAP below. */
const IMPORT_CONSTRAINTS = {
  properties: { required: ["id", "name"] },
  rooms: { required: ["id", "propId", "name", "rent"], refs: { propId: "properties" }, ints: { rent: { min: 0 } } },
  beds: {
    required: ["id", "roomId", "label"],
    refs: { roomId: "rooms" },
    enums: { status: ["vacant", "occupied", "maintenance"] },
    ints: { rent: { min: 0, nullable: true } },
    uniques: [["roomId", "label"]],
  },
  tenants: {
    required: ["id", "name"],
    refs: { bedId: "beds" },
    enums: {
      status: ["active", "checked_out"], // checked_out is the V2 spelling; V1 'left' arrives via remap
      aadhaarStatus: ["pending", "submitted", "verified", "rejected"],
      policeStatus: ["pending", "submitted", "verified", "rejected"],
    },
    remaps: { status: { left: "checked_out" } },
    dates: { joinedOn: true, leftOn: true },
    crossRules: ["oneActiveTenantPerBed"],
  },
  bookings: {
    required: ["id", "name"],
    refs: { propId: "properties" },
    enums: {
      type: ["enquiry", "booking", "waitlist"],
      status: ["new", "contacted", "confirmed", "converted", "moved-in", "closed"], // 00001 as widened by 00008
    },
    ints: { rent: { min: 0, nullable: true } },
    dates: { startDate: true },
  },
  agreements: {
    required: ["id", "tenantId", "startDate"],
    refs: { tenantId: "tenants" },
    ints: { rent: { min: 0 }, deposit: { min: 0 } },
    dates: { startDate: true, endDate: true },
  },
  rent: {
    required: ["id", "tenantId", "month"],
    refs: { tenantId: "tenants" },
    enums: {
      status: ["pending", "partial", "paid"],
      waiverStatus: ["none", "pending", "approved", "rejected"],
    },
    ints: { due: { min: 0, nullable: true }, paidAmount: { min: 0, nullable: true }, waiverAmount: { min: 0, nullable: true } },
    months: ["month"],
    dates: { dueDate: true, paidOn: true },
    uniques: [["tenantId", "month"]],
  },
  receipts: {
    required: ["id", "no", "tenantId", "rentId", "amount"],
    refs: { tenantId: "tenants", rentId: "rent" },
    ints: { amount: { min: 1 } }, // check (amount > 0)
    dates: { paidOn: true },
    uniqueValues: ["no"],
  },
  readings: {
    required: ["id", "roomId", "month"],
    refs: { roomId: "rooms" },
    ints: { prev: { min: 0 }, curr: { min: 0 }, rate: { min: 0 } },
    months: ["month"],
    crossRules: ["currGtePrev"], // check (curr >= prev)
    uniques: [["roomId", "month"]],
  },
  mealsMenu: {
    required: ["id", "day"],
    enums: { day: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] },
    uniques: [["day"]],
  },
  mealBookings: {
    required: ["id", "tenantId", "date", "meal"],
    refs: { tenantId: "tenants" },
    enums: { meal: ["breakfast", "lunch", "dinner"], status: ["booked", "cancelled"] },
    dates: { date: true },
    uniques: [["tenantId", "date", "meal"]],
  },
  mealPasses: {
    required: ["id", "guestName", "date", "meal"],
    enums: { meal: ["breakfast", "lunch", "dinner"] },
    ints: { price: { min: 0 } },
    dates: { date: true },
  },
  complaints: {
    required: ["id", "title"],
    refs: { tenantId: "tenants", propId: "properties" },
    enums: { priority: ["low", "medium", "high"], status: ["open", "in_progress", "resolved"] },
    dates: { openedOn: true, resolvedOn: true },
  },
  staff: {
    required: ["id", "name"],
    enums: {},
    ints: { salary: { min: 0 } },
    dates: { joinedOn: true },
  },
  attendance: {
    required: ["id", "staffId", "date"],
    refs: { staffId: "staff" },
    enums: { status: ["present", "leave", "absent"] },
    dates: { date: true },
    uniques: [["staffId", "date"]],
  },
  payrolls: {
    required: ["id", "staffId", "month", "amount"],
    refs: { staffId: "staff" },
    ints: { amount: { min: 0 } },
    months: ["month"],
    dates: { paidOn: true },
    uniques: [["staffId", "month"]],
  },
  expenses: {
    required: ["id", "amount"],
    ints: { amount: { min: 0 } },
    dates: { date: true },
  },
  audit: { required: ["entity", "action", "summary"], isAudit: true },
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* Self-contained escaper — the browser could reuse app.js's esc, but this
   module must also run standalone under node --test. */
function escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* Parse the user's picked file into a V1 blob or a readable failure. */
function parseV1BackupText(text) {
  let blob;
  try {
    blob = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: "This file is not valid JSON (" + err.message + ")." };
  }
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) {
    return { ok: false, error: "This file is not a PG Manager backup." };
  }
  if (String(blob.version) !== "1") {
    return { ok: false, error: "This file is not a V1 backup (expected version 1, found " + JSON.stringify(blob.version || null) + ")." };
  }
  return { ok: true, backup: blob };
}

/* Validate every record of every collection. Pure: same backup → same report.
   Returns { ok, counts, total, errors: [{collection, id, field, reason}] }. */
function validateV1Backup(backup) {
  const report = { ok: true, counts: {}, total: 0, errors: [] };
  if (!backup || typeof backup !== "object" || String(backup.version) !== "1") {
    report.ok = false;
    report.errors.push({ collection: "(file)", id: "", field: "version", reason: "not a version-1 V1 backup" });
    return report;
  }
  const seenIds = {}; // collection → Set of ids (also backs the FK checks)
  for (const spec of V1_COLLECTIONS) {
    const coll = spec.key;
    seenIds[coll] = new Set();
    const rows = Array.isArray(backup[coll]) ? backup[coll] : [];
    report.counts[coll] = rows.length;
    rows.forEach((rec, idx) => {
      const rid = rec && rec.id != null ? String(rec.id) : "(record " + (idx + 1) + ")";
      const fail = (field, reason) => {
        report.ok = false;
        report.errors.push({ collection: coll, id: rid, field, reason });
      };
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) { fail("", "record is not an object"); return; }
      if (rec.id != null && typeof rec.id !== "string") { fail("id", "id must be a string (V1 string id)"); return; }
      if (rec.id != null) {
        if (seenIds[coll].has(rec.id)) { fail("id", "duplicate id within the backup"); }
        seenIds[coll].add(rec.id);
      }
      const c = IMPORT_CONSTRAINTS[coll];
      for (const f of (c.required || [])) {
        if (rec[f] == null || rec[f] === "") fail(f, "required field is missing or empty");
      }
      for (const [f, allowed] of Object.entries(c.enums || {})) {
        if (rec[f] == null) continue;
        const remap = (c.remaps && c.remaps[f]) || {};
        const v = remap[rec[f]] !== undefined ? remap[rec[f]] : rec[f];
        if (!allowed.includes(v)) fail(f, "value \"" + rec[f] + "\" is not one of: " + allowed.join(", "));
      }
      for (const [f, rule] of Object.entries(c.ints || {})) {
        if (rec[f] == null || rec[f] === "") {
          if (!rule.nullable) fail(f, "expected a number");
          continue;
        }
        if (typeof rec[f] !== "number" || !Number.isInteger(rec[f])) { fail(f, "must be a whole number of rupees (no decimals)"); continue; }
        if (rec[f] < rule.min) fail(f, "must be >= " + rule.min);
      }
      for (const [f, parent] of Object.entries(c.refs || {})) {
        if (rec[f] == null || rec[f] === "") continue; // nullable refs are legal
        if (!seenIds[parent] || !seenIds[parent].has(rec[f])) {
          fail(f, "references " + parent + " id \"" + rec[f] + "\" which does not exist in the backup");
        }
      }
      for (const f of Object.keys(c.dates || {})) {
        if (rec[f] == null || rec[f] === "") continue;
        if (typeof rec[f] !== "string" || !DATE_RE.test(rec[f])) fail(f, "must be a YYYY-MM-DD date");
      }
      for (const f of (c.months || [])) {
        if (rec[f] == null || rec[f] === "") continue;
        if (typeof rec[f] !== "string" || !MONTH_RE.test(rec[f])) fail(f, "must be a YYYY-MM month");
      }
      if (c.crossRules && c.crossRules.includes("currGtePrev") && typeof rec.curr === "number" && typeof rec.prev === "number") {
        if (rec.curr < rec.prev) fail("curr", "current reading is below the previous reading");
      }
      if (c.isAudit && rec.seq != null && typeof rec.seq !== "number") fail("seq", "must be a number");
    });
  }
  // second pass: cross-record uniqueness that needs the full set
  for (const spec of V1_COLLECTIONS) {
    const coll = spec.key;
    const c = IMPORT_CONSTRAINTS[coll];
    const rows = Array.isArray(backup[coll]) ? backup[coll] : [];
    for (const combo of (c.uniques || [])) {
      const seen = new Map();
      rows.forEach((rec) => {
        if (!rec || typeof rec !== "object") return;
        const k = combo.map((f) => rec[f]).join("\u0000");
        if (seen.has(k)) {
          report.ok = false;
          report.errors.push({ collection: coll, id: String(rec.id || ""), field: combo.join("+"), reason: "duplicate " + combo.join("+") + " in the backup" });
        }
        seen.set(k, rec);
      });
    }
    for (const f of (c.uniqueValues || [])) {
      const seen = new Set();
      rows.forEach((rec) => {
        if (!rec || typeof rec !== "object") return;
        if (seen.has(rec[f])) {
          report.ok = false;
          report.errors.push({ collection: coll, id: String(rec.id || ""), field: f, reason: "duplicate " + f + " in the backup" });
        }
        seen.add(rec[f]);
      });
    }
    if (c.crossRules && c.crossRules.includes("oneActiveTenantPerBed")) {
      const activeOnBed = new Set();
      rows.forEach((rec) => {
        if (!rec || typeof rec !== "object") return;
        const status = (IMPORT_CONSTRAINTS.tenants.remaps.status || {})[rec.status] || rec.status;
        if (status === "active" && rec.bedId != null) {
          if (activeOnBed.has(rec.bedId)) {
            report.ok = false;
            report.errors.push({ collection: coll, id: String(rec.id || ""), field: "bedId", reason: "two active tenants on the same bed" });
          }
          activeOnBed.add(rec.bedId);
        }
      });
    }
  }
  report.total = V1_COLLECTIONS.filter((s) => s.key !== "audit").reduce((sum, s) => sum + (report.counts[s.key] || 0), 0);
  return report;
}

/* The report the settings view renders: per-collection counts, then every
   invalid record with its reason. Pure string output — unit-testable. */
function renderImportReport(report) {
  if (!report) return "";
  let html = '<div class="importreport">';
  const rows = V1_COLLECTIONS
    .map((s) => ({ key: s.key, n: (report.counts || {})[s.key] || 0 }))
    .filter((r) => r.n > 0);
  if (rows.length) {
    html += '<p class="sub"><b>In this backup:</b> ' +
      rows.map((r) => escHtml(r.key) + " " + r.n).join(" · ") + "</p>";
  } else {
    html += '<p class="sub">No records found in this file.</p>';
  }
  const errs = report.errors || [];
  if (!errs.length) {
    html += '<p class="sub">✅ Every record passed validation — ' + report.total + " records are ready to import.</p>";
  } else {
    html += '<p class="sub"><b>' + errs.length + ' problem' + (errs.length === 1 ? "" : "s") + ' found — nothing will be written until they are fixed in the source file.</b></p>';
    html += '<div class="importerrors">';
    errs.slice(0, 50).forEach((e) => {
      html += '<div class="importerror"><b>' + escHtml(e.collection) + '</b> · id ' + escHtml(e.id || "—") +
        (e.field ? ' · <code>' + escHtml(e.field) + '</code>' : "") + " — " + escHtml(e.reason) + "</div>";
    });
    if (errs.length > 50) html += '<div class="importerror">… and ' + (errs.length - 50) + " more</div>";
    html += "</div>";
  }
  html += "</div>";
  return html;
}

/* The import call itself: one RPC, everything in one server transaction. */
function importV1Backup(backup) {
  return api.rpc("import_v1_backup", { p_backup: backup })
    .then((counts) => refreshFromServer().then(() => counts));
}

/* Settings-view wiring: file picker → parse → report → (valid only) import. */
function wireV1ImportSection(wrap) {
  const fileInput = wrap.querySelector("#v1ImportFile");
  const reportBox = wrap.querySelector("#v1ImportReport");
  const importBtn = wrap.querySelector("#v1ImportGo");
  let validBackup = null;

  importBtn.disabled = true;
  fileInput.addEventListener("change", () => {
    const file = fileInput.files && fileInput.files[0];
    reportBox.innerHTML = "";
    validBackup = null;
    importBtn.disabled = true;
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseV1BackupText(String(reader.result));
      if (!parsed.ok) {
        reportBox.innerHTML = '<p class="sub">⚠️ ' + escHtml(parsed.error) + "</p>";
        return;
      }
      const report = validateV1Backup(parsed.backup);
      reportBox.innerHTML = renderImportReport(report);
      if (report.ok && report.total > 0) {
        validBackup = parsed.backup;
        importBtn.disabled = false;
      }
    };
    reader.onerror = () => { reportBox.innerHTML = '<p class="sub">⚠️ Could not read the file.</p>'; };
    reader.readAsText(file);
  });

  importBtn.addEventListener("click", () => {
    if (!validBackup) return;
    importBtn.disabled = true;
    importV1Backup(validBackup)
      .then((counts) => {
        const n = Object.keys(counts || {}).reduce((s, k) => s + (k === "auditHistory" ? 0 : counts[k] || 0), 0);
        toast("Imported " + n + " records from V1 backup.");
        reportBox.innerHTML = '<p class="sub">✅ Imported: ' +
          Object.keys(counts || {}).filter((k) => counts[k] > 0).map((k) => escHtml(k) + " " + counts[k]).join(" · ") + "</p>";
        render();
      })
      .catch((err) => {
        importBtn.disabled = false;
        saveError(err);
        const d = api.describeSaveError(err, (currentProfile() || {}).role);
        reportBox.innerHTML = '<p class="sub">⚠️ Import failed — nothing was written. ' + escHtml(d.message) + "</p>";
      });
  });
}

/* Node test surface (the browser loads these as globals via index.html). */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    V1_COLLECTIONS, IMPORT_CONSTRAINTS,
    parseV1BackupText, validateV1Backup, renderImportReport,
  };
}
