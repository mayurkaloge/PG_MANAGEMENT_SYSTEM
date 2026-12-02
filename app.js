/* PG Manager — UI. Tab router + views + modal helpers.
   Every mutation goes through commitRecord/logAction so the locked history stays complete. */
"use strict";

/* ---------- tiny dom helpers ---------- */
const view = document.getElementById("view");
function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}
function toast(msg) {
  let el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 2600);
}

/* ---------- modal ---------- */
function closeModal() {
  const ov = document.querySelector(".overlay");
  if (ov) ov.remove();
}
function openModal(node) {
  closeModal();
  const ov = h('<div class="overlay"></div>');
  const box = h('<div class="modal" role="dialog" aria-modal="true"></div>');
  box.appendChild(node);
  ov.appendChild(box);
  ov.addEventListener("click", (e) => { if (e.target === ov) closeModal(); });
  document.body.appendChild(ov);
  return box;
}
function infoModal(title, bodyNode) {
  const box = h('<div></div>');
  box.appendChild(h('<div class="mhead"><h2>' + esc(title) + '</h2><button class="iconbtn" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>'));
  box.querySelector(".iconbtn").addEventListener("click", closeModal);
  const body = h("<div></div>");
  body.appendChild(bodyNode);
  box.appendChild(body);
  openModal(box);
  return box;
}

/* Declarative form modal: fields = [{key,label,type,options,required,placeholder,small,value}] */
function openForm(title, fields, initial, onSave, saveLabel) {
  const box = h("<div></div>");
  box.appendChild(h('<div class="mhead"><h2>' + esc(title) + '</h2><button type="button" class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>'));
  const form = h('<form class="formgrid"></form>');
  fields.forEach((f) => {
    const wrap = h('<div class="field"></div>');
    if (f.type !== "check") {
      wrap.appendChild(h("<label>" + esc(f.label) + (f.small ? " <small>" + esc(f.small) + "</small>" : "") + "</label>"));
    }
    let input;
    if (f.type === "select") {
      input = h('<select name="' + f.key + '"></select>');
      (f.options || []).forEach((o) => {
        const opt = h('<option value="' + esc(o.value) + '">' + esc(o.label) + "</option>");
        input.appendChild(opt);
      });
      // assign only when there is a real value — assigning "" would deselect
      // the first option instead of leaving it as the natural default
      const val = initial[f.key] != null && initial[f.key] !== "" ? initial[f.key] : (f.value != null ? f.value : "");
      if (val !== "") input.value = val;
    } else if (f.type === "textarea") {
      input = h('<textarea name="' + f.key + '" rows="3" placeholder="' + esc(f.placeholder || "") + '"></textarea>');
      input.value = initial[f.key] || "";
    } else if (f.type === "check") {
      const id = "chk_" + f.key + "_" + Math.random().toString(36).slice(2, 6);
      input = h('<input type="checkbox" name="' + f.key + '" id="' + id + '">');
      wrap.innerHTML = "";
      const line = h('<div class="checkline"></div>');
      line.appendChild(input);
      line.appendChild(h('<label for="' + id + '" style="margin:0">' + esc(f.label) + "</label>"));
      wrap.appendChild(line);
      input.checked = !!initial[f.key];
    } else {
      input = h('<input type="' + (f.type || "text") + '" name="' + f.key + '" placeholder="' + esc(f.placeholder || "") + '">');
      input.value = initial[f.key] != null ? initial[f.key] : (f.value != null ? f.value : "");
    }
    if (f.required) input.required = true;
    if (f.type !== "check") wrap.appendChild(input);
    form.appendChild(wrap);
  });
  box.appendChild(form);
  const foot = h('<div class="mfoot"></div>');
  foot.appendChild(h('<button type="button" class="btn cancel">Cancel</button>'));
  foot.appendChild(h('<button type="submit" class="btn primary">' + esc(saveLabel || "Save") + "</button>"));
  box.appendChild(foot);
  openModal(box);

  box.querySelector(".x").addEventListener("click", closeModal);
  box.querySelector(".cancel").addEventListener("click", closeModal);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const values = {};
    for (const f of fields) {
      const input = form.querySelector('[name="' + f.key + '"]');
      input.setCustomValidity("");
      if (f.required && !input.checkValidity()) {
        input.reportValidity();
        return;
      }
      values[f.key] = f.type === "check" ? input.checked : input.value;
    }
    try { onSave(values); } catch (err) { toast(err.message); }
  });
  return box;
}

/* ---------- locked history ---------- */
function showHistory(entity, entityId) {
  const entries = db.audit.filter((a) => a.entity === entity && a.entityId === entityId);
  const box = h("<div></div>");
  box.appendChild(h('<div class="mhead"><h2>Locked history</h2><button class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>'));
  const list = h("<div></div>");
  if (!entries.length) list.appendChild(h('<div class="empty">No history yet for this record.</div>'));
  entries.slice().reverse().forEach((a) => {
    list.appendChild(h(
      '<div class="hist-line"><b>' + esc(a.summary) + '</b><div class="when"> #' + a.seq + " · " + esc(a.action) + " · " + esc(a.actor) + " · " + fmtDateTime(a.ts) + "</div></div>"
    ));
  });
  const foot = h('<p class="mutetext">This log is append-only. Edits add new entries — earlier entries are never changed or removed.</p>');
  box.appendChild(list);
  box.appendChild(foot);
  openModal(box);
  box.querySelector(".x").addEventListener("click", closeModal);
}

/* ---------- receipt ---------- */
function showReceipt(rcp) {
  const tenant = byId("tenants", rcp.tenantId);
  const body = h(
    '<div class="receipt print-target">' +
    '<h3 style="margin:0 0 2px">' + esc(db.settings.pgName) + "</h3>" +
    '<p class="mutetext" style="margin:0 0 10px">Rent receipt · ' + esc(rcp.no) + "</p>" +
    '<div class="rrow"><span>Received from</span><span>' + esc(tenant ? tenant.name : "—") + "</span></div>" +
    '<div class="rrow"><span>Amount</span><span>' + fmtINR(rcp.amount) + "</span></div>" +
    '<div class="rrow"><span>For</span><span>' + esc(rcp.note || "Rent") + "</span></div>" +
    '<div class="rrow"><span>Paid on</span><span>' + fmtDate(rcp.paidOn) + "</span></div>" +
    '<div class="rrow"><span>Method</span><span>' + esc(rcp.method || "—") + "</span></div>" +
    '<div class="seal">Digitally issued by PG Manager · ' + esc(db.settings.ownerVpa ? "payments to " + db.settings.ownerVpa : "") + " · no signature required</div>" +
    "</div>"
  );
  const box = infoModal("Receipt " + rcp.no, body);
  const foot = h('<div class="mfoot"></div>');
  foot.appendChild(h('<button class="btn" id="prn">Print / save PDF</button>'));
  foot.appendChild(h('<button class="btn primary" id="ok">Done</button>'));
  box.appendChild(foot);
  box.querySelector("#ok").addEventListener("click", closeModal);
  box.querySelector("#prn").addEventListener("click", () => window.print());
}

/* ---------- shared render bits ---------- */
function pill(txt, cls) { return '<span class="pill ' + (cls || "") + '">' + esc(txt) + "</span>"; }
function historyBtn(entity, id) {
  return '<button class="btn small" data-hist="' + esc(entity) + ":" + esc(id) + '">History</button>';
}
function wireHistory(scope) {
  scope.querySelectorAll("[data-hist]").forEach((b) =>
    b.addEventListener("click", () => {
      const parts = b.getAttribute("data-hist").split(":");
      showHistory(parts[0], parts.slice(1).join(":"));
    })
  );
}
function verifPill(v) {
  if (v === "verified") return pill("verified", "good");
  if (v === "submitted") return pill("submitted", "warn");
  return pill("pending", "bad");
}

/* =========================================================
   VIEWS
   ========================================================== */
const TABS = [
  ["dashboard", "Today"],
  ["properties", "Property"],
  ["bookings", "Bookings"],
  ["tenants", "Tenants"],
  ["rent", "Rent"],
  ["electricity", "Electricity"],
  ["meals", "Meals"],
  ["complaints", "Complaints"],
  ["staff", "Staff"],
  ["money", "P & L"],
  ["tenantview", "Tenant view"],
  ["history", "History"],
  ["settings", "Settings"],
];
let currentTab = "dashboard";

function renderTabs() {
  const nav = document.getElementById("tabs");
  nav.innerHTML = "";
  TABS.forEach(([id, label]) => {
    const b = h('<button data-tab="' + id + '">' + esc(label) + "</button>");
    if (id === currentTab) b.classList.add("active");
    if (id === "dashboard") {
      const n = buildDigest().length;
      if (n) b.appendChild(h('<span class="bubble">' + n + "</span>"));
    }
    b.addEventListener("click", () => { currentTab = id; render(); });
    nav.appendChild(b);
  });
}

function render() {
  renderTabs();
  view.innerHTML = "";
  const fn = Views[currentTab] || Views.dashboard;
  fn(view);
  wireHistory(view);
  document.title = db.settings.pgName + " · PG Manager";
  document.querySelector("#pgTitle").innerHTML =
    esc(db.settings.pgName) + "<small>Phase 1 · records from what actually happens</small>";
}

const Views = {};

/* ---------- dashboard: daily owner alerts ---------- */
Views.dashboard = (root) => {
  ensureMonthRecords(thisMonth());
  const occ = occupancy();
  const monthRent = db.rent.filter((r) => r.month === thisMonth());
  const collected = monthRent.reduce((s, r) => s + (Number(r.paidAmount) || 0), 0);
  const expected = monthRent.reduce((s, r) => s + rentDue(r), 0);
  const digest = buildDigest();

  const wrap = h("<div></div>");
  wrap.appendChild(h(
    '<div class="card"><h2>Daily owner alerts</h2><p class="sub">' +
    new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) +
    " · exceptions that need your attention</p><div id=\"dig\"></div></div>"
  ));
  const dig = wrap.querySelector("#dig");
  if (!digest.length) dig.appendChild(h('<div class="empty">✅ Nothing needs attention today.</div>'));
  digest.forEach((a) => {
    const line = h('<div class="alert-line"><span class="dot ' + a.sev + '"></span><span>' + esc(a.label) + "</span></div>");
    line.addEventListener("click", () => { currentTab = a.tab; render(); });
    dig.appendChild(line);
  });

  wrap.appendChild(h(
    '<div class="card"><div class="grid2 wide">' +
    '<div class="stat"><div class="v">' + occ.used + "/" + occ.total + '</div><div class="k">beds occupied · ' + occ.pct + '%</div></div>' +
    '<div class="stat good"><div class="v">' + fmtINR(collected) + '</div><div class="k">rent collected this month</div></div>' +
    '<div class="stat warn"><div class="v">' + fmtINR(Math.max(0, expected - collected)) + '</div><div class="k">rent still to collect</div></div>' +
    '<div class="stat"><div class="v">' + fmtINR(expected) + '</div><div class="k">expected this month</div></div>' +
    "</div></div>"
  ));
  root.appendChild(wrap);
};

/* ---------- properties / rooms / beds ---------- */
Views.properties = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Properties, rooms &amp; beds</h2>' +
    '<p class="sub">Everything else (tenants, rent, meals) hangs off these beds.</p>' +
    '<div class="actions" style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="btn primary" id="addProp">+ Property</button>' +
    '<button class="btn" id="addRoom">+ Room</button>' +
    '<button class="btn" id="addBed">+ Bed</button>' +
    "</div></div>"));

  if (!db.properties.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No properties yet. Add one, or load demo data from Settings.</div></div>'));
  }
  db.properties.forEach((p) => {
    const card = h('<div class="card"><h2>' + esc(p.name) + "</h2>" +
      '<p class="sub">' + esc(p.address || "") + "</p><div class=\"proprooms\"></div>" +
      '<div class="actions" style="display:flex;gap:8px;margin-top:6px">' +
      '<button class="btn small editProp">Edit</button>' + historyBtn("properties", p.id) + "</div></div>");
    const holder = card.querySelector(".proprooms");
    roomsOfProp(p.id).forEach((room) => {
      const beds = bedsOfRoom(room.id);
      const rc = h('<div style="margin-bottom:10px"><b>' + esc(room.name) + '</b> <span class="mutetext">· ' + fmtINR(room.rent) + '/bed</span></div>');
      const grid = h('<div class="grid3"></div>');
      beds.forEach((bed) => {
        const ten = tenantByBed(bed.id);
        const cell = h(
          '<div class="card" style="margin:0;padding:10px">' +
          '<div style="font-weight:600">Bed ' + esc(bed.label) + "</div>" +
          "<div>" + (ten ? pill(ten.name, "good") : (bed.status === "maintenance" ? pill("maintenance", "warn") : pill("vacant", "mute"))) + "</div>" +
          '<div class="mutetext">' + fmtINR(bedRent(bed)) + "/mo</div>" +
          '<div class="actions" style="margin-top:6px;justify-content:flex-start">' +
          (bed.status === "maintenance"
            ? '<button class="btn small bedfix">Reopen</button>'
            : (ten ? "" : '<button class="btn small bedfix">' + (bed.status === "maintenance" ? "" : "Mark maintenance") + "</button>")) +
          historyBtn("beds", bed.id) +
          "</div></div>"
        );
        cell.querySelectorAll(".bedfix").forEach((btn) =>
          btn.addEventListener("click", () => {
            const next = bed.status === "maintenance" ? "vacant" : "maintenance";
            commitRecord("beds", Object.assign({}, bed, { status: next }), "update", "Bed " + bed.label + (next === "maintenance" ? " marked maintenance" : " reopened"));
            render();
          })
        );
        grid.appendChild(cell);
      });
      rc.appendChild(grid);
      holder.appendChild(rc);
    });
    const ep = card.querySelector(".editProp");
    ep.addEventListener("click", () => propForm(p, () => render()));
    card.querySelector("[data-hist]").addEventListener("click", () => showHistory("properties", p.id));
    wrap.appendChild(card);
  });

  wrap.querySelector("#addProp").addEventListener("click", () => propForm(null, () => render()));
  wrap.querySelector("#addRoom").addEventListener("click", () => roomForm(null, () => render()));
  wrap.querySelector("#addBed").addEventListener("click", () => bedForm(null, () => render()));
  root.appendChild(wrap);
};

function propForm(p, done) {
  openForm(p ? "Edit property" : "Add property",
    [{ key: "name", label: "Name", required: true }, { key: "address", label: "Address", type: "textarea" }],
    p || {}, (v) => {
      if (p) commitRecord("properties", Object.assign({}, p, v), "update", "Property updated: " + v.name);
      else { const rec = Object.assign({ id: uid("prop") }, v); commitRecord("properties", rec, "create", "Property added: " + v.name); }
      closeModal(); done();
    });
}
function roomForm(room, done) {
  const fields = [
    { key: "propId", label: "Property", type: "select", required: true, options: db.properties.map((p) => ({ value: p.id, label: p.name })) },
    { key: "name", label: "Room name", required: true, placeholder: "Room 101 · Ground" },
    { key: "rent", label: "Rent per bed", type: "number", required: true },
  ];
  openForm(room ? "Edit room" : "Add room", fields, room || {}, (v) => {
    v.rent = Number(v.rent);
    if (room) commitRecord("rooms", Object.assign({}, room, v), "update", "Room updated: " + v.name);
    else { const rec = Object.assign({ id: uid("room") }, v); commitRecord("rooms", rec, "create", "Room added: " + v.name); }
    closeModal(); done();
  });
}
function bedForm(bed, done) {
  const fields = [
    { key: "roomId", label: "Room", type: "select", required: true, options: db.rooms.map((r) => ({ value: r.id, label: r.name + " (" + displayName("properties", r.propId) + ")" })) },
    { key: "label", label: "Bed label", required: true, placeholder: "e.g. 1C" },
    { key: "rent", label: "Rent per month", type: "number", small: "leave blank to use the room rate" },
  ];
  openForm(bed ? "Edit bed" : "Add bed", fields, bed || {}, (v) => {
    v.rent = v.rent ? Number(v.rent) : 0;
    v.status = bed ? bed.status : "vacant";
    if (bed) commitRecord("beds", Object.assign({}, bed, v), "update", "Bed updated: " + v.label);
    else { const rec = Object.assign({ id: uid("bed") }, v); commitRecord("beds", rec, "create", "Bed added: " + v.label); }
    closeModal(); done();
  });
}

/* ---------- bookings, enquiries, waitlist ---------- */
Views.bookings = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Bookings, enquiries &amp; waitlist</h2>' +
    '<p class="sub">Every enquiry is tracked until it converts to a move-in or is closed.</p>' +
    '<button class="btn primary" id="addB">+ New enquiry / booking</button></div>'));

  const order = { new: 0, contacted: 1, confirmed: 2 };
  const list = db.bookings.slice().sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  if (!list.length) wrap.appendChild(h('<div class="card"><div class="empty">No enquiries yet.</div></div>'));

  list.forEach((b) => {
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(b.name) + " " + pill(b.type, b.type === "waitlist" ? "accent" : "") + "</div>" +
      '<div class="d">📞 ' + esc(b.phone || "—") + " · from " + fmtDate(b.startDate) +
      (b.rent ? " · " + fmtINR(b.rent) + "/mo" : "") + "</div>" +
      (b.notes ? '<div class="d">' + esc(b.notes) + "</div>" : "") + "</div>" +
      '<div class="actions"></div></div></div>');

    const actions = card.querySelector(".actions");
    const mk = (label, handler, cls) => {
      const btn = h('<button class="btn small ' + (cls || "") + '">' + label + "</button>");
      btn.addEventListener("click", handler);
      actions.appendChild(btn);
    };
    if (b.status === "new") mk("Mark contacted", () => { commitRecord("bookings", Object.assign({}, b, { status: "contacted" }), "update", "Enquiry contacted: " + b.name); render(); });
    if (b.status !== "confirmed" && b.status !== "moved-in") mk("Confirm booking", () => { commitRecord("bookings", Object.assign({}, b, { type: "booking", status: "confirmed" }), "update", "Booking confirmed: " + b.name); render(); }, "primary");
    if (b.status === "confirmed") mk("Move in → tenant", () => { moveInFromBooking(b); }, "primary");
    mk("Edit", () => bookingForm(b, () => render()));
    if (b.status !== "moved-in" && b.status !== "closed") mk("Close", () => { commitRecord("bookings", Object.assign({}, b, { status: "closed" }), "update", "Enquiry closed: " + b.name); render(); });
    mk("History", () => showHistory("bookings", b.id));
    wrap.appendChild(card);
  });

  wrap.querySelector("#addB").addEventListener("click", () => bookingForm(null, () => render()));
  root.appendChild(wrap);
};

function bookingForm(b, done) {
  const fields = [
    { key: "type", label: "Type", type: "select", options: [
      { value: "enquiry", label: "Enquiry" }, { value: "booking", label: "Booking" }, { value: "waitlist", label: "Waitlist" }] },
    { key: "name", label: "Name", required: true },
    { key: "phone", label: "Phone", required: true },
    { key: "propId", label: "Property", type: "select", options: db.properties.map((p) => ({ value: p.id, label: p.name })) },
    { key: "startDate", label: "Move-in date", type: "date" },
    { key: "rent", label: "Agreed rent", type: "number" },
    { key: "notes", label: "Notes", type: "textarea" },
  ];
  openForm(b ? "Edit booking" : "New enquiry / booking", fields, b || { type: "enquiry", status: "new" }, (v) => {
    v.rent = v.rent ? Number(v.rent) : 0;
    if (b) commitRecord("bookings", Object.assign({}, b, v), "update", "Booking updated: " + v.name);
    else { const rec = Object.assign({ id: uid("bkg"), status: "new" }, v); commitRecord("bookings", rec, "create", (v.type === "waitlist" ? "Waitlist: " : "Enquiry: ") + v.name); }
    closeModal(); done();
  });
}

function moveInFromBooking(b) {
  const freeBeds = db.beds.filter((x) => x.status !== "maintenance" && !tenantByBed(x.id));
  openForm("Move in " + b.name, [
    { key: "bedId", label: "Assign a vacant bed", type: "select", required: true,
      options: freeBeds.map((x) => { const room = byId("rooms", x.roomId); return { value: x.id, label: "Bed " + x.label + " · " + (room ? room.name : "") + " · " + fmtINR(bedRent(x)) }; }) },
    { key: "joinedOn", label: "Move-in date", type: "date", value: todayISO(), required: true },
  ], {}, (v) => {
    const t = {
      id: uid("ten"), name: b.name, phone: b.phone, bedId: v.bedId, joinedOn: v.joinedOn,
      status: "active", aadhaarStatus: "pending", policeStatus: "pending", aadhaarRef: "", policeRef: "", notes: "Moved in from booking",
    };
    commitRecord("tenants", t, "create", "Tenant moved in: " + b.name);
    const bed = byId("beds", v.bedId);
    commitRecord("beds", Object.assign({}, bed, { status: "occupied" }), "update", "Bed " + bed.label + " occupied by " + b.name);
    commitRecord("bookings", Object.assign({}, b, { status: "moved-in" }), "update", "Booking converted to move-in: " + b.name);
    closeModal(); toast(b.name + " moved in. Remember Aadhaar/police verification."); render();
  }, "Move in");
}

/* ---------- tenants ---------- */
Views.tenants = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Tenants &amp; verification</h2>' +
    '<p class="sub">Aadhaar e-KYC and police verification are tracked as status flags. Phase 2 adds photo/AI checks.</p>' +
    '<button class="btn primary" id="addT">+ Move in a tenant</button></div>'));

  const all = db.tenants.slice().sort((a, b) => (a.status === b.status ? 0 : a.status === "active" ? -1 : 1));
  if (!all.length) wrap.appendChild(h('<div class="card"><div class="empty">No tenants yet.</div></div>'));
  all.forEach((t) => {
    const bed = t.bedId ? byId("beds", t.bedId) : null;
    const room = bed ? byId("rooms", bed.roomId) : null;
    const ag = db.agreements.filter((a) => a.tenantId === t.id).slice(-1)[0];
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(t.name) + " " + (t.status === "active" ? pill("active", "good") : pill("moved out", "mute")) + "</div>" +
      '<div class="d">' + (room ? esc(room.name) + " · bed " + esc(bed.label) + " · " : "") + "📞 " + esc(t.phone || "—") + " · joined " + fmtDate(t.joinedOn) + "</div>" +
      '<div class="d">Aadhaar e-KYC: ' + verifPill(t.aadhaarStatus) + " &nbsp; Police: " + verifPill(t.policeStatus) +
      (ag ? " &nbsp; " + pill("agreement signed", "") : "") + "</div>" +
      '</div><div class="actions"></div></div></div>');
    const actions = card.querySelector(".actions");
    const mk = (label, fn, cls) => { const btn = h('<button class="btn small ' + (cls || "") + '">' + label + "</button>"); btn.addEventListener("click", fn); actions.appendChild(btn); };

    mk("Verify", () => verifyForm(t, () => render()));
    mk(ag ? "View agreement" : "E-sign agreement", () => agreementForm(t, ag, () => render()));
    if (t.status === "active") mk("Check out", () => checkOut(t, () => render()), "danger");
    mk("Edit", () => tenantForm(t, () => render()));
    mk("History", () => showHistory("tenants", t.id));
    wrap.appendChild(card);
  });

  wrap.querySelector("#addT").addEventListener("click", () => {
    const freeBeds = db.beds.filter((x) => x.status !== "maintenance" && !tenantByBed(x.id));
    if (!freeBeds.length) { toast("No vacant beds — add a bed first."); return; }
    openForm("Move in a tenant", [
      { key: "name", label: "Full name", required: true },
      { key: "phone", label: "Phone", required: true },
      { key: "bedId", label: "Assign bed", type: "select", required: true,
        options: freeBeds.map((x) => { const room = byId("rooms", x.roomId); return { value: x.id, label: "Bed " + x.label + " · " + (room ? room.name : "") + " · " + fmtINR(bedRent(x)) }; }) },
      { key: "joinedOn", label: "Move-in date", type: "date", value: todayISO(), required: true },
      { key: "notes", label: "Notes", type: "textarea" },
    ], {}, (v) => {
      const t = Object.assign({ id: uid("ten"), status: "active", aadhaarStatus: "pending", policeStatus: "pending", aadhaarRef: "", policeRef: "" }, v);
      commitRecord("tenants", t, "create", "Tenant moved in: " + v.name);
      const bed = byId("beds", v.bedId);
      commitRecord("beds", Object.assign({}, bed, { status: "occupied" }), "update", "Bed " + bed.label + " occupied by " + v.name);
      closeModal(); render();
    });
  });
  root.appendChild(wrap);
};

function tenantForm(t, done) {
  const fields = [
    { key: "name", label: "Full name", required: true },
    { key: "phone", label: "Phone", required: true },
    { key: "notes", label: "Notes", type: "textarea" },
  ];
  openForm("Edit tenant", fields, t, (v) => {
    commitRecord("tenants", Object.assign({}, t, v), "update", "Tenant updated: " + v.name);
    closeModal(); done();
  });
}

function verifyForm(t, done) {
  const fields = [
    { key: "aadhaarStatus", label: "Aadhaar e-KYC", type: "select", options: [
      { value: "pending", label: "Pending" }, { value: "submitted", label: "Submitted" }, { value: "verified", label: "Verified" }] },
    { key: "aadhaarRef", label: "Aadhaar e-KYC reference", small: "eKYC reference id / file placeholder", value: t.aadhaarRef || "" },
    { key: "policeStatus", label: "Police verification", type: "select", options: [
      { value: "pending", label: "Pending" }, { value: "submitted", label: "Submitted" }, { value: "verified", label: "Verified" }] },
    { key: "policeRef", label: "Police verification reference", value: t.policeRef || "" },
    { key: "docsNote", label: "Uploaded documents", type: "textarea", small: "Phase 1 placeholder — note where the document copy is kept", value: t.docsNote || "" },
  ];
  openForm("Verification — " + t.name, fields, { aadhaarStatus: t.aadhaarStatus, policeStatus: t.policeStatus }, (v) => {
    const next = Object.assign({}, t, v);
    commitRecord("tenants", next, "update", "Verification updated: " + t.name + " · Aadhaar " + v.aadhaarStatus + ", police " + v.policeStatus);
    closeModal(); done();
  });
}

function agreementForm(t, ag, done) {
  if (ag) { // view existing signed agreement
    const body = h('<div class="receipt"></div>');
    body.innerHTML =
      '<div class="rrow"><span>Tenant</span><span>' + esc(t.name) + "</span></div>" +
      '<div class="rrow"><span>Period</span><span>' + fmtDate(ag.startDate) + " → " + fmtDate(ag.endDate) + "</span></div>" +
      '<div class="rrow"><span>Rent / month</span><span>' + fmtINR(ag.rent) + "</span></div>" +
      '<div class="rrow"><span>Deposit</span><span>' + fmtINR(ag.deposit) + "</span></div>" +
      '<div style="margin:10px 0" class="mutetext">' + esc(ag.terms || "") + "</div>" +
      '<div class="rrow"><span>Signed by</span><span>' + esc(ag.signedName) + "</span></div>" +
      '<div class="rrow"><span>Signed at</span><span>' + fmtDateTime(ag.signedAt) + "</span></div>" +
      '<div class="seal">E-signature record: consent mark captured in-app, timestamp locked in history.</div>';
    const box = infoModal("Rent agreement", body);
    const foot = h('<div class="mfoot"><button class="btn primary ok">Close</button></div>');
    box.appendChild(foot);
    box.querySelector(".ok").addEventListener("click", closeModal);
    return;
  }
  openForm("E-sign agreement — " + t.name, [
    { key: "startDate", label: "Agreement start", type: "date", value: todayISO(), required: true },
    { key: "endDate", label: "Agreement end", type: "date", required: true },
    { key: "rent", label: "Rent / month", type: "number", required: true, value: t.bedId ? bedRent(byId("beds", t.bedId)) : 0 },
    { key: "deposit", label: "Security deposit", type: "number", value: 0 },
    { key: "terms", label: "Key terms", type: "textarea" },
    { key: "signedName", label: "Tenant signs as (full name)", required: true, value: t.name },
    { key: "consent", label: "Tenant consents — typed name recorded as e-signature with timestamp", type: "check" },
  ], {}, (v) => {
    if (!v.consent) { toast("Capture the tenant's consent tick to e-sign."); return; }
    const rec = {
      id: uid("agr"), tenantId: t.id, startDate: v.startDate, endDate: v.endDate,
      rent: Number(v.rent), deposit: Number(v.deposit), terms: v.terms,
      signedName: v.signedName, signedAt: nowISO(), method: "consent", consent: true,
    };
    commitRecord("agreements", rec, "create", "Agreement e-signed: " + t.name + " · " + fmtINR(rec.rent) + "/month");
    closeModal(); done();
  }, "E-sign");
}

function checkOut(t, done) {
  openForm("Check out — " + t.name, [
    { key: "leftOn", label: "Check-out date", type: "date", value: todayISO(), required: true },
    { key: "dues", label: "Pending dues cleared?", type: "select", options: [{ value: "yes", label: "Yes, no dues" }, { value: "adjust", label: "Adjust from deposit" }] },
  ], {}, (v) => {
    commitRecord("tenants", Object.assign({}, t, { status: "left", leftOn: v.leftOn }), "update", "Tenant checked out: " + t.name + " (" + fmtDate(v.leftOn) + ")");
    const bed = t.bedId ? byId("beds", t.bedId) : null;
    if (bed) commitRecord("beds", Object.assign({}, bed, { status: "vacant" }), "update", "Bed " + bed.label + " vacant after check-out of " + t.name);
    closeModal(); done();
  }, "Check out");
}

/* ---------- rent ---------- */
Views.rent = (root) => {
  ensureMonthRecords(thisMonth());
  const wrap = h("<div></div>");
  const selId = "monthSel";
  wrap.appendChild(h(
    '<div class="card"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
    '<label style="margin:0">Month</label><select id="' + selId + '" style="width:auto"></select>' +
    '<button class="btn small" id="prevM">←</button><button class="btn small" id="nextM">→</button>' +
    '<button class="btn small" id="remind">Show reminders due</button>' +
    "</div><div id=\"rentBody\" style=\"margin-top:10px\"></div></div>"
  ));

  const months = Array.from(new Set(db.rent.map((r) => r.month).concat([thisMonth()]))).sort().reverse();
  const sel = wrap.querySelector("#" + selId);
  months.forEach((m) => {
    const o = h('<option value="' + m + '">' + fmtMonth(m) + "</option>");
    sel.appendChild(o);
  });
  if (!sel.value) sel.value = thisMonth();

  let onlyDue = false;
  const body = wrap.querySelector("#rentBody");

  function drawTable() {
    const mk = sel.value;
    const rows = db.rent.filter((r) => r.month === mk);
    body.innerHTML = "";
    if (!rows.length) { body.appendChild(h('<div class="empty">No rent records for this month.</div>')); return; }
    const tbl = h('<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
      "<th>Tenant</th><th>Due</th><th>Waiver</th><th>Balance</th><th>Status</th><th>Actions</th></tr></thead><tbody></tbody></table></div>");
    const tb = tbl.querySelector("tbody");
    rows.forEach((r) => {
      const t = byId("tenants", r.tenantId);
      const bal = rentBalance(r);
      const st = r.status === "paid" ? pill("paid", "good") : (isOverdue(r) ? pill("overdue " + daysBetween(r.dueDate, todayISO()) + "d", "bad") : pill("due " + fmtDate(r.dueDate), "warn"));
      const wv = r.waiverStatus === "none" ? '<span class="mutetext">—</span>'
        : r.waiverStatus === "pending" ? pill(fmtINR(r.waiverAmount) + " pending", "warn")
        : r.waiverStatus === "approved" ? pill("−" + fmtINR(r.waiverAmount), "good")
        : pill("rejected", "bad");
      const tr = h("<tr><td>" + esc(t ? t.name : "?") + "</td>" +
        '<td class="num">' + fmtINR(r.due) + "</td>" +
        "<td>" + wv + "</td>" +
        '<td class="num"><b>' + fmtINR(bal) + "</b></td>" +
        "<td>" + st + "</td><td></td></tr>");
      const td = tr.lastElementChild;
      const acts = h('<div style="display:flex;gap:6px;flex-wrap:wrap"></div>');
      const mkBtn = (label, fn, cls) => { const b = h('<button class="btn small ' + (cls || "") + '">' + label + "</button>"); b.addEventListener("click", fn); acts.appendChild(b); };

      if (bal > 0 && db.settings.ownerVpa) mkBtn("UPI link", () => {
        window.location.href = upiLink(r);
        setTimeout(() => toast("Opened your UPI app to pay " + fmtINR(bal) + " to " + db.settings.ownerVpa), 300);
      }, "primary");
      if (bal > 0) mkBtn("Mark paid", () => payForm(r, () => { render(); }));
      if (r.waiverStatus === "pending") { mkBtn("Approve", () => { approveWaiver(r, true); }, "primary"); mkBtn("Reject", () => { approveWaiver(r, false); }); }
      else if (bal > 0 && r.waiverStatus === "none") mkBtn("Request waiver", () => waiverForm(r, () => render()));
      const rcp = db.receipts.filter((x) => x.rentId === r.id).slice(-1)[0];
      if (rcp) mkBtn("Receipt", () => showReceipt(rcp));
      mkBtn("History", () => showHistory("rent", r.id));
      td.appendChild(acts);
      tb.appendChild(tr);
    });
    body.appendChild(tbl);
    wireHistory(body);
  }

  sel.addEventListener("change", drawTable);
  wrap.querySelector("#prevM").addEventListener("click", () => {
    const [y, m] = sel.value.split("-").map(Number);
    sel.value = monthKey(new Date(y, m - 2, 15));
    if (!Array.from(sel.options).some((o) => o.value === sel.value)) {
      const o = h('<option value="' + sel.value + '">' + fmtMonth(sel.value) + "</option>");
      sel.insertBefore(o, sel.firstChild);
    }
    drawTable();
  });
  wrap.querySelector("#nextM").addEventListener("click", () => {
    const [y, m] = sel.value.split("-").map(Number);
    sel.value = monthKey(new Date(y, m, 15));
    if (!Array.from(sel.options).some((o) => o.value === sel.value)) {
      sel.appendChild(h('<option value="' + sel.value + '">' + fmtMonth(sel.value) + "</option>"));
    }
    drawTable();
  });
  wrap.querySelector("#remind").addEventListener("click", () => {
    onlyDue = !onlyDue;
    drawTable();
    toast(onlyDue ? "Showing reminders due only" : "Showing all rows");
  });

  drawTable();
  root.appendChild(wrap);
};

function payForm(r, done) {
  const tenant = byId("tenants", r.tenantId);
  openForm("Record payment — " + (tenant ? tenant.name : "") + " · " + fmtMonth(r.month), [
    { key: "amount", label: "Amount received", type: "number", required: true, value: Math.max(0, rentBalance(r)) },
    { key: "paidOn", label: "Paid on", type: "date", value: todayISO(), required: true },
    { key: "method", label: "Method", type: "select", options: [{ value: "UPI", label: "UPI (direct to owner)" }, { value: "Cash", label: "Cash" }, { value: "Bank transfer", label: "Bank transfer" }] },
    { key: "note", label: "Note", small: "optional" },
  ], {}, (v) => {
    const amt = Number(v.amount);
    const paid = (Number(r.paidAmount) || 0) + amt;
    const next = Object.assign({}, r, {
      paidAmount: paid,
      status: paid >= rentDue(r) ? "paid" : "partial",
      paidOn: v.paidOn, method: v.method,
    });
    const rcp = {
      id: uid("rcp"), no: nextReceiptNo(), tenantId: r.tenantId, rentId: r.id,
      amount: amt, paidOn: v.paidOn, method: v.method, note: "Rent " + fmtMonth(r.month) + (v.note ? " · " + v.note : ""),
    };
    commitRecord("rent", next, "payment", "Rent paid: " + (tenant ? tenant.name : "") + " · " + fmtMonth(r.month) + " · " + fmtINR(amt) + " (" + rcp.no + ")", next);
    commitRecord("receipts", rcp, "create", "Receipt issued: " + rcp.no + " · " + (tenant ? tenant.name : "") + " · " + fmtINR(amt));
    closeModal(); toast("Payment recorded · receipt " + rcp.no); done();
  }, "Record & receipt");
}

function waiverForm(r, done) {
  openForm("Request discount / waiver", [
    { key: "waiverAmount", label: "Amount to waive", type: "number", required: true },
    { key: "waiverNote", label: "Reason", type: "textarea", required: true },
  ], {}, (v) => {
    const next = Object.assign({}, r, { waiverStatus: "pending", waiverAmount: Number(v.waiverAmount), waiverNote: v.waiverNote });
    commitRecord("rent", next, "note", "Waiver requested: " + fmtINR(next.waiverAmount) + " — awaiting owner approval", next);
    closeModal(); done();
  }, "Send for approval");
}

function approveWaiver(r, approve) {
  const tenant = byId("tenants", r.tenantId);
  const next = Object.assign({}, r, { waiverStatus: approve ? "approved" : "rejected" });
  commitRecord("rent", next, "approval", "Waiver " + (approve ? "approved" : "rejected") + ": " + (tenant ? tenant.name : "") + " · " + fmtINR(r.waiverAmount), next);
  render();
}

/* ---------- electricity ---------- */
Views.electricity = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Electricity — split billing</h2>' +
    '<p class="sub">Manual meter reading per room, each month. Bill is split equally across occupied beds.</p>' +
    '<button class="btn primary" id="addR">+ Meter reading</button></div>'));

  const list = db.readings.slice().sort((a, b) => (a.month < b.month ? 1 : -1));
  if (!list.length) wrap.appendChild(h('<div class="card"><div class="empty">No readings yet.</div></div>'));
  list.forEach((rd) => {
    const room = byId("rooms", rd.roomId);
    const bill = electricityBill(rd);
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(room ? room.name : "?") + " · " + fmtMonth(rd.month) + "</div>" +
      '<div class="d">Meter ' + rd.prev + " → " + rd.curr + " · " + bill.units + " units @ " + fmtINR(rd.rate) + "/unit = <b>" + fmtINR(bill.amount) + "</b></div>" +
      '<div class="d">' + bill.occupants + " occupied bed" + (bill.occupants === 1 ? "" : "s") + " → <b>" + fmtINR(bill.perHead) + "</b> per tenant</div>" +
      '</div><div class="actions">' + historyBtn("readings", rd.id) + "</div></div></div>");
    wrap.appendChild(card);
  });
  wrap.querySelector("#addR").addEventListener("click", () => {
    openForm("Meter reading", [
      { key: "roomId", label: "Room", type: "select", required: true, options: db.rooms.map((r) => ({ value: r.id, label: r.name })) },
      { key: "month", label: "Month", type: "month", required: true, value: thisMonth() },
      { key: "prev", label: "Previous reading", type: "number", required: true },
      { key: "curr", label: "Current reading", type: "number", required: true },
      { key: "rate", label: "Rate ₹/unit", type: "number", required: true, value: db.settings.elecRate },
    ], {}, (v) => {
      v.prev = Number(v.prev); v.curr = Number(v.curr); v.rate = Number(v.rate);
      const rec = Object.assign({ id: uid("read") }, v);
      const bill = electricityBill(rec);
      commitRecord("readings", rec, "create", "Meter reading: " + displayName("rooms", rec.roomId) + " · " + fmtMonth(rec.month) + " · " + bill.units + " units · " + fmtINR(bill.amount), rec);
      closeModal(); render();
    });
  });
  root.appendChild(wrap);
};

/* ---------- meals ---------- */
Views.meals = (root) => {
  const wrap = h("<div></div>");
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const todayName = dayNames[new Date().getDay()];

  // menu
  const menuCard = h('<div class="card"><h2>Food menu</h2><p class="sub">Weekly menu. Tap a day to edit.</p><div id="menuBody"></div></div>');
  const mb = menuCard.querySelector("#menuBody");
  const menuRow = db.mealsMenu.slice().sort((a, b) => dayNames.indexOf(a.day === todayName ? a.day : a.day) - dayNames.indexOf(b.day));
  const ordered = dayNames.slice(1).concat(dayNames.slice(0, 1)).map((d) => db.mealsMenu.find((m) => m.day === d)).filter(Boolean);
  ordered.forEach((m) => {
    const line = h('<div class="item"><div class="grow"><div class="t">' + esc(m.day) + (m.day === todayName ? " " + pill("today", "accent") : "") + "</div>" +
      '<div class="d">🌅 ' + esc(m.breakfast) + " · 🍛 " + esc(m.lunch) + " · 🌙 " + esc(m.dinner) + "</div></div>" +
      '<div class="actions"><button class="btn small em">Edit</button></div></div>');
    line.querySelector(".em").addEventListener("click", () => {
      openForm("Menu — " + m.day, [
        { key: "breakfast", label: "Breakfast" }, { key: "lunch", label: "Lunch" }, { key: "dinner", label: "Dinner" },
      ], m, (v) => { commitRecord("mealsMenu", Object.assign({}, m, v), "update", "Menu updated: " + m.day); closeModal(); render(); });
    });
    mb.appendChild(line);
  });
  if (!db.mealsMenu.length) mb.appendChild(h('<div class="empty">No menu set. Edit a day to start.</div>'));
  wrap.appendChild(menuCard);

  // today's meal booking
  const bookCard = h('<div class="card"><h2>Meal booking · today ' + fmtDate(todayISO()) + "</h2>" +
    '<p class="sub">Count of plates to prepare per meal.</p><div id="bookBody"></div>' +
    '<button class="btn primary" id="addBook">+ Book a meal</button></div>');
  const bb = bookCard.querySelector("#bookBody");
  const todays = db.mealBookings.filter((x) => x.date === todayISO());
  ["breakfast", "lunch", "dinner"].forEach((meal) => {
    const list = todays.filter((x) => x.meal === meal);
    const line = h('<div class="item"><div class="grow"><div class="t">' + meal.toUpperCase() + " · " + list.length + " plate" + (list.length === 1 ? "" : "s") + "</div>" +
      '<div class="d">' + (list.length ? esc(list.map((x) => displayName("tenants", x.tenantId)).join(", ")) : "no bookings") + "</div></div></div>");
    bb.appendChild(line);
  });
  bookCard.querySelector("#addBook").addEventListener("click", () => {
    const tenants = activeTenants();
    if (!tenants.length) { toast("No active tenants."); return; }
    openForm("Book a meal", [
      { key: "tenantId", label: "Tenant", type: "select", required: true, options: tenants.map((t) => ({ value: t.id, label: t.name })) },
      { key: "date", label: "Date", type: "date", value: todayISO(), required: true },
      { key: "meal", label: "Meal", type: "select", options: [
        { value: "breakfast", label: "Breakfast" }, { value: "lunch", label: "Lunch" }, { value: "dinner", label: "Dinner" }] },
    ], {}, (v) => {
      const rec = Object.assign({ id: uid("mb"), status: "booked" }, v);
      commitRecord("mealBookings", rec, "create", "Meal booked: " + displayName("tenants", v.tenantId) + " · " + v.meal + " · " + fmtDate(v.date));
      closeModal(); render();
    });
  });
  wrap.appendChild(bookCard);

  // guest passes
  const passCard = h('<div class="card"><h2>Paid guest meal passes</h2>' +
    '<p class="sub">Simple paid counter — every pass is income in P &amp; L. Price: ' + fmtINR(db.settings.mealPrice) + "/plate.</p>" +
    '<div id="passBody"></div><button class="btn primary" id="addPass">+ Sell a pass</button></div>');
  const pb = passCard.querySelector("#passBody");
  db.mealPasses.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).forEach((p) => {
    const line = h('<div class="item"><div class="grow"><div class="t">' + esc(p.guestName) + "</div>" +
      '<div class="d">' + esc(p.meal) + " · " + fmtDate(p.date) + " · " + fmtINR(p.price) + (p.paid ? " " + pill("paid", "good") : " " + pill("unpaid", "warn")) + "</div></div>" +
      '<div class="actions">' + (p.paid ? "" : '<button class="btn small pk">Mark paid</button>') + historyBtn("mealPasses", p.id) + "</div></div>");
    const pk = line.querySelector(".pk");
    if (pk) pk.addEventListener("click", () => { commitRecord("mealPasses", Object.assign({}, p, { paid: true }), "payment", "Guest pass paid: " + p.guestName + " · " + fmtINR(p.price)); render(); });
    pb.appendChild(line);
  });
  if (!db.mealPasses.length) pb.appendChild(h('<div class="empty">No guest passes sold yet.</div>'));
  passCard.querySelector("#addPass").addEventListener("click", () => {
    openForm("Sell guest meal pass", [
      { key: "guestName", label: "Guest of / name", required: true },
      { key: "date", label: "Date", type: "date", value: todayISO(), required: true },
      { key: "meal", label: "Meal", type: "select", options: [
        { value: "breakfast", label: "Breakfast" }, { value: "lunch", label: "Lunch" }, { value: "dinner", label: "Dinner" }] },
      { key: "price", label: "Price ₹", type: "number", required: true, value: db.settings.mealPrice },
      { key: "paid", label: "Paid now", type: "check" },
    ], {}, (v) => {
      v.price = Number(v.price);
      const rec = Object.assign({ id: uid("mp") }, v);
      commitRecord("mealPasses", rec, "create", "Guest pass sold: " + v.guestName + " · " + v.meal + " · " + fmtINR(v.price) + (v.paid ? " (paid)" : " (unpaid)"), rec);
      closeModal(); render();
    });
  });
  wrap.appendChild(passCard);
  root.appendChild(wrap);
};

/* ---------- complaints ---------- */
Views.complaints = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Complaints &amp; maintenance</h2>' +
    '<p class="sub">Open items land in the daily owner digest until resolved.</p>' +
    '<button class="btn primary" id="addC">+ Log complaint</button></div>'));

  const list = db.complaints.slice().sort((a, b) => (a.status === b.status ? (a.openedOn < b.openedOn ? 1 : -1) : a.status === "resolved" ? 1 : -1));
  if (!list.length) wrap.appendChild(h('<div class="card"><div class="empty">No complaints. 🎉</div></div>'));
  list.forEach((c) => {
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(c.title) + " " + pill(c.status === "in_progress" ? "in progress" : c.status, c.status === "resolved" ? "good" : c.status === "open" ? "bad" : "warn") + " " + pill(c.priority + " priority", c.priority === "high" ? "bad" : "mute") + "</div>" +
      '<div class="d">' + (c.tenantId ? "by " + esc(displayName("tenants", c.tenantId)) + " · " : "") + "opened " + fmtDate(c.openedOn) +
      (c.resolvedOn ? " · resolved " + fmtDate(c.resolvedOn) : "") + "</div>" +
      (c.details ? '<div class="d">' + esc(c.details) + "</div>" : "") +
      (c.notes && c.notes.length ? '<div class="d">' + c.notes.map((n) => "💬 " + esc(n.text)).join("<br>") + "</div>" : "") +
      '</div><div class="actions"></div></div></div>');
    const actions = card.querySelector(".actions");
    const mk = (label, fn, cls) => { const b = h('<button class="btn small ' + (cls || "") + '">' + label + "</button>"); b.addEventListener("click", fn); actions.appendChild(b); };
    if (c.status === "open") mk("Start work", () => {
      commitRecord("complaints", Object.assign({}, c, { status: "in_progress" }), "update", "Complaint in progress: " + c.title); render();
    }, "primary");
    if (c.status !== "resolved") mk("Resolve", () => {
      commitRecord("complaints", Object.assign({}, c, { status: "resolved", resolvedOn: todayISO() }), "update", "Complaint resolved: " + c.title); render();
    }, "primary");
    mk("Add note", () => {
      openForm("Note — " + c.title, [{ key: "text", label: "Note", type: "textarea", required: true }], {}, (v) => {
        const next = Object.assign({}, c, { notes: c.notes.concat([{ ts: nowISO(), text: v.text }]) });
        commitRecord("complaints", next, "note", "Note added on complaint: " + c.title, next);
        closeModal(); render();
      });
    });
    mk("History", () => showHistory("complaints", c.id));
    wrap.appendChild(card);
  });

  wrap.querySelector("#addC").addEventListener("click", () => {
    openForm("Log complaint", [
      { key: "title", label: "What is the problem?", required: true },
      { key: "tenantId", label: "Reported by", type: "select", small: "optional", options: [{ value: "", label: "— none —" }].concat(activeTenants().map((t) => ({ value: t.id, label: t.name }))) },
      { key: "priority", label: "Priority", type: "select", options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
      { key: "details", label: "Details", type: "textarea" },
    ], {}, (v) => {
      const rec = { id: uid("cmp"), title: v.title, tenantId: v.tenantId || null, propId: db.properties[0] ? db.properties[0].id : null, details: v.details, priority: v.priority, status: "open", openedOn: todayISO(), resolvedOn: null, notes: [] };
      commitRecord("complaints", rec, "create", "Complaint opened: " + v.title);
      closeModal(); render();
    });
  });
  root.appendChild(wrap);
};

/* ---------- staff ---------- */
Views.staff = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Staff — attendance &amp; salaries</h2>' +
    '<p class="sub">Daily attendance, monthly salary paid.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="addS">+ Add staff</button>' +
    '<button class="btn" id="markAtt">Mark today\'s attendance</button>' +
    '<button class="btn" id="paySalary">Pay salary</button></div></div>'));

  if (!db.staff.length) wrap.appendChild(h('<div class="card"><div class="empty">No staff added yet.</div></div>'));
  db.staff.filter((s) => s.active).forEach((s) => {
    const todayAtt = db.attendance.find((a) => a.staffId === s.id && a.date === todayISO());
    const paidThis = db.payrolls.find((p) => p.staffId === s.id && p.month === thisMonth());
    const daysThisMonth = db.attendance.filter((a) => a.staffId === s.id && a.date.slice(0, 7) === thisMonth());
    const present = daysThisMonth.filter((a) => a.status === "present").length;
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(s.name) + " <span class=\"mutetext\">" + esc(s.role) + "</span></div>" +
      '<div class="d">Salary ' + fmtINR(s.salary) + "/month · this month: " + present + " day" + (present === 1 ? "" : "s") + " present</div>" +
      '<div class="d">Today: ' + (todayAtt ? pill(todayAtt.status, todayAtt.status === "present" ? "good" : "warn") : pill("not marked", "mute")) +
      " · " + fmtMonth(thisMonth()) + " salary: " + (paidThis ? pill("paid " + fmtINR(paidThis.amount), "good") : pill("pending", "warn")) + "</div>" +
      '</div><div class="actions">' + historyBtn("staff", s.id) + "</div></div></div>");
    wrap.appendChild(card);
  });

  wrap.querySelector("#addS").addEventListener("click", () => {
    openForm("Add staff", [
      { key: "name", label: "Name", required: true },
      { key: "role", label: "Role", required: true, placeholder: "Cook / Housekeeping / Warden" },
      { key: "salary", label: "Monthly salary ₹", type: "number", required: true },
      { key: "joinedOn", label: "Joined on", type: "date", value: todayISO(), required: true },
    ], {}, (v) => {
      const rec = Object.assign({ id: uid("stf"), active: true }, v, { salary: Number(v.salary) });
      commitRecord("staff", rec, "create", "Staff added: " + v.name + " (" + v.role + ")");
      closeModal(); render();
    });
  });

  wrap.querySelector("#markAtt").addEventListener("click", () => {
    const fields = db.staff.filter((s) => s.active).map((s) => ({
      key: s.id, label: s.name + " · " + s.role, type: "select",
      options: [{ value: "present", label: "Present" }, { value: "absent", label: "Absent" }, { value: "leave", label: "Leave" }, { value: "skip", label: "Not marked" }],
    }));
    if (!fields.length) { toast("Add staff first."); return; }
    const initial = {};
    fields.forEach((f) => {
      const a = db.attendance.find((x) => x.staffId === f.key && x.date === todayISO());
      initial[f.key] = a ? a.status : "skip";
    });
    openForm("Attendance · " + fmtDate(todayISO()), fields, initial, (vals) => {
      fields.forEach((f) => {
        const v = vals[f.key];
        if (v === "skip") return;
        const existing = db.attendance.find((x) => x.staffId === f.key && x.date === todayISO());
        const rec = { id: existing ? existing.id : uid("att"), staffId: f.key, date: todayISO(), status: v };
        if (existing) commitRecord("attendance", rec, "update", "Attendance updated: " + displayName("staff", f.key) + " · " + v);
        else commitRecord("attendance", rec, "create", "Attendance: " + displayName("staff", f.key) + " · " + v);
      });
      closeModal(); render();
    });
  });

  wrap.querySelector("#paySalary").addEventListener("click", () => {
    const staff = db.staff.filter((s) => s.active);
    if (!staff.length) { toast("Add staff first."); return; }
    openForm("Pay salary · " + fmtMonth(thisMonth()), [
      { key: "staffId", label: "Staff", type: "select", required: true, options: staff.map((s) => ({ value: s.id, label: s.name + " · " + fmtINR(s.salary) })) },
      { key: "amount", label: "Amount ₹", type: "number", required: true },
      { key: "paidOn", label: "Paid on", type: "date", value: todayISO(), required: true },
    ], {}, (v) => {
      const rec = { id: uid("pay"), staffId: v.staffId, month: thisMonth(), amount: Number(v.amount), paidOn: v.paidOn };
      commitRecord("payrolls", rec, "payment", "Salary paid: " + displayName("staff", v.staffId) + " · " + fmtMonth(rec.month) + " · " + fmtINR(rec.amount));
      closeModal(); render();
    });
  });
  root.appendChild(wrap);
};

/* ---------- money: expenses + P&L ---------- */
Views.money = (root) => {
  ensureMonthRecords(thisMonth());
  const wrap = h("<div></div>");
  const mk = thisMonth();
  const rentIn = db.rent.filter((r) => r.month === mk).reduce((s, r) => s + (Number(r.paidAmount) || 0), 0);
  const passIn = db.mealPasses.filter((p) => p.paid && p.date.slice(0, 7) === mk).reduce((s, p) => s + p.price, 0);
  const expOut = db.expenses.filter((e) => e.date.slice(0, 7) === mk).reduce((s, e) => s + Number(e.amount), 0);
  const salaryOut = db.payrolls.filter((p) => p.month === mk).reduce((s, p) => s + Number(p.amount), 0);
  const profit = rentIn + passIn - expOut - salaryOut;

  wrap.appendChild(h('<div class="card"><h2>Profit &amp; loss · ' + fmtMonth(mk) + "</h2>" +
    '<div class="grid2 wide">' +
    '<div class="stat good"><div class="v">' + fmtINR(rentIn) + '</div><div class="k">rent collected</div></div>' +
    '<div class="stat good"><div class="v">' + fmtINR(passIn) + '</div><div class="k">guest meal passes</div></div>' +
    '<div class="stat warn"><div class="v">' + fmtINR(expOut) + '</div><div class="k">expenses</div></div>' +
    '<div class="stat warn"><div class="v">' + fmtINR(salaryOut) + '</div><div class="k">salaries paid</div></div>' +
    '</div><hr class="sep"><div class="stat ' + (profit >= 0 ? "good" : "bad") + '"><div class="v">' + fmtINR(profit) + '</div><div class="k">' + (profit >= 0 ? "profit" : "loss") + " this month</div></div></div>"));

  const expCard = h('<div class="card"><h2>Expenses · ' + fmtMonth(mk) + '</h2><button class="btn primary" id="addE">+ Add expense</button><div id="expBody" style="margin-top:8px"></div></div>');
  const eb = expCard.querySelector("#expBody");
  const rows = db.expenses.filter((e) => e.date.slice(0, 7) === mk).sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!rows.length) eb.appendChild(h('<div class="empty" style="margin-top:8px">No expenses recorded this month.</div>'));
  rows.forEach((e) => {
    const line = h('<div class="item"><div class="grow"><div class="t">' + esc(e.category) + " · " + fmtINR(e.amount) + "</div>" +
      '<div class="d">' + fmtDate(e.date) + (e.note ? " · " + esc(e.note) : "") + "</div></div>" +
      '<div class="actions">' + historyBtn("expenses", e.id) + "</div></div>");
    eb.appendChild(line);
  });
  expCard.querySelector("#addE").addEventListener("click", () => {
    openForm("Add expense", [
      { key: "date", label: "Date", type: "date", value: todayISO(), required: true },
      { key: "category", label: "Category", type: "select", options: ["Groceries", "Rent", "Repairs", "Internet", "Electricity", "Gas", "Salary advance", "Other"].map((c) => ({ value: c, label: c })) },
      { key: "amount", label: "Amount ₹", type: "number", required: true },
      { key: "note", label: "Note", small: "optional" },
    ], {}, (v) => {
      const rec = Object.assign({ id: uid("exp") }, v, { amount: Number(v.amount) });
      commitRecord("expenses", rec, "create", "Expense: " + v.category + " · " + fmtINR(rec.amount) + " · " + fmtDate(v.date));
      closeModal(); render();
    });
  });
  wrap.appendChild(expCard);
  root.appendChild(wrap);
};

/* ---------- tenant view (read-only portal) ---------- */
Views.tenantview = (root) => {
  const wrap = h("<div></div>");
  const tenants = activeTenants();
  if (!tenants.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No active tenants yet.</div></div>'));
    root.appendChild(wrap); return;
  }
  wrap.appendChild(h('<div class="card"><h2>Tenant view <span class="mutetext">(read-only portal)</span></h2>' +
    '<p class="sub">What each tenant sees on their phone.</p>' +
    '<select id="tvSel" style="max-width:340px"></select></div>'));
  const sel = wrap.querySelector("#tvSel");
  tenants.forEach((t) => { const o = h('<option value="' + t.id + '">' + esc(t.name) + "</option>"); sel.appendChild(o); });
  sel.value = tenants[0].id;

  const body = h('<div id="tvBody"></div>');
  function draw() {
    const t = byId("tenants", sel.value);
    body.innerHTML = "";
    const bed = t.bedId ? byId("beds", t.bedId) : null;
    const room = bed ? byId("rooms", bed.roomId) : null;
    body.appendChild(h('<div class="card"><h2>Hi, ' + esc(t.name.split(" ")[0]) + " 👋</h2>" +
      '<p class="sub">' + esc(room ? room.name + " · bed " + bed.label : "") + " · joined " + fmtDate(t.joinedOn) + "</p>" +
      '<div class="d">Aadhaar e-KYC: ' + verifPill(t.aadhaarStatus) + " &nbsp; Police: " + verifPill(t.policeStatus) + "</div></div>"));

    // rent
    ensureMonthRecords(thisMonth());
    const r = db.rent.find((x) => x.tenantId === t.id && x.month === thisMonth());
    const rc = h('<div class="card"><h2>Your rent · ' + fmtMonth(thisMonth()) + "</h2><div id=\"rr\"></div></div>");
    const rr = rc.querySelector("#rr");
    if (r) {
      const bal = rentBalance(r);
      rr.appendChild(h('<div class="stat ' + (bal > 0 ? "warn" : "good") + '"><div class="v">' + fmtINR(bal) + '</div><div class="k">' + (bal > 0 ? "balance due by " + fmtDate(r.dueDate) : "paid — thank you!") + "</div></div>"));
      if (r.waiverStatus === "pending") rr.appendChild(h('<p class="mutetext">Waiver of ' + fmtINR(r.waiverAmount) + " requested — awaiting owner approval.</p>"));
      if (bal > 0 && db.settings.ownerVpa) {
        const btn = h('<button class="btn primary">Pay ' + fmtINR(bal) + " via UPI</button>");
        btn.addEventListener("click", () => {
          window.location.href = upiLink(r);
          setTimeout(() => toast("Opening UPI app — payment goes straight to " + db.settings.ownerVpa), 300);
        });
        rr.appendChild(btn);
      }
    }
    body.appendChild(rc);

    // receipts
    const myR = db.receipts.filter((x) => x.tenantId === t.id).sort((a, b) => (a.paidOn < b.paidOn ? 1 : -1));
    const rcpCard = h('<div class="card"><h2>Your receipts</h2><div id="rb"></div></div>');
    const rb = rcpCard.querySelector("#rb");
    if (!myR.length) rb.appendChild(h('<div class="empty">No receipts yet.</div>'));
    myR.forEach((x) => {
      const line = h('<div class="item"><div class="grow"><div class="t">' + esc(x.no) + " · " + fmtINR(x.amount) + "</div>" +
        '<div class="d">' + esc(x.note) + " · " + fmtDate(x.paidOn) + "</div></div>" +
        '<div class="actions"><button class="btn small vw">View</button></div></div>');
      line.querySelector(".vw").addEventListener("click", () => showReceipt(x));
      rb.appendChild(line);
    });
    body.appendChild(rcpCard);

    // meals
    const myMeals = db.mealBookings.filter((x) => x.tenantId === t.id && x.date === todayISO());
    body.appendChild(h('<div class="card"><h2>Today\'s meals</h2><p class="sub">' +
      (myMeals.length ? esc(myMeals.map((x) => x.meal).join(", ")) : "nothing booked for today") + "</p></div>"));

    // complaints
    const myC = db.complaints.filter((x) => x.tenantId === t.id);
    body.appendChild(h('<div class="card"><h2>Your complaints</h2><p class="sub">' +
      (myC.length ? esc(myC.map((c) => c.title + " (" + c.status + ")").join(" · ")) : "none — all good") + "</p></div>"));

    // agreement
    const ag = db.agreements.filter((a) => a.tenantId === t.id).slice(-1)[0];
    body.appendChild(h('<div class="card"><h2>Your agreement</h2><p class="sub">' +
      (ag ? "Signed by " + esc(ag.signedName) + " on " + fmtDateTime(ag.signedAt) + " · " + fmtINR(ag.rent) + "/month" : "not signed yet") + "</p></div>"));

    wireHistory(body);
  }
  sel.addEventListener("change", draw);
  wrap.appendChild(body);
  draw();
  root.appendChild(wrap);
};

/* ---------- history (all) ---------- */
Views.history = (root) => {
  const wrap = h("<div></div>");
  const entities = Array.from(new Set(db.audit.map((a) => a.entity))).sort();
  wrap.appendChild(h('<div class="card"><h2>Locked history</h2>' +
    '<p class="sub">Append-only log of every change. Entries are never edited or removed.</p>' +
    '<select id="hFilter" style="max-width:340px"></select><div id="hBody" style="margin-top:10px"></div></div>'));
  const f = wrap.querySelector("#hFilter");
  f.appendChild(h('<option value="">All records</option>'));
  entities.forEach((e) => f.appendChild(h('<option value="' + e + '">' + esc(e) + "</option>")));
  function draw() {
    const b = wrap.querySelector("#hBody");
    b.innerHTML = "";
    const list = db.audit.slice().reverse().filter((a) => !f.value || a.entity === f.value).slice(0, 200);
    if (!list.length) b.appendChild(h('<div class="empty">Nothing logged yet.</div>'));
    list.forEach((a) => {
      b.appendChild(h('<div class="hist-line"><b>' + esc(a.summary) + "</b>" +
        '<div class="when">#' + a.seq + " · " + esc(a.entity) + " · " + esc(a.action) + " · " + esc(a.actor) + " · " + fmtDateTime(a.ts) + "</div></div>"));
    });
  }
  f.addEventListener("change", draw);
  draw();
  root.appendChild(wrap);
};

/* ---------- settings ---------- */
Views.settings = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Settings</h2>' +
    '<p class="sub">Owner details used on UPI links and receipts.</p>' +
    '<button class="btn primary" id="editSet">Edit PG details</button>' +
    '<hr class="sep">' +
    '<p class="sub"><b>Backup.</b> Data lives only in this browser. Export a JSON backup regularly; import restores everything including locked history.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="btn" id="expBtn">⬇ Export backup (JSON)</button>' +
    '<button class="btn" id="impBtn">⬆ Import backup</button>' +
    '<input type="file" id="impFile" accept="application/json" style="display:none">' +
    "</div><hr class=\"sep\">" +
    '<p class="sub"><b>Data.</b> Load a realistic demo PG (1 property, 3 rooms, 4 tenants, rent history, complaints) — replaces current data. Or start clean.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="btn primary" id="demoBtn">Load demo data</button>' +
    '<button class="btn danger" id="wipeBtn">Start clean (erase everything)</button>' +
    "</div></div>"));

  const stats = db.audit.length;
  wrap.appendChild(h('<div class="card"><p class="mutetext">' + stats + " locked history entries · data stored locally in this browser only · nothing is sent anywhere.</p></div>"));

  wrap.querySelector("#editSet").addEventListener("click", () => {
    openForm("PG details", [
      { key: "pgName", label: "PG name", required: true },
      { key: "ownerName", label: "Owner name", required: true },
      { key: "ownerVpa", label: "UPI VPA", small: "e.g. yourname@upi — rent is paid straight here", required: true },
      { key: "elecRate", label: "Electricity rate ₹/unit", type: "number" },
      { key: "mealPrice", label: "Guest meal price ₹", type: "number" },
    ], db.settings, (v) => {
      v.elecRate = Number(v.elecRate); v.mealPrice = Number(v.mealPrice);
      db.settings = Object.assign({}, db.settings, v);
      logAction("settings", "main", "update", "PG details updated: " + v.pgName + " · VPA " + v.ownerVpa, v);
      closeModal(); render();
    });
  });
  wrap.querySelector("#expBtn").addEventListener("click", () => { exportJSON(); toast("Backup downloaded."); });
  wrap.querySelector("#impBtn").addEventListener("click", () => wrap.querySelector("#impFile").click());
  wrap.querySelector("#impFile").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (!f) return;
    importJSON(f).then(() => { toast("Backup restored."); render(); }).catch((err) => toast(err.message));
  });
  wrap.querySelector("#demoBtn").addEventListener("click", () => {
    if (!confirm("Load demo data? This replaces the current data in this browser.")) return;
    loadDemoData(); currentTab = "dashboard"; render(); toast("Demo data loaded.");
  });
  wrap.querySelector("#wipeBtn").addEventListener("click", () => {
    if (!confirm("Erase ALL data, including locked history? Export a backup first if unsure.")) return;
    db = blankDB(); saveDB(); currentTab = "dashboard"; render(); toast("All data erased. Clean start.");
  });
  root.appendChild(wrap);
};

/* ---------- boot ---------- */
(function boot() {
  const savedTheme = localStorage.getItem("pgm-theme");
  if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);
  document.getElementById("themeBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("pgm-theme", next);
  });

  const hadData = !!localStorage.getItem(DB_KEY);
  if (!hadData) {
    // first run: offer demo data on the dashboard
    Views.dashboard = (function (orig) {
      return function (root) {
        if (!db.properties.length && !db.tenants.length) {
          const welcome = h('<div class="card"><h2>Welcome to PG Manager</h2>' +
            '<p class="sub">Rent with UPI straight to the owner, meals, complaints, staff, P&amp;L — and a locked, tamper-evident history of every change.</p>' +
            '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
            '<button class="btn primary" id="ld">Load demo data</button>' +
            '<button class="btn" id="sk">Start clean</button></div></div>');
          welcome.querySelector("#ld").addEventListener("click", () => { loadDemoData(); render(); });
          welcome.querySelector("#sk").addEventListener("click", () => { render(); });
          root.appendChild(welcome);
        }
        orig(root);
      };
    })(Views.dashboard);
  }
  render();
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("sw.js").catch((err) => console.warn("SW registration skipped:", err.message));
  }
})();
