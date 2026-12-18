/* PG Manager V2 — D2: per-role dashboards.
   Login decides the single screen you land on; everything else is drill-down.
   Shapes follow the spec's low-fi mock:
     owner   — money first: collected vs due, occupancy, the day's exceptions
     manager — today's operations only, flagged readings one tap from review
     tenant  — themselves and nothing else; balance, meals, receipts, complaints */
"use strict";

/* Shared view registry — declared here because dashboards.js loads before
   app.js and both register into the same object (global lexical scope). */
const Views = {};

function collectedFor(month) {
  return db.rent.filter((r) => r.month === month).reduce((s, r) => s + (Number(r.paidAmount) || 0), 0);
}
function expectedFor(month) {
  return db.rent.filter((r) => r.month === month).reduce((s, r) => s + rentDue(r), 0);
}
function overdueRent() {
  let n = 0, amt = 0;
  db.rent.forEach((r) => {
    if (r.month !== thisMonth()) return;
    const bal = rentBalance(r);
    if (r.status !== "paid" && bal > 0 && isOverdue(r)) { n++; amt += bal; }
  });
  return { n, amt };
}
function goRoute(route) { location.hash = "#/" + route; }

function dashHeader(title, sub) {
  return '<div class="card dash-head"><h2>' + esc(title) + "</h2><p class=\"sub\">" + esc(sub) + "</p>";
}

/* ---------- owner: money first ---------- */
Views.dash = (root) => {
  const profile = currentProfile();
  if (profile.role === "owner") return Views.ownerDash(root);
  if (profile.role === "manager") return Views.managerDash(root);
  return Views.tenantDash(root);
};

/* Open a list already filtered, e.g. Rent → "Not paid". */
function goFiltered(route, filter) {
  if (typeof pageMem === "function") { const m = pageMem(route); m.filter = filter; m.q = ""; }
  goRoute(route);
}

Views.ownerDash = (root) => {
  ensureMonthRecords(thisMonth());
  const mk = thisMonth();
  const occ = occupancy();
  const collected = collectedFor(mk);
  const due = Math.max(0, expectedFor(mk) - collected);
  const rows = db.rent.filter((r) => r.month === mk);
  const unpaid = rows.filter((r) => rentBalance(r) > 0);
  const owed = owedRows(mk);
  const owedAmt = owed.reduce((a, r) => a + rentBalance(r), 0);
  const owedPeople = new Set(owed.map((r) => r.tenantId)).size;
  const late = owed.filter((r) => isOverdue(r));
  const lateFor = new Set(late.map((r) => r.tenantId)).size;
  const flagged = db.readings.filter((r) => r.status === "flagged").length;
  const asks = rows.filter((r) => r.waiverStatus === "pending").length;
  const openC = db.complaints.filter((c) => c.status !== "resolved").length;
  const unverified = activeTenants().filter((t) => t.aadhaarStatus !== "verified" || t.policeStatus !== "verified").length;
  const newEnq = db.bookings.filter((b) => b.status === "new").length;
  const pastLeave = leavingTenants(-1);
  const soonLeave = leavingTenants(30).filter((t) => daysUntil(t.leavingOn) >= 0);
  const empty = Math.max(0, occ.total - occ.used);

  const wrap = h("<div></div>");
  wrap.appendChild(statStrip([
    { v: fmtINR(collected), k: "collected in " + monthShort(mk), cls: "good", onClick: () => goFiltered("rent", "paid") },
    { v: fmtINR(owedAmt), k: "still to collect · " + owedPeople + (owedPeople === 1 ? " tenant" : " tenants"), cls: owedAmt ? "bad" : "good", onClick: () => goFiltered("rent", "unpaid") },
    { v: occ.used + "/" + occ.total, k: "beds filled", href: "#/properties" },
    { v: empty, k: "empty beds", cls: empty ? "warn" : "good", href: "#/properties" },
  ]));

  // one list of jobs, each a big row that opens the right list
  const ex = h('<div class="card"><h2>Needs attention</h2><div class="todolist"></div></div>');
  const tl = ex.querySelector(".todolist");
  const jobs = [
    lateFor && { sev: "bad", n: lateFor, text: "tenant" + (lateFor > 1 ? "s" : "") + " late with rent", sub: fmtINR(late.reduce((a, r) => a + rentBalance(r), 0)) + " pending" + (late.some((r) => r.month < mk) ? ", incl. earlier months" : ""), go: () => goFiltered("rent", "unpaid") },
    asks && { sev: "warn", n: asks, text: "discount request" + (asks > 1 ? "s" : "") + " to approve", go: () => goFiltered("rent", "asks") },
    openC && { sev: "warn", n: openC, text: "repair" + (openC > 1 ? "s" : "") + " / complaint" + (openC > 1 ? "s" : "") + " open", go: () => goRoute("complaints") },
    flagged && { sev: "warn", n: flagged, text: "meter reading" + (flagged > 1 ? "s" : "") + " to check", go: () => goRoute("electricity") },
    unverified && { sev: "warn", n: unverified, text: "tenant" + (unverified > 1 ? "s" : "") + " not verified yet", sub: "Aadhaar or police", go: () => goFiltered("tenants", "unverified") },
    pastLeave.length && { sev: "bad", n: pastLeave.length, text: pastLeave.length > 1 ? "tenants past their leaving date" : "tenant past their leaving date", sub: "Check out or change the date", go: () => goFiltered("tenants", "leaving") },
    soonLeave.length && { sev: "warn", n: soonLeave.length, text: soonLeave.length > 1 ? "tenants leaving in the next 30 days" : "tenant leaving in the next 30 days", sub: soonLeave.length + (soonLeave.length > 1 ? " beds" : " bed") + " to fill · first on " + fmtDate(soonLeave[0].leavingOn), go: () => goFiltered("tenants", "leaving") },
    newEnq && { sev: "good", n: newEnq, text: "new enquir" + (newEnq > 1 ? "ies" : "y") + " for a bed", go: () => goRoute("bookings") },
  ].filter(Boolean);
  jobs.forEach((j) => {
    const row = h('<button type="button" class="todorow sev-' + j.sev + '"><span class="tn">' + j.n + '</span><span class="grow"><span class="tt">' + esc(j.text) + "</span>" +
      (j.sub ? '<span class="ts">' + esc(j.sub) + "</span>" : "") + '</span><span class="chev" aria-hidden="true">›</span></button>');
    row.addEventListener("click", j.go);
    tl.appendChild(row);
  });
  const checklist = onboardingChecklistHTML(db);
  if (checklist) {
    const oc = h('<div class="onboardingcard">' + checklist + "</div>");
    oc.querySelectorAll(".onboarding-step").forEach((line) => {
      line.addEventListener("click", () => goRoute(line.getAttribute("data-route")));
    });
    tl.appendChild(oc);
  }
  if (!jobs.length && !checklist) tl.appendChild(h('<div class="empty">✅ All done. Nothing needs you today.</div>'));
  wrap.appendChild(homeGrid(ex, "owner"));
  root.appendChild(wrap);
};

/* ---------- manager: the same calm Home, with the day's jobs ---------- */
Views.managerDash = (root) => {
  ensureMonthRecords(thisMonth());
  const mk = thisMonth();
  const today = todayISO();
  const occ = occupancy();
  const rows = db.rent.filter((r) => r.month === mk);
  const unpaid = rows.filter((r) => rentBalance(r) > 0);
  const owed = owedRows(mk);
  const due = owed.reduce((a, r) => a + rentBalance(r), 0);
  const owedPeople = new Set(owed.map((r) => r.tenantId)).size;
  const late = owed.filter((r) => isOverdue(r));
  const lateFor = new Set(late.map((r) => r.tenantId)).size;
  const empty = Math.max(0, occ.total - occ.used);
  const openC = db.complaints.filter((c) => c.status !== "resolved").length;
  const meterLeft = roomsMissingMeter(mk).length;
  const staffLeft = db.staff.filter((s) => s.active && !db.attendance.find((a) => a.staffId === s.id && a.date === today)).length;
  const unverified = activeTenants().filter((t) => t.aadhaarStatus !== "verified" || t.policeStatus !== "verified").length;
  const newEnq = db.bookings.filter((b) => b.status === "new").length;
  const pastLeave = leavingTenants(-1);
  const soonLeave = leavingTenants(30).filter((t) => daysUntil(t.leavingOn) >= 0);

  const wrap = h("<div></div>");
  wrap.appendChild(statStrip([
    { v: fmtINR(due), k: "still to collect · " + owedPeople + (owedPeople === 1 ? " tenant" : " tenants"), cls: due ? "bad" : "good", onClick: () => goFiltered("rent", "unpaid") },
    { v: empty, k: "empty beds", cls: empty ? "warn" : "good", href: "#/properties" },
  ]));
  const ex = h('<div class="card"><h2>Your jobs today</h2><div class="todolist"></div></div>');
  todoRows(ex.querySelector(".todolist"), [
    lateFor && { sev: "bad", n: lateFor, text: "tenant" + (lateFor > 1 ? "s" : "") + " late with rent", sub: "Collect " + fmtINR(late.reduce((a, r) => a + rentBalance(r), 0)) + (late.some((r) => r.month < mk) ? ", incl. earlier months" : ""), go: () => goFiltered("rent", "unpaid") },
    staffLeft && { sev: "warn", n: staffLeft, text: "staff attendance to mark", go: () => goRoute("staff") },
    openC && { sev: "warn", n: openC, text: "repair" + (openC > 1 ? "s" : "") + " / complaint" + (openC > 1 ? "s" : "") + " open", go: () => goRoute("complaints") },
    meterLeft && { sev: "warn", n: meterLeft, text: meterLeft > 1 ? "rooms need a meter photo" : "room needs a meter photo", sub: "Tap to pick a room and take the photo", go: () => meterPhotoFlow() },
    unverified && { sev: "warn", n: unverified, text: "tenant" + (unverified > 1 ? "s" : "") + " not verified yet", sub: "Collect Aadhaar / police form", go: () => goFiltered("tenants", "unverified") },
    pastLeave.length && { sev: "bad", n: pastLeave.length, text: pastLeave.length > 1 ? "tenants past their leaving date" : "tenant past their leaving date", sub: "Check out or change the date", go: () => goFiltered("tenants", "leaving") },
    soonLeave.length && { sev: "warn", n: soonLeave.length, text: soonLeave.length > 1 ? "tenants leaving in the next 30 days" : "tenant leaving in the next 30 days", sub: soonLeave.length + (soonLeave.length > 1 ? " beds" : " bed") + " to fill · first on " + fmtDate(soonLeave[0].leavingOn), go: () => goFiltered("tenants", "leaving") },
    newEnq && { sev: "good", n: newEnq, text: "new enquir" + (newEnq > 1 ? "ies" : "y") + " for a bed", go: () => goRoute("bookings") },
  ], "✅ All done. Nothing pending today.");
  wrap.appendChild(homeGrid(ex, "manager"));
  root.appendChild(wrap);
};

/* Home on a wide screen: the jobs on the left; on the right, the things
   people do most (one tap each) and every PG at a glance. On a phone the
   same cards simply stack under the jobs. */
function homeGrid(jobsCard, role) {
  const grid = h('<div class="homegrid"></div>');
  grid.appendChild(jobsCard);
  const side = h('<div class="homeside"></div>');

  const qa = h('<div class="card"><h2>Quick actions</h2><div class="quickgrid"></div></div>');
  const acts = [
    ["➕", "Add tenant", () => addTenantForm()],
    ["₹", "Record payment", () => goFiltered("rent", "unpaid")],
    ["📝", "New enquiry", () => bookingForm(null, () => render())],
    ["📷", "Meter photo", () => meterPhotoFlow()],
    ["🔧", "Log complaint", () => runSearchItem({ href: "#/complaints", action: { click: "#addC" } })],
    role === "owner" ? ["📊", "Monthly report", () => goRoute("report")] : ["🧑‍🍳", "Staff attendance", () => goRoute("staff")],
  ];
  acts.forEach(([ico, label, fn]) => {
    const b = h('<button type="button" class="quickbtn"><span class="qi" aria-hidden="true">' + ico + '</span><span>' + esc(label) + "</span></button>");
    b.addEventListener("click", fn);
    qa.querySelector(".quickgrid").appendChild(b);
  });
  side.appendChild(qa);

  const props = db.properties.slice().sort((a, b) => a.name.localeCompare(b.name));
  if (props.length) {
    const pc = h('<div class="card"><h2>' + (props.length > 1 ? "Your PGs" : "Your PG") + '</h2><div class="pglist"></div></div>');
    props.forEach((p) => {
      const st = placeStats(bedsOfProp(p.id));
      const pct = st.beds ? Math.round((st.occupied / st.beds) * 100) : 0;
      pc.querySelector(".pglist").appendChild(h('<a class="pgrow" href="#/properties/' + esc(p.id) + '">' +
        '<span class="top"><span class="t">' + esc(p.name) + '</span><span class="n">' + st.occupied + "/" + st.beds + " beds</span></span>" +
        '<span class="bar" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' +
        '<span class="d">' + (!st.beds ? "No beds added yet" : (st.empty ? st.empty + " empty" : "Full") + (st.unpaid ? ' · <b class="due">' + fmtINR(st.unpaid) + " not paid</b>" : st.occupied ? " · rent all paid" : "")) + "</span></a>"));
    });
    side.appendChild(pc);
  }
  grid.appendChild(side);
  return grid;
}

/* "Dec" — which month the rent figures are for */
function monthShort(mk) { return new Date(mk + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short" }); }

/* Big tappable job rows: number, what it is, one hint, › */
function todoRows(tl, jobs, emptyText) {
  jobs = jobs.filter(Boolean);
  jobs.forEach((j) => {
    const row = h('<button type="button" class="todorow sev-' + j.sev + '"><span class="tn">' + j.n + '</span><span class="grow"><span class="tt">' + esc(j.text) + "</span>" +
      (j.sub ? '<span class="ts">' + esc(j.sub) + "</span>" : "") + '</span><span class="chev" aria-hidden="true">›</span></button>');
    row.addEventListener("click", j.go);
    tl.appendChild(row);
  });
  if (!jobs.length && emptyText) tl.appendChild(h('<div class="empty">' + esc(emptyText) + "</div>"));
  return jobs.length;
}

/* ---------- tenant: themselves and nothing else ---------- */
Views.tenantDash = (root) => {
  const profile = currentProfile();
  const t = myTenantId() ? byId("tenants", myTenantId()) : null;
  if (!t) {
    root.appendChild(h('<div class="card"><div class="empty">Your tenant record is not linked yet. Ask the PG owner to connect your account.</div></div>'));
    return;
  }
  const bed = t.bedId ? byId("beds", t.bedId) : null;
  const room = bed ? byId("rooms", bed.roomId) : null;
  const mk = thisMonth();
  const r = db.rent.find((x) => x.tenantId === t.id && x.month === mk);
  const bal = r ? rentBalance(r) : null;

  const wrap = h("<div></div>");
  const head = h(dashHeader("Hi, " + esc(t.name.split(" ")[0]), (room ? esc(room.name) + " · bed " + esc(bed.label) + " · " : "") + "joined " + fmtDate(t.joinedOn)) + "</div>");
  head.appendChild(h('<div class="d">Aadhaar e-KYC: ' + verifPill(t.aadhaarStatus) + " &nbsp; Police: " + verifPill(t.policeStatus) + "</div>"));
  wrap.appendChild(head);

  // rent + pay
  const rc = h('<div class="card"><h2>Your rent · ' + fmtMonth(mk) + '</h2><div class="grid2 wide"></div></div>');
  const rg = rc.querySelector(".grid2");
  rg.appendChild(h('<div class="stat ' + (bal == null || bal > 0 ? "warn" : "good") + '"><div class="v">' + (bal == null ? "—" : fmtINR(bal)) + '</div><div class="k">' + (bal == null ? "no bill yet this month" : bal > 0 ? "balance due by " + fmtDate(r.dueDate) : "paid — thank you!") + "</div></div>"));
  rg.appendChild(h('<div class="stat"><div class="v">' + fmtDate(mk + "-05") + '</div><div class="k">next due date</div></div>'));
  wrap.appendChild(rc);
  if (r && bal > 0 && db.settings.ownerVpa) {
    const payBar = h('<div class="card"><div class="actions" style="display:flex;gap:8px;flex-wrap:wrap"></div></div>');
    const payBtn = h('<button class="btn primary">Pay ' + fmtINR(bal) + " via UPI</button>");
    payBtn.addEventListener("click", () => {
      window.location.href = upiLink(r);
      setTimeout(() => toast("Opening UPI app — payment goes straight to " + db.settings.ownerVpa), 300);
    });
    payBar.querySelector(".actions").appendChild(payBtn);
    if (r.waiverStatus === "pending") payBar.appendChild(h('<p class="mutetext">Waiver of ' + fmtINR(r.waiverAmount) + " requested — awaiting owner approval.</p>"));
    wrap.appendChild(payBar);
  }

  // meals — book or cancel today's own
  const meals = db.mealBookings.filter((x) => x.tenantId === t.id && x.date === todayISO() && x.status === "booked");
  const mc = h('<div class="card"><h2>Today\'s meals</h2><p class="sub">' + (meals.length ? esc(meals.map((x) => x.meal).join(", ")) : "nothing booked for today") + "</p><div class=\"actions\" style=\"display:flex;gap:8px;flex-wrap:wrap\"></div></div>");
  const mAct = mc.querySelector(".actions");
  ["breakfast", "lunch", "dinner"].forEach((meal) => {
    const booked = meals.find((x) => x.meal === meal);
    const b = h('<button class="btn small ' + (booked ? "" : "primary") + '">' + (booked ? "✓ " + meal + " (cancel)" : "+ " + meal) + "</button>");
    b.addEventListener("click", () => {
      if (booked) {
        commitRecord("mealBookings", booked, "delete", "cancel").then(() => render()).catch(saveError);
      } else {
        commitRecord("mealBookings", { tenantId: t.id, date: todayISO(), meal: meal, status: "booked" }, "create", "book").then(() => render()).catch(saveError);
      }
    });
    mAct.appendChild(b);
  });
  wrap.appendChild(mc);

  // receipts
  const myR = db.receipts.filter((x) => x.tenantId === t.id).sort((a, b) => (a.paidOn < b.paidOn ? 1 : -1));
  const rcpCard = h('<div class="card"><h2>Your receipts</h2><div class="rb"></div></div>');
  const rb = rcpCard.querySelector(".rb");
  if (!myR.length) rb.appendChild(h('<div class="empty">No receipts yet.</div>'));
  myR.slice(0, 4).forEach((x) => {
    const line = h('<div class="item"><div class="grow"><div class="t">' + esc(x.no) + " · " + fmtINR(x.amount) + "</div>" +
      '<div class="d">' + esc(x.note) + " · " + fmtDate(x.paidOn) + '</div></div><div class="actions"><button class="btn small vw">View</button></div></div>');
    line.querySelector(".vw").addEventListener("click", () => showReceipt(x));
    rb.appendChild(line);
  });
  wrap.appendChild(rcpCard);

  // complaints — open and track their own
  const myC = db.complaints.filter((x) => x.tenantId === t.id);
  const cc = h('<div class="card"><h2>Your complaints</h2><div class="cl"></div>' +
    '<button class="btn primary addc">Report a problem</button></div>');
  const cl = cc.querySelector(".cl");
  if (!myC.length) cl.appendChild(h('<div class="empty">none — all good</div>'));
  myC.forEach((c) => {
    cl.appendChild(h('<div class="item"><div class="grow"><div class="t">' + esc(c.title) + " " + pill(c.status === "in_progress" ? "in progress" : c.status, c.status === "resolved" ? "good" : "warn") + "</div>" +
      '<div class="d">opened ' + fmtDate(c.openedOn) + "</div></div></div>"));
  });
  cc.querySelector(".addc").addEventListener("click", () => {
    openForm("Report a problem", [
      { key: "title", label: "What is the problem?", required: true },
      { key: "priority", label: "How urgent?", type: "select", options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
      { key: "details", label: "Details", type: "textarea" },
    ], {}, (v) => {
      commitRecord("complaints", {
        tenantId: t.id, propId: room ? room.propId : null, title: v.title, details: v.details,
        priority: v.priority, status: "open", openedOn: todayISO(), resolvedOn: null, notes: [],
      }, "create", "Complaint opened: " + v.title).then(() => { closeModal(); render(); }).catch(saveError);
    });
  });
  wrap.appendChild(cc);

  // agreement
  const ag = db.agreements.filter((a) => a.tenantId === t.id).slice(-1)[0];
  wrap.appendChild(h('<div class="card"><h2>Your agreement</h2><p class="sub">' +
    (ag ? "Signed by " + esc(ag.signedName) + " on " + fmtDateTime(ag.signedAt) + " · " + fmtINR(ag.rent) + "/month" : "not signed yet") + "</p></div>"));

  wireHistory(wrap);
  root.appendChild(wrap);
};

/* ---------- OD-2 Deliverable C: first-run guided checklist ---------- */
/* Shown only while the owner has zero properties. Each step links to an
   existing view; no new navigation. Pure function so render tests can assert
   presence/absence and step wiring without a browser. */
function onboardingChecklistHTML(data) {
  if (!data || !Array.isArray(data.properties) || data.properties.length) return null;
  const escL = typeof globalThis.esc === "function"
    ? globalThis.esc
    : (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const steps = [
    { route: "properties", label: "Add your first property", hint: "Rooms and beds hang off it" },
    { route: "tenants", label: "Move in your tenants", hint: "Or track enquiries until they do" },
    { route: "settings", label: "Set your PG details, rent & UPI", hint: "Used on rent links and receipts" },
    { route: "electricity", label: "Check meter readings & WhatsApp intake", hint: "Meter photos land here for review" },
  ];
  let html = '<div class="onboarding"><p class="sub"><b>Welcome!</b> Set up your PG in four short steps — click one to begin:</p>';
  steps.forEach((s, i) => {
    html += '<div class="alert-line onboarding-step" data-route="' + s.route + '"><span class="dot good"></span><span><b>' + (i + 1) + ".</b> " +
      escL(s.label) + ' <span class="mutetext">' + escL(s.hint) + "</span></span></div>";
  });
  html += "</div>";
  return html;
}

/* Node test surface (the browser resolves these as globals via index.html). */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { onboardingChecklistHTML };
}

