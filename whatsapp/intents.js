/* PG Manager V2 — D3: pure intent routing and reply text.
   No network, no I/O: message + profile shape in, intent + effect
   description + reply text out. The server wires these to the real
   store and Meta client; tests run them with plain objects.

   The balance and aggregate arithmetic mirrors the app exactly:
   store.js rentDue/rentBalance/isOverdue and dashboards.js
   collectedFor/expectedFor/occupancy — the parity the spec's
   acceptance criteria require. */
"use strict";

/* ---------- month + money helpers (ported from store.js:24–35, 291–300) ---------- */

function monthKey(d) {
  const dt = d instanceof Date ? d : (d ? new Date(d + "T00:00:00") : new Date());
  return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0");
}
function thisMonth() { return monthKey(); }

function todayISO(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + (offsetDays || 0));
  return d.toISOString().slice(0, 10);
}

/* Approved waiver reduces what's owed (store.js rentDue). */
function rentDue(rec) {
  const waived = rec.waiver_status === "approved" ? Number(rec.waiver_amount) || 0 : 0;
  return Math.max(0, Number(rec.due) - waived);
}
function rentBalance(rec) {
  return rentDue(rec) - (Number(rec.paid_amount) || 0);
}
function isOverdue(rec, today) {
  return rec.status !== "paid" && rentBalance(rec) > 0 && rec.due_date < today;
}

function fmtINR(n) { return "₹" + Number(n).toLocaleString("en-IN"); }

/* ---------- phone attribution ---------- */

/* WhatsApp sends E.164 without a plus ("919876500013"); the app stores
   whatever the operator typed ("9876500013"). Compare on the last 10
   digits — India numbers are 10 significant digits after the code —
   and require a minimum length so short strings can't collide. */
function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

/* ---------- webhook envelope extraction (pure shape checks) ---------- */

/* Meta's payload shape: entry[0].changes[0].value.messages[0] with
   from (sender wa id), type, text.body or media id. Returns null for
   anything that isn't a user message (statuses, system events). */
function extractMessage(payload) {
  try {
    const value = payload.entry[0].changes[0].value;
    const msg = value.messages && value.messages[0];
    if (!msg) return null;
    return {
      from: msg.from,
      type: msg.type,
      text: (msg.text && msg.text.body) || "",
      imageId: (msg.image && msg.image.id) || null,
      documentId: (msg.document && msg.document.id) || null,
    };
  } catch (_) {
    return null;
  }
}

/* ---------- intent routing ---------- */

const HELP_TEXT = [
  "I'm the " + "PG assistant bot. I understand:",
  "• balance / my due — your rent balance",
  "• paid — note a payment for the owner to confirm",
  "• menu — today's meals",
  "• book breakfast/lunch/dinner",
  "• cancel breakfast/lunch/dinner",
  "• pass <guest name> — buy a guest meal pass",
  "• a photo of your electricity meter",
  "• anything else — describe a problem (like a leaky tap) and I'll open a complaint",
].join("\n");

const UNKNOWN_REPLY = "Sorry, I couldn't find your number in our records. Please contact the PG manager.";

/* Route a parsed message to an intent. Owner analytics intents only
   exist for the owner profile; a tenant asking the same thing falls to
   help — never a number (the analytics invariant). */
function routeIntent(msg, profile) {
  if (!profile) return { intent: "unknown-sender" };
  const text = msg.text.trim().toLowerCase();

  /* Analytics vocabulary is owner-only: a tenant typing these phrases
     gets help — never a number and never a guessed complaint write. */
  const analyticsLike = /collected|collections|occupanc|trend|digest|hasn'?t paid|not paid|who.*owes|pending.*pay/;
  if (profile.role !== "owner" && analyticsLike.test(text)) return { intent: "help" };

  if (profile.role === "owner") {
    if (/collected|collections|collection/.test(text)) return { intent: "collections" };
    if (/hasn'?t paid|not paid|who.*owes|pending.*pay/.test(text)) return { intent: "who-unpaid" };
    if (/occupancy|occupied/.test(text)) return { intent: "occupancy" };
    if (/trend|vs|versus|compare/.test(text)) return { intent: "trend" };
    if (/digest/.test(text)) return { intent: "digest-preview" };
    return { intent: "help" };
  }

  if (msg.type === "image" || msg.type === "document") return { intent: "meter-photo" };
  if (msg.type !== "text") return { intent: "help" };

  if (/^(balance|my due|due|how much.*ow)/.test(text)) return { intent: "balance" };
  if (/^paid\b|i (have )?paid|payment (done|made)/.test(text) || msg.text.trim().toLowerCase().startsWith("paid")) {
    return { intent: "payment-note" };
  }
  if (/^menu\b/.test(text)) return { intent: "menu" };
  if (/^book\b/.test(text)) {
    const meal = /breakfast/.test(text) ? "breakfast" : /lunch/.test(text) ? "lunch" : /dinner/.test(text) ? "dinner" : null;
    return meal ? { intent: "book-meal", meal } : { intent: "help" };
  }
  if (/^cancel\b/.test(text)) {
    const meal = /breakfast/.test(text) ? "breakfast" : /lunch/.test(text) ? "lunch" : /dinner/.test(text) ? "dinner" : null;
    return meal ? { intent: "cancel-meal", meal } : { intent: "help" };
  }
  if (/^pass\b/.test(text)) {
    const guest = msg.text.trim().replace(/^pass\b\s*/i, "").trim();
    return { intent: "meal-pass", guest };
  }
  /* Any other sentence reads as a complaint (the spec: "my AC is leaking"
     opens a complaint). Short noise still gets help. */
  if (text.split(/\s+/).length >= 3) return { intent: "complaint", title: msg.text.trim().slice(0, 80) };
  return { intent: "help" };
}

/* ---------- reply text builders (pure: data in, string out) ---------- */

function balanceReply(rent, charges, month, tenantName) {
  if (!rent) return "Hi " + tenantName + ", no rent bill has been raised for " + month + " yet.";
  const chargeAmt = charges.reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const bal = rentBalance(rent) + chargeAmt;
  const dueBy = rent.due_date || month + "-05";
  if (bal <= 0) return "Hi " + tenantName + ", you're all set — " + month + " rent is fully paid. Thank you!";
  return "Hi " + tenantName + ", your " + month + " balance is " + fmtINR(bal) +
    " (due by " + dueBy + ")" + (chargeAmt ? ", including " + fmtINR(chargeAmt) + " charges" : "") + ".";
}

function paymentNoteReply(month, alreadyNoted) {
  if (alreadyNoted) return "Your " + month + " payment is already noted — the owner will confirm it and your receipt will follow.";
  return "Noted your " + month + " payment — the owner will confirm it and your receipt will follow.";
}

function complaintReply(complaintId) {
  return "Complaint #" + String(complaintId).slice(0, 8) + " recorded — the manager will follow up. You can quote this reference.";
}

/* D4: the reply is honest about the pipeline outcome — verified reads say
   so, flagged reads say the manager will check, and a photo without the
   OCR environment (or an unreadable one) falls back to the intake line. */
function meterPhotoReply(outcome) {
  if (!outcome) {
    return "Got your meter photo — it will be reviewed before it becomes a charge. Thank you!";
  }
  if (outcome.status === "verified") {
    return "Meter photo received — reading " + outcome.value + " looks good and will be processed automatically.";
  }
  if (outcome.status === "flagged") {
    return "Meter photo received — our reading (" + outcome.value + ") needs a manager to double-check it before it becomes a charge. Thank you!";
  }
  return "Got your meter photo — it will be reviewed before it becomes a charge. Thank you!";
}

function menuReply(menu) {
  if (!menu) return "No menu has been set for today yet.";
  return "Today's menu — breakfast: " + (menu.breakfast || "—") +
    " · lunch: " + (menu.lunch || "—") + " · dinner: " + (menu.dinner || "—") +
    ". Book with \"book lunch\".";
}

function bookMealReply(meal, date, ok) {
  if (ok) return "Booked " + meal + " for " + date + ".";
  return "You already have " + meal + " booked for " + date + ".";
}

function cancelMealReply(meal, date, ok) {
  if (ok) return "Cancelled " + meal + " for " + date + ".";
  return "No " + meal + " booking found for " + date + ".";
}

function mealPassReply(price, guest) {
  return "Guest pass for " + guest + " recorded — " + fmtINR(price) + " per plate, payable to the office.";
}

/* ---------- owner analytics (parity with dashboards.js:13–31) ---------- */

function collectedFor(rentRows, month) {
  return rentRows.filter((r) => r.month === month).reduce((s, r) => s + (Number(r.paid_amount) || 0), 0);
}
function expectedFor(rentRows, month) {
  return rentRows.filter((r) => r.month === month).reduce((s, r) => s + rentDue(r), 0);
}
function occupancy(beds, tenants) {
  const total = beds.filter((b) => b.status !== "maintenance").length;
  const used = tenants.filter((t) => t.status === "active").length;
  return { total, used, pct: total ? Math.round((used / total) * 100) : 0 };
}
function unpaidList(rentRows, tenants, month) {
  const nameOf = new Map(tenants.map((t) => [t.id, t.name]));
  return rentRows
    .filter((r) => r.month === month && r.status !== "paid" && rentBalance(r) > 0)
    .map((r) => ({ name: nameOf.get(r.tenant_id) || "unknown", amount: rentBalance(r) }));
}

/* Trend: collected totals per month, oldest first. */
function trendSeries(rentRows, months) {
  return months.map((m) => ({ month: m, collected: collectedFor(rentRows, m) }));
}

/* ---------- digest (ported from store.js buildDigest:340–366) ---------- */

/* Same exceptions as the MVP's buildDigest, over the Postgres shapes. */
function buildDigestExceptions(rows, now) {
  const { rentRows, complaints, readings, tenants } = rows;
  const today = now ? now.slice(0, 10) : todayISO();
  const mk = monthKey(now ? new Date(now) : new Date());
  const out = [];
  const daysBetween = (a, b) => Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);

  let overdueCount = 0, overdueAmt = 0, dueSoonCount = 0;
  rentRows.forEach((r) => {
    if (r.month !== mk || r.status === "paid") return;
    const bal = rentBalance(r);
    if (bal <= 0) return;
    if (isOverdue(r, today)) { overdueCount++; overdueAmt += bal; }
    else if (daysBetween(today, r.due_date) <= 3) dueSoonCount++;
  });
  if (overdueCount) out.push({ sev: "bad", label: overdueCount + " rent payment" + (overdueCount > 1 ? "s" : "") + " overdue — " + fmtINR(overdueAmt) + " pending" });
  if (dueSoonCount) out.push({ sev: "warn", label: dueSoonCount + " rent due within 3 days" });

  const openComplaints = complaints.filter((c) => c.status !== "resolved");
  const newComplaints = complaints.filter((c) => c.opened_on && daysBetween(c.opened_on, today) <= 2);
  if (newComplaints.length) out.push({ sev: "warn", label: newComplaints.length + " new complaint" + (newComplaints.length > 1 ? "s" : "") + " in last 2 days" });
  else if (openComplaints.length) out.push({ sev: "warn", label: openComplaints.length + " open complaint" + (openComplaints.length > 1 ? "s" : "") });

  const pendingWaivers = rentRows.filter((r) => r.waiver_status === "pending");
  if (pendingWaivers.length) out.push({ sev: "warn", label: pendingWaivers.length + " discount/waiver request" + (pendingWaivers.length > 1 ? "s" : "") + " awaiting approval" });

  const flaggedReadings = readings.filter((r) => r.status === "flagged");
  if (flaggedReadings.length) out.push({ sev: "warn", label: flaggedReadings.length + " meter reading" + (flaggedReadings.length > 1 ? "s" : "") + " flagged for review" });

  const unverified = tenants.filter((t) => t.status === "active" && (t.aadhaar_status !== "verified" || t.police_status !== "verified"));
  if (unverified.length) out.push({ sev: "warn", label: unverified.length + " tenant" + (unverified.length > 1 ? "s" : "") + " with pending verification (Aadhaar/police)" });

  /* OD-3: daily attendance summary — a good-news exception. Says who was
     marked (names, never scores or any face data) and by what method. */
  const attendanceRows = rows.attendance || [];
  if (attendanceRows.length) {
    const byName = attendanceRows.map((a) => (a.tenants && a.tenants.name) || "tenant");
    const faceCount = attendanceRows.filter((a) => a.method === "face").length;
    out.push({
      sev: "good",
      label: "Attendance: " + byName.length + " marked today (" +
        faceCount + " by face, " + (byName.length - faceCount) + " manual) — " +
        byName.join(", "),
    });
  }

  const dayAgo = new Date(new Date(now ? now : Date.now()).getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const moveIns = tenants.filter((t) => t.status === "active" && t.joined_on && t.joined_on >= dayAgo).length;
  const moveOuts = tenants.filter((t) => t.status === "checked_out" && t.checked_out_on && t.checked_out_on >= dayAgo).length;
  if (moveIns) out.push({ sev: "good", label: moveIns + " move-in" + (moveIns > 1 ? "s" : "") + " in last 24h" });
  if (moveOuts) out.push({ sev: "good", label: moveOuts + " move-out" + (moveOuts > 1 ? "s" : "") + " in last 24h" });

  return out;
}

function digestText(exceptions, month) {
  if (!exceptions.length) return "Good morning. Nothing needs attention this morning — " + month + " is quiet.";
  return "Good morning — " + month + " needs your attention:\n" +
    exceptions.map((e) => "• " + e.label).join("\n");
}

module.exports = {
  monthKey, thisMonth, todayISO, rentDue, rentBalance, isOverdue, fmtINR,
  normalizePhone, extractMessage, routeIntent, HELP_TEXT, UNKNOWN_REPLY,
  balanceReply, paymentNoteReply, complaintReply, meterPhotoReply, menuReply,
  bookMealReply, cancelMealReply, mealPassReply,
  collectedFor, expectedFor, occupancy, unpaidList, trendSeries,
  buildDigestExceptions, digestText,
};
