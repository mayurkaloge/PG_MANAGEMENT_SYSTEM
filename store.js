/* PG Manager — data layer.
   All data lives in one localStorage blob ("pgm-db-v1").
   LOCKED HISTORY: every mutation appends a snapshot to db.audit before saving.
   Audit entries are never edited or removed by the app; edits add new entries. */
"use strict";

const DB_KEY = "pgm-db-v1";
const ACTOR = "Owner";

/* ---------- helpers ---------- */
function uid(prefix) {
  return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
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

/* ---------- db ---------- */
let db = null;

function blankDB() {
  return {
    version: 1,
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
    mealsMenu: [],
    mealBookings: [],
    mealPasses: [],
    complaints: [],
    staff: [],
    attendance: [],
    payrolls: [],
    expenses: [],
    audit: [],
  };
}

function loadDB() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (raw) {
      db = Object.assign(blankDB(), JSON.parse(raw));
      return true;
    }
  } catch (err) {
    console.error("Could not read saved data, starting fresh:", err);
  }
  db = blankDB();
  return false;
}

function saveDB() {
  localStorage.setItem(DB_KEY, JSON.stringify(db));
}

/* Append to the locked history. Never call this with a mutation you don't save. */
function audit(entity, entityId, action, summary, data) {
  db.audit.push({
    seq: db.audit.length + 1,
    ts: nowISO(),
    actor: ACTOR,
    entity,
    entityId,
    action, // create | update | delete | payment | approval | note
    summary,
    data: data === undefined ? null : JSON.parse(JSON.stringify(data)),
  });
}

/**
 * Single mutation entry point for entity CRUD.
 * collection: db key; record: full new record.
 * action: create | delete | anything else (replaces the existing record —
 * updates, payments, approvals and notes all write a new version of the record).
 */
function commitRecord(collection, record, action, label) {
  const coll = db[collection];
  const rec = JSON.parse(JSON.stringify(record));
  if (action === "create") {
    coll.push(rec);
  } else if (action === "delete") {
    const i = coll.findIndex((r) => r.id === rec.id);
    if (i < 0) throw new Error("Record not found: " + rec.id);
    coll.splice(i, 1);
  } else {
    const i = coll.findIndex((r) => r.id === rec.id);
    if (i < 0) throw new Error("Record not found: " + rec.id);
    coll[i] = rec;
  }
  audit(collection, rec.id, action, label, rec);
  saveDB();
}

function logAction(entity, entityId, action, summary, data) {
  audit(entity, entityId, action, summary, data);
  saveDB();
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

/* Rent record for tenant+month, created on demand from the bed rent. */
function ensureRentRecord(tenantId, month) {
  const mk = month || thisMonth();
  let rec = db.rent.find((r) => r.tenantId === tenantId && r.month === mk);
  if (rec) return rec;
  const tenant = byId("tenants", tenantId);
  if (!tenant) return null;
  const bed = tenant.bedId ? byId("beds", tenant.bedId) : null;
  rec = {
    id: uid("rent"),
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
  db.rent.push(rec);
  audit("rent", rec.id, "create", "Rent generated for " + (tenant.name || "tenant") + " · " + fmtMonth(mk) + " · " + fmtINR(rec.due), rec);
  saveDB();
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
function isOverdue(rec) {
  return rec.status !== "paid" && rentBalance(rec) > 0 && rec.dueDate < todayISO();
}
function nextReceiptNo() {
  const max = db.receipts.reduce((m, r) => Math.max(m, Number(String(r.no).replace(/\D/g, "")) || 0), 0);
  return "RCP-" + String(max + 1).padStart(4, "0");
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

  const unverified = activeTenants().filter((t) => t.aadhaarStatus !== "verified" || t.policeStatus !== "verified");
  if (unverified.length) out.push({ sev: "warn", label: unverified.length + " tenant" + (unverified.length > 1 ? "s" : "") + " with pending verification (Aadhaar/police)", tab: "tenants" });

  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const moves = db.audit.filter((a) => a.ts >= dayAgo && (a.action === "create" || a.summary) && a.entity === "tenants");
  const moveIns = moves.filter((a) => a.action === "create").length;
  const moveOuts = moves.filter((a) => a.summary && a.summary.indexOf("checked out") >= 0).length;
  if (moveIns) out.push({ sev: "good", label: moveIns + " move-in" + (moveIns > 1 ? "s" : "") + " in last 24h", tab: "tenants" });
  if (moveOuts) out.push({ sev: "good", label: moveOuts + " move-out" + (moveOuts > 1 ? "s" : "") + " in last 24h", tab: "tenants" });

  return out;
}

/* ---------- demo data ---------- */
function loadDemoData() {
  db = blankDB();
  Object.assign(db.settings, {
    pgName: "Sunrise Residency PG",
    ownerName: "Demo Owner",
    ownerVpa: "demoowner@upi",
    elecRate: 10,
    mealPrice: 80,
  });

  const prop = { id: uid("prop"), name: "Sunrise Residency PG", address: "12, 3rd Cross, Indiranagar, Bengaluru", notes: "" };
  db.properties.push(prop);
  audit("properties", prop.id, "create", "Property added: " + prop.name, prop);

  const roomDefs = [
    { name: "Room 101 · Ground", rent: 7500, beds: ["1A", "1B", "1C"] },
    { name: "Room 102 · Ground", rent: 7000, beds: ["2A", "2B"] },
    { name: "Room 201 · First", rent: 8500, beds: ["3A", "3B"] },
  ];
  roomDefs.forEach((rd, ri) => {
    const room = { id: uid("room"), propId: prop.id, name: rd.name, rent: rd.rent };
    db.rooms.push(room);
    audit("rooms", room.id, "create", "Room added: " + room.name, room);
    rd.beds.forEach((bl) => {
      const bed = { id: uid("bed"), roomId: room.id, label: bl, status: "vacant", rent: rd.rent };
      db.beds.push(bed);
      audit("beds", bed.id, "create", "Bed added: " + bl + " in " + room.name, bed);
    });
  });

  const mkTenant = (name, phone, bedLabel, joined, aadhaar, police) => {
    const bed = db.beds.find((b) => b.label === bedLabel);
    bed.status = "occupied";
    const t = {
      id: uid("ten"), name, phone, bedId: bed.id,
      joinedOn: joined, status: "active",
      aadhaarStatus: aadhaar, policeStatus: police,
      aadhaarRef: aadhaar === "verified" ? "eKYC ref " + Math.random().toString(36).slice(2, 8).toUpperCase() : "",
      policeRef: police === "verified" ? "PV ref " + Math.random().toString(36).slice(2, 8).toUpperCase() : "",
      notes: "",
    };
    db.tenants.push(t);
    audit("tenants", t.id, "create", "Tenant moved in: " + name + " (bed " + bedLabel + ")", t);
    return t;
  };
  const today = todayISO();
  const ago = (n) => monthKey(today) + "-" + String(Math.max(1, new Date().getDate() - n)).padStart(2, "0");
  mkTenant("Rahul Verma", "9876500011", "1A", ago(120), "verified", "verified");
  mkTenant("Sana Sheikh", "9876500012", "1B", ago(60), "verified", "submitted");
  mkTenant("Arjun Nair", "9876500013", "2A", ago(30), "submitted", "pending");
  mkTenant("Meera Iyer", "9876500014", "3A", ago(10), "pending", "pending");

  // rent history: last month all paid, this month mixed
  const lastMk = monthKey(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15));
  db.tenants.forEach((t) => {
    const bed = byId("beds", t.bedId);
    const past = {
      id: uid("rent"), tenantId: t.id, month: lastMk, due: bedRent(bed), paidAmount: bedRent(bed),
      status: "paid", dueDate: lastMk + "-05", paidOn: lastMk + "-04", method: "UPI", waiverStatus: "none",
      waiverAmount: 0, waiverNote: "", notes: "",
    };
    db.rent.push(past);
    const rcp = {
      id: uid("rcp"), no: nextReceiptNo(), tenantId: t.id, rentId: past.id, amount: bedRent(bed),
      paidOn: lastMk + "-04", method: "UPI", note: "Rent " + fmtMonth(lastMk),
    };
    db.receipts.push(rcp);
    audit("rent", past.id, "payment", "Rent paid: " + t.name + " · " + fmtMonth(lastMk) + " · " + fmtINR(past.paidAmount) + " (" + rcp.no + ")", past);
  });
  const tenantsNow = db.tenants.slice();
  ensureMonthRecords(thisMonth());
  // leave some unpaid/overdue for the digest demo
  const r1 = db.rent.find((r) => r.tenantId === tenantsNow[1].id && r.month === thisMonth());
  r1.dueDate = today; // due today
  const r2 = db.rent.find((r) => r.tenantId === tenantsNow[2].id && r.month === thisMonth());
  r2.dueDate = ago(6); // overdue
  // one pending waiver request
  const r3 = db.rent.find((r) => r.tenantId === tenantsNow[3].id && r.month === thisMonth());
  r3.waiverStatus = "pending";
  r3.waiverAmount = 500;
  r3.waiverNote = "Joined mid-month, first week adjustment requested";
  audit("rent", r3.id, "note", "Waiver requested: " + tenantsNow[3].name + " · " + fmtINR(500) + " — awaiting approval", r3);
  saveDB();

  // agreement for first tenant
  const t0 = tenantsNow[0];
  const ag = {
    id: uid("agr"), tenantId: t0.id, startDate: t0.joinedOn,
    endDate: monthKey(t0.joinedOn) + "-28", rent: bedRent(byId("beds", t0.bedId)), deposit: 15000,
    terms: "Monthly rent due by the 5th. One month notice. Meals included, electricity split per room.",
    signedName: t0.name, signedAt: t0.joinedOn + "T10:30:00", method: "consent", consent: true,
  };
  db.agreements.push(ag);
  audit("agreements", ag.id, "create", "Agreement e-signed: " + t0.name + " · " + fmtINR(ag.rent) + "/month", ag);

  // meals: weekly menu + a few bookings + guest passes
  const menu = [
    ["Mon", "Poha, tea", "Rice, sambar, veg curry", "Chapati, dal, sabzi"],
    ["Tue", "Idli, chutney", "Rice, rasam, poriyal", "Chapati, paneer sabzi"],
    ["Wed", "Upma, tea", "Curd rice, pickle", "Rice, dal, fry"],
    ["Thu", "Dosa, sambar", "Rice, sambar, beans", "Chapati, rajma"],
    ["Fri", "Upma, fruit", "Rice, coconut curry", "Veg pulao, raita"],
    ["Sat", "Pongal, tea", "Rice, sambar, papad", "Chapati, chole"],
    ["Sun", "Bread, eggs", "Veg biryani, raita", "Rice, curd, bhindi"],
  ];
  menu.forEach((m) => db.mealsMenu.push({ id: uid("menu"), day: m[0], breakfast: m[1], lunch: m[2], dinner: m[3] }));
  db.mealBookings.push(
    { id: uid("mb"), tenantId: tenantsNow[0].id, date: today, meal: "dinner", status: "booked" },
    { id: uid("mb"), tenantId: tenantsNow[1].id, date: today, meal: "dinner", status: "booked" },
    { id: uid("mb"), tenantId: tenantsNow[0].id, date: today, meal: "lunch", status: "booked" }
  );
  db.mealPasses.push(
    { id: uid("mp"), guestName: "Guest of Rahul (family visit)", date: today, meal: "dinner", price: 80, paid: true },
    { id: uid("mp"), guestName: "Walk-in guest", date: ago(2), meal: "lunch", price: 80, paid: true }
  );

  // complaints
  const c1 = { id: uid("cmp"), tenantId: tenantsNow[1].id, propId: prop.id, title: "Geyser not heating in Room 101", details: "Water stays cold in the morning.", priority: "high", status: "open", openedOn: today, resolvedOn: null, notes: [] };
  const c2 = { id: uid("cmp"), tenantId: tenantsNow[2].id, propId: prop.id, title: "Corridor light flickering", details: "", priority: "low", status: "resolved", openedOn: ago(9), resolvedOn: ago(7), notes: [{ ts: ago(7) + "T09:00:00", text: "Electrician replaced tube light." }] };
  db.complaints.push(c1, c2);
  audit("complaints", c1.id, "create", "Complaint opened: " + c1.title, c1);
  audit("complaints", c2.id, "create", "Complaint opened: " + c2.title, c2);
  audit("complaints", c2.id, "update", "Complaint resolved: " + c2.title, c2);

  // staff + attendance + payroll
  const warden = { id: uid("stf"), name: "Lakshmi (Cook)", role: "Cook", salary: 12000, joinedOn: ago(400), active: true };
  const cleaner = { id: uid("stf"), name: "Ramesh (Cleaning)", role: "Housekeeping", salary: 8000, joinedOn: ago(200), active: true };
  db.staff.push(warden, cleaner);
  audit("staff", warden.id, "create", "Staff added: " + warden.name + " (" + warden.role + ")", warden);
  audit("staff", cleaner.id, "create", "Staff added: " + cleaner.name + " (" + cleaner.role + ")", cleaner);
  for (let i = 1; i <= 3; i++) {
    const d = new Date(); d.setDate(d.getDate() - i + 1);
    const iso = d.toISOString().slice(0, 10);
    db.attendance.push({ id: uid("att"), staffId: warden.id, date: iso, status: "present" });
    db.attendance.push({ id: uid("att"), staffId: cleaner.id, date: iso, status: i === 3 ? "leave" : "present" });
  }
  const lastPay = { id: uid("pay"), staffId: warden.id, month: lastMk, amount: 12000, paidOn: lastMk + "-01" };
  db.payrolls.push(lastPay);
  audit("payrolls", lastPay.id, "payment", "Salary paid: " + warden.name + " · " + fmtMonth(lastMk) + " · " + fmtINR(12000), lastPay);

  // expenses + a meter reading
  db.expenses.push(
    { id: uid("exp"), date: ago(4), category: "Groceries", note: "Monthly provision stock", amount: 18500 },
    { id: uid("exp"), date: ago(6), category: "Repairs", note: "Plumbing fix, Room 102", amount: 1200 },
    { id: uid("exp"), date: ago(12), category: "Internet", note: "Monthly WiFi", amount: 999 }
  );
  const room1 = db.rooms[0];
  const reading = { id: uid("read"), roomId: room1.id, month: monthKey(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15)), prev: 4210, curr: 4438, rate: 10 };
  db.readings.push(reading);
  audit("readings", reading.id, "create", "Meter reading: " + room1.name + " · " + fmtMonth(reading.month) + " · 228 units", reading);

  // bookings / waitlist
  db.bookings.push(
    { id: uid("bkg"), type: "enquiry", name: "Karthik Rao", phone: "9900112233", propId: prop.id, startDate: monthKey(today) + "-15", rent: 7500, status: "new", notes: "Called from JustDial, wants single bed." },
    { id: uid("bkg"), type: "waitlist", name: "Divya Menon", phone: "9900445566", propId: prop.id, startDate: monthKey(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 15)), rent: 7000, status: "confirmed", notes: "Waits for a ladies' bed next month." }
  );
  audit("bookings", db.bookings[0].id, "create", "Enquiry: Karthik Rao", db.bookings[0]);
  audit("bookings", db.bookings[1].id, "create", "Waitlist: Divya Menon", db.bookings[1]);

  saveDB();
}

/* ---------- export / import ---------- */
function exportJSON() {
  const blob = new Blob([JSON.stringify(db, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "pg-manager-backup-" + todayISO() + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function importJSON(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.audit)) {
          throw new Error("Not a PG Manager backup file.");
        }
        db = Object.assign(blankDB(), parsed);
        saveDB();
        resolve();
      } catch (err) { reject(err); }
    };
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.readAsText(file);
  });
}

loadDB();
