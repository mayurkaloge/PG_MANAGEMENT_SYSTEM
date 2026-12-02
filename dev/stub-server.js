#!/usr/bin/env node
/* PG Manager V2 — development stub server.
   A dependency-free stand-in for the Supabase surface the app touches:
     * static file serving of the app
     * /config.js pointing the app at this server
     * /auth/v1/* — password sign-in for seeded staff, phone OTP for the
       seeded tenant (any 6-digit code is accepted)
     * /rest/v1/:table — PostgREST-style select/insert/update/delete with
       eq filters, order, and the updated_at concurrency token
     * /rest/v1/rpc/record_payment and approve_waiver mirroring the D1
       audited functions
   Tenant-role requests are scoped to their own rows the way RLS does —
   this stub is for dogfooding only, never production.

   Run:  node dev/stub-server.js [port]   (default 8888)
   Staff sign-in:  owner@pg.test / owner1234 · manager@pg.test / manager1234
   Tenant sign-in: phone 9876500013, any 6-digit code. */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = process.argv[2] !== undefined ? Number(process.argv[2]) : 8888;
const STUB_URL = "http://localhost:" + PORT;
const ROOT = path.join(__dirname, "..");
const uuid = () => crypto.randomUUID();

/* ---------- seed data (mirrors the D1 schema) ---------- */
function iso(d) { return d.toISOString(); }
function today(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + (offsetDays || 0));
  return d.toISOString().slice(0, 10);
}
function monthKey(offset) {
  const d = new Date();
  d.setMonth(d.getMonth() + (offset || 0));
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

const users = {};            // auth user id -> { email or phone, password, role }
const sessions = {};         // token -> userId
const refreshTokens = {};    // refresh token -> userId
/* The hosted runner may restart the process between commands; persist token
   maps so browser sessions survive a restart (dev convenience, not security). */
const SESSIONS_FILE = path.join(__dirname, ".stub-sessions.json");
try {
  const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  Object.assign(sessions, saved.sessions || {});
  Object.assign(refreshTokens, saved.refreshTokens || {});
  console.log("restored", Object.keys(sessions).length, "sessions from disk");
} catch (_) { /* first run */ }
function persistSessions() {
  fs.writeFile(SESSIONS_FILE, JSON.stringify({ sessions, refreshTokens }), () => {});
}
const db = {
  properties: [], rooms: [], beds: [], tenants: [], bookings: [], agreements: [],
  rent: [], receipts: [], readings: [], charges: [], meals_menu: [], meal_bookings: [],
  meal_passes: [], complaints: [], staff: [], attendance: [], payrolls: [], expenses: [],
  audit: [], settings: [],
};
let receiptSeq = 0;
let auditSeq = 0;

function seed() {
  const propId = uuid(), room1 = uuid(), room2 = uuid();
  const beds1 = [uuid(), uuid(), uuid()], beds2 = [uuid(), uuid(), uuid()];
  db.properties.push({ id: propId, name: "Rama PG", address: "12 Bazaar St, Pune", notes: "", created_at: iso(new Date()) });
  db.rooms.push(
    { id: room1, prop_id: propId, name: "Rm 101", floor: 1, notes: "", created_at: iso(new Date()) },
    { id: room2, prop_id: propId, name: "Rm 201", floor: 2, notes: "", created_at: iso(new Date()) },
  );
  [beds1, beds2].forEach((bs, ri) => bs.forEach((b, i) =>
    db.beds.push({ id: b, room_id: ri === 0 ? room1 : room2, label: String(i + 1), rent: ri === 0 ? 7000 : 6500, status: "vacant", created_at: iso(new Date()) })));

  const tArjun = uuid(), tPriya = uuid(), tRavi = uuid();
  db.tenants.push(
    { id: tArjun, name: "Arjun Mehta", phone: "9876500013", bed_id: beds1[0], joined_on: today(-40), status: "active", aadhaar_status: "verified", police_status: "verified", notes: "", created_at: iso(new Date()) },
    { id: tPriya, name: "Priya Nair", phone: "9876500014", bed_id: beds1[1], joined_on: today(-20), status: "active", aadhaar_status: "verified", police_status: "pending", notes: "", created_at: iso(new Date()) },
    { id: tRavi, name: "Ravi Shah", phone: "9876500015", bed_id: beds2[0], joined_on: today(0), status: "active", aadhaar_status: "pending", police_status: "pending", notes: "", created_at: iso(new Date()) },
  );
  db.beds[0].status = "occupied"; db.beds[1].status = "occupied"; db.beds[3].status = "occupied";

  db.bookings.push({ id: uuid(), type: "enquiry", name: "Sana Kapoor", phone: "9876599999", prop_id: propId, start_date: today(6), rent: 7000, status: "new", notes: "", created_at: iso(new Date()) });

  // rent rows: current + previous month, mixed payment states
  [monthKey(-1), monthKey(0)].forEach((mk, mi) => {
    db.tenants.forEach((t, ti) => {
      const bed = db.beds.find((b) => b.id === t.bed_id);
      const rec = {
        id: uuid(), tenant_id: t.id, month: mk, bed_rent: bed.rent, extras: 0,
        waiver_status: "none", waiver_amount: 0, waiver_note: "",
        status: "due", paid_amount: 0, paid_on: null, method: null, due_date: mk + "-05",
        created_at: iso(new Date()), updated_at: iso(new Date()),
      };
      if (mi === 0) { rec.status = "paid"; rec.paid_amount = bed.rent; rec.paid_on = mk + "-03"; rec.method = "UPI"; }
      else if (ti === 0) { rec.status = "partial"; rec.paid_amount = 4000; rec.paid_on = today(-1); rec.method = "Cash"; }
      else if (ti === 2) { rec.waiver_status = "pending"; rec.waiver_amount = 500; rec.waiver_note = "First month move-in discount"; }
      db.rent.push(rec);
    });
  });
  db.receipts.push({
    id: uuid(), no: "R-2026-0001", tenant_id: tArjun, rent_id: db.rent[3].id, amount: 4000,
    paid_on: today(-1), method: "Cash", note: "Rent " + monthKey(0) + " (part)", created_at: iso(new Date()),
  });
  receiptSeq = 1;

  // one flagged reading → shows in manager review + owner exceptions.
  // Both carry a stub "photo" (an SVG meter LCD) so the D4 review surface
  // has real evidence to render through the signed-URL path.
  const photo1 = "stub/readings/" + monthKey(0) + "/rm101-lcd.svg";
  const photo2 = "stub/readings/" + monthKey(0) + "/rm201-lcd.svg";
  photoStore.set(photo1, meterSvg("12330"));
  photoStore.set(photo2, meterSvg("1025?"));
  db.readings.push(
    { id: uuid(), room_id: room1, month: monthKey(0), prev: 12050, curr: 12330, rate: 9, status: "verified", confidence: 0.98, photo_url: photo1, extracted_value: 12330, amount: null, created_by: null, created_at: iso(new Date()), updated_at: iso(new Date()) },
    { id: uuid(), room_id: room2, month: monthKey(0), prev: 8010, curr: 10250, rate: 9, status: "flagged", confidence: 0.61, photo_url: photo2, extracted_value: 1025, amount: null, created_by: null, created_at: iso(new Date()), updated_at: iso(new Date()) },
  );
  db.charges.push({ id: uuid(), room_id: room1, month: monthKey(-1), tenant_id: tArjun, amount: 240, status: "applied", created_at: iso(new Date()) });

  const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  days.forEach((d, i) => db.meals_menu.push({ id: uuid(), day: d, breakfast: "Poha + tea", lunch: "Rajma chawal", dinner: "Mix veg + roti", created_at: iso(new Date()) }));
  db.meal_bookings.push(
    { id: uuid(), tenant_id: tArjun, date: today(0), meal: "lunch", status: "booked", created_at: iso(new Date()) },
    { id: uuid(), tenant_id: tArjun, date: today(0), meal: "dinner", status: "booked", created_at: iso(new Date()) },
  );
  db.meal_passes.push({ id: uuid(), guest_name: "Uncle Rao", meal: "dinner", date: today(-3), price: 90, paid: false, created_at: iso(new Date()) });

  db.complaints.push(
    { id: uuid(), tenant_id: tPriya, prop_id: propId, title: "AC leaking in Rm 201", details: "Water dripping on the bed corner", priority: "high", status: "in_progress", opened_on: today(-2), resolved_on: null, notes: [], created_at: iso(new Date()) },
    { id: uuid(), tenant_id: tArjun, prop_id: propId, title: "Geyser slow to heat", details: "", priority: "medium", status: "open", opened_on: today(0), resolved_on: null, notes: [], created_at: iso(new Date()) },
  );

  const st1 = uuid(), st2 = uuid(), st3 = uuid();
  db.staff.push(
    { id: st1, name: "Lata (cook)", role: "Cook", phone: "9000000001", salary: 9000, active: true, notes: "", created_at: iso(new Date()) },
    { id: st2, name: "Bharat (cleaner)", role: "Cleaner", phone: "9000000002", salary: 7000, active: true, notes: "", created_at: iso(new Date()) },
    { id: st3, name: "Suresh (manager)", role: "Manager", phone: "9000000003", salary: 15000, active: true, notes: "", created_at: iso(new Date()) },
  );
  db.attendance.push({ id: uuid(), staff_id: st1, date: today(0), status: "present", notes: "", created_at: iso(new Date()) });
  db.payrolls.push({ id: uuid(), staff_id: st1, month: monthKey(-1), amount: 9000, paid_on: monthKey(-1) + "-28", method: "Bank transfer", created_at: iso(new Date()) });
  db.expenses.push(
    { id: uuid(), category: "Groceries", amount: 12400, date: today(-4), note: "Monthly bulk", created_at: iso(new Date()) },
    { id: uuid(), category: "Repairs", amount: 1800, date: today(-9), note: "Geyser element", created_at: iso(new Date()) },
  );

  db.settings.push({ id: 1, pg_name: "Rama PG", owner_name: "Mayur", owner_vpa: "rama@upi", elec_rate: 9, meal_price: 90, created_at: iso(new Date()), updated_at: iso(new Date()) });

  // auth users + profiles
  const ownerUid = uuid(), mgrUid = uuid(), tenUid = uuid();
  users[ownerUid] = { id: ownerUid, email: "owner@pg.test", password: "owner1234", role: "owner", phone: null, tenantId: null };
  users[mgrUid] = { id: mgrUid, email: "manager@pg.test", password: "manager1234", role: "manager", phone: null, tenantId: null };
  users[tenUid] = { id: tenUid, email: null, password: null, role: "tenant", phone: "9876500013", tenantId: tArjun };
  db.profiles_stub = [
    { user_id: ownerUid, role: "owner", phone: null, tenant_id: null, property_ids: [propId] },
    { user_id: mgrUid, role: "manager", phone: null, tenant_id: null, property_ids: [propId] },
    { user_id: tenUid, role: "tenant", phone: "9876500013", tenant_id: tArjun, property_ids: [] },
  ];
}

function audit(entity, entityId, action, actorId, summary) {
  db.audit.push({ seq: ++auditSeq, entity, entity_id: entityId, action, actor: actorId || null, summary, ts: iso(new Date()) });
}

/* ---------- RLS emulation: tenant tokens only see their own rows ---------- */
const TENANT_SCOPED = {
  tenants: (rows, u) => rows.filter((r) => r.id === u.tenantId),
  rent: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  receipts: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  meal_bookings: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  complaints: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  agreements: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  charges: (rows, u) => rows.filter((r) => r.tenant_id === u.tenantId),
  audit: () => [],
  settings: (rows) => rows,
};

/* ---------- PostgREST-ish helpers ---------- */
function parseFilters(searchParams) {
  const filters = [];
  for (const [key, value] of searchParams) {
    if (["select", "order", "limit", "offset"].includes(key)) continue;
    const m = value.match(/^eq\.(.*)$/);
    if (m) filters.push([key, m[1]]);
  }
  return filters;
}
function applyFilters(rows, filters) {
  return rows.filter((r) => filters.every(([k, v]) => String(r[k]) === v));
}
function userFromReq(req) {
  const auth = req.headers.authorization || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const uid = sessions[token];
  return uid ? users[uid] : null;
}
function send(res, code, body, headers) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(code, Object.assign({ "content-type": "application/json" }, headers || {}));
  res.end(payload);
}

/* ---------- RPCs (mirror the D1 functions) ---------- */
function rpcRecordPayment(user, args) {
  const rent = db.rent.find((r) => r.id === args.p_rent_id);
  if (!rent) return sendErr(404, "Rent row not found");
  const tenant = db.tenants.find((t) => t.id === rent.tenant_id);
  const amount = Number(args.p_amount);
  if (!(amount > 0)) return sendErr(422, "Amount must be positive");
  rent.paid_amount = (Number(rent.paid_amount) || 0) + amount;
  rent.status = rent.paid_amount >= rent.bed_rent + (Number(rent.extras) || 0) ? "paid" : "partial";
  rent.paid_on = args.p_paid_on || today(0);
  rent.method = args.p_method || null;
  rent.updated_at = iso(new Date());
  const rcp = {
    id: uuid(), no: "R-" + new Date().getFullYear() + "-" + String(++receiptSeq).padStart(4, "0"),
    tenant_id: rent.tenant_id, rent_id: rent.id, amount, paid_on: rent.paid_on,
    method: rent.method, note: args.p_note || "", created_at: iso(new Date()),
  };
  db.receipts.push(rcp);
  audit("rent", rent.id, "payment", user.id, "Rent paid: " + (tenant ? tenant.name : "") + " · " + rent.month + " · ₹" + amount + " (" + rcp.no + ")");
  audit("receipts", rcp.id, "create", user.id, "Receipt issued: " + rcp.no + " · ₹" + amount);
  return rcp.id;
}
function rpcApproveWaiver(user, args) {
  const rent = db.rent.find((r) => r.id === args.p_rent_id);
  if (!rent) return sendErr(404, "Rent row not found");
  if (user.role !== "owner") return sendErr(403, "Only the owner can decide waivers");
  rent.waiver_status = args.p_approved ? "approved" : "rejected";
  rent.updated_at = iso(new Date());
  const tenant = db.tenants.find((t) => t.id === rent.tenant_id);
  audit("rent", rent.id, "approval", user.id, "Waiver " + (args.p_approved ? "approved" : "rejected") + ": " + (tenant ? tenant.name : "") + " · ₹" + rent.waiver_amount);
  return null;
}

/* ---------- D4 meter pipeline RPCs (mirror 00007_meter_pipeline.sql) ---------- */
function rpcReviewReading(user, args) {
  const rd = db.readings.find((r) => r.id === args.p_reading_id);
  if (!rd) return sendErr(404, "Reading not found");
  if (user.role === "tenant") return sendErr(403, "Not permitted");
  const action = args.p_action;
  if (!["approve", "correct", "reject"].includes(action)) return sendErr(422, "action must be approve, correct or reject");
  if (rd.status !== "flagged") return sendErr(409, "Only flagged readings can be reviewed (reading is " + rd.status + ")");
  if (action === "reject") {
    rd.status = "rejected";
    rd.reviewed_by = user.id; rd.reviewed_at = iso(new Date());
    audit("readings", rd.id, "approval", user.id, "Reading rejected — photo kept as evidence");
    return null;
  }
  if (action === "correct") {
    const v = Number(args.p_corrected_value);
    if (!Number.isInteger(v) || v < 0) return sendErr(422, "A correction needs a non-negative integer value");
    if (v < rd.prev) return sendErr(422, "Corrected reading " + v + " is below the previous reading " + rd.prev);
    rd.curr = v;
  }
  rd.status = "verified";
  rd.reviewed_by = user.id; rd.reviewed_at = iso(new Date());
  const verb = action === "approve" ? "approved" : action === "correct" ? "corrected" : "rejected";
  audit("readings", rd.id, "approval", user.id, "Flagged reading " + verb + ": meter " + rd.prev + " → " + rd.curr);
  return null;
}

function rpcPostReadingCharges(user, args) {
  const rd = db.readings.find((r) => r.id === args.p_reading_id);
  if (!rd) return sendErr(404, "Reading not found");
  if (rd.status !== "verified") return sendErr(409, "Charges post from verified readings only (reading is " + rd.status + ")");
  const rate = (db.settings[0] && db.settings[0].elec_rate) || 0;
  const units = rd.curr - rd.prev;
  const amount = Math.round(units * rate);
  const occupants = db.tenants.filter((t) => {
    const bed = db.beds.find((b) => b.id === t.bed_id);
    return t.status === "active" && bed && bed.room_id === rd.room_id;
  });
  if (!occupants.length) return sendErr(422, "No active tenants in room — nothing to charge");
  occupants.forEach((t) => {
    db.charges.push({
      id: uuid(), room_id: rd.room_id, month: rd.month, tenant_id: t.id,
      amount: Math.ceil(amount / occupants.length), status: "applied", created_at: iso(new Date()),
    });
  });
  rd.status = "charged";
  audit("readings", rd.id, "update", user.id,
    "Reading charged: " + units + " units · ₹" + amount + " split across " + occupants.length + " occupied bed(s)");
  return occupants.length;
}

/* ---------- meter-photo storage (dev stand-in for the private bucket) ---------- */
/* SVG "LCD photos" so the review surface has real evidence to render. */
const photoStore = new Map(); // path → svg bytes
const signedPaths = new Map(); // token → path (the dev "signed URL" registry)
function meterSvg(digits) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140" viewBox="0 0 320 140">' +
    '<rect width="320" height="140" fill="#1c1c1c"/>' +
    '<rect x="10" y="10" width="300" height="52" rx="6" fill="#0b0b0b" stroke="#3a3a3a"/>' +
    '<text x="160" y="50" text-anchor="middle" font-family="monospace" font-size="34" fill="#7cfc00" letter-spacing="6">' + digits + "</text>" +
    '<text x="160" y="104" text-anchor="middle" font-family="monospace" font-size="13" fill="#9a9a9a">kWh · meter photo (stub)</text>' +
    "</svg>";
}

function sendErr(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

/* ---------- auth endpoints ---------- */
function sessionFor(u) {
  const token = uuid();
  const refresh = uuid();
  sessions[token] = u.id;
  refreshTokens[refresh] = u.id;
  persistSessions();
  /* supabase-js's session xform only recognises a FLAT body carrying
     access_token + refresh_token + expires_in; nested {session} is ignored. */
  return {
    access_token: token, refresh_token: refresh, token_type: "bearer", expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: u.id, email: u.email, phone: u.phone, aud: "authenticated", role: "authenticated" },
  };
}
function handleAuth(req, res, url, body) {
  if (req.method === "POST" && url.pathname === "/auth/v1/token") {
    const grant = url.searchParams.get("grant_type");
    if (grant === "refresh_token") {
      const u = refreshTokens[body.refresh_token] && users[refreshTokens[body.refresh_token]];
      if (!u) return send(res, 400, { message: "Invalid refresh token" });
      return send(res, 200, sessionFor(u));
    }
    if (grant !== "password") return send(res, 400, { message: "grant not supported" });
    const u = Object.values(users).find((x) => x.email === body.email && x.password === body.password);
    if (!u) return send(res, 400, { message: "Invalid login credentials" });
    return send(res, 200, sessionFor(u));
  }
  if (req.method === "POST" && url.pathname === "/auth/v1/otp") {
    const phone = (body.phone || "").replace(/\D/g, "");
    const u = Object.values(users).find((x) => x.role === "tenant" && x.phone === phone);
    if (!u) return send(res, 400, { message: "This number is not on the PG's file." });
    return send(res, 200, {}); // stub: any 6-digit code verifies
  }
  if (req.method === "POST" && url.pathname === "/auth/v1/verify") {
    const phone = (body.phone || "").replace(/\D/g, "");
    const code = (body.token || "").replace(/\D/g, "");
    const u = Object.values(users).find((x) => x.role === "tenant" && x.phone === phone);
    if (!u || code.length !== 6) return send(res, 400, { message: "That code did not match." });
    return send(res, 200, sessionFor(u));
  }
  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    const u = userFromReq(req);
    if (!u) return send(res, 401, { message: "no session" });
    return send(res, 200, { id: u.id, email: u.email, phone: u.phone, aud: "authenticated", role: "authenticated" });
  }
  if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
    const auth = req.headers.authorization || "";
    delete sessions[auth.replace(/^Bearer\s+/i, "")];
    persistSessions();
    return send(res, 204, undefined);
  }
  return send(res, 404, { message: "auth route not stubbed" });
}

/* ---------- rest endpoints ---------- */
function tableOf(name) { return name === "profiles" ? db.profiles_stub : db[name]; }

function handleRest(req, res, url, body) {
  const u = userFromReq(req);
  if (!u) return send(res, 401, { message: "sign in first" });
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    const fn = url.pathname.replace("/rest/v1/rpc/", "");
    try {
      if (fn === "record_payment") return send(res, 200, rpcRecordPayment(u, body));
      if (fn === "approve_waiver") return send(res, 200, rpcApproveWaiver(u, body));
      if (fn === "review_reading") return send(res, 200, rpcReviewReading(u, body));
      if (fn === "post_reading_charges") return send(res, 200, rpcPostReadingCharges(u, body));
    } catch (err) { return send(res, err.code || 500, { message: err.message }); }
    return send(res, 404, { message: "rpc not stubbed: " + fn });
  }
  const table = url.pathname.replace("/rest/v1/", "").split("/")[0];
  const rows = tableOf(table);
  if (!rows) return send(res, 404, { message: "table not stubbed: " + table });
  const filters = parseFilters(url.searchParams);
  const order = url.searchParams.get("order");

  if (req.method === "GET") {
    let out = applyFilters(rows.slice(), filters);
    if (order) {
      const [col, opts] = order.split(".");
      out.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (opts && opts.includes("desc") ? -1 : 1));
    }
    const scope = TENANT_SCOPED[table];
    if (u.role === "tenant" && scope) out = scope(out, u);
    return send(res, 200, out);
  }
  if (req.method === "POST") {
    const rec = Object.assign({}, body);
    if (!rec.id || rec.id.startsWith("tmp_")) rec.id = uuid();
    rec.created_at = rec.created_at || iso(new Date());
    rows.push(rec);
    if (table !== "audit") audit(table, rec.id, "create", u.id, "created " + table + " record (stub)");
    return send(res, 201, [rec]);
  }
  if (req.method === "PATCH") {
    // optimistic concurrency: a pinned updated_at that matches nothing = conflict (0 rows)
    const matches = applyFilters(rows, filters);
    if (!matches.length) return send(res, 200, []);
    matches.forEach((r) => Object.assign(r, body, { updated_at: iso(new Date()) }));
    return send(res, 200, matches);
  }
  if (req.method === "DELETE") {
    const matches = applyFilters(rows, filters);
    matches.forEach((r) => rows.splice(rows.indexOf(r), 1));
    return send(res, 204, undefined);
  }
  return send(res, 405, { message: "method not stubbed" });
}

/* ---------- static files ---------- */
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/json" };
function serveStatic(res, rel) {
  const abs = path.join(ROOT, rel);
  if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    res.writeHead(404); res.end("not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(abs)] || "application/octet-stream" });
  res.end(fs.readFileSync(abs));
}

seed();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
    try {
      if (url.pathname.startsWith("/auth/")) return handleAuth(req, res, url, body);
      if (url.pathname.startsWith("/rest/")) return handleRest(req, res, url, body);
      if (url.pathname.startsWith("/storage/v1/object/sign/meter-photos/") && req.method === "POST") {
        /* dev stand-in for the private bucket: a token-gated signed path.
           The client POSTs /storage/v1/object/sign/meter-photos/<path> with
           {expiresIn} and prepends its storage base (…/storage/v1) to the
           returned signedURL, so both sides are relative to that base. */
        const u = userFromReq(req);
        if (!u) return send(res, 401, { message: "sign in first" });
        const token = uuid();
        const p = decodeURIComponent(url.pathname.replace("/storage/v1/object/sign/meter-photos/", ""));
        signedPaths.set(token, p);
        return send(res, 200, { signedURL: "/object/sign/meter-photos/" + p.split("/").map(encodeURIComponent).join("/") + "?token=" + token });
      }
      if (url.pathname.startsWith("/storage/v1/object/sign/meter-photos/")) {
        const token = (url.searchParams.get("token") || "");
        const p = decodeURIComponent(url.pathname.replace("/storage/v1/object/sign/meter-photos/", ""));
        if (!signedPaths.has(token) || signedPaths.get(token) !== p) {
          return send(res, 403, { message: "expired or unknown signed URL" });
        }
        const svg = photoStore.get(p);
        if (!svg) return send(res, 404, { message: "photo not found" });
        res.writeHead(200, { "content-type": "image/svg+xml" });
        return res.end(svg);
      }
      if (url.pathname === "/config.js") {
        // same origin serves the app and the API, so the dev config is
        // origin-relative — works on localhost and through a preview URL
        res.writeHead(200, { "content-type": "text/javascript" });
        return res.end('window.PGM_CONFIG = { supabaseUrl: window.location.origin, supabaseAnonKey: "dev-stub-key" };\n');
      }
      if (url.pathname === "/" || url.pathname === "/index.html") return serveStatic(res, "index.html");
      if (url.pathname === "/health") return send(res, 200, { ok: true });
      return serveStatic(res, url.pathname.slice(1));
    } catch (err) {
      return send(res, 500, { message: err.message });
    }
  });
}).listen(PORT, () => {
  const actual = server.address().port;
  console.log("PG Manager stub: http://localhost:" + actual +
    "  (owner@pg.test / owner1234 · tenant phone 9876500013, any code)");
});
