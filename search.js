/* Search bar in the header — always visible, one long box.
   Finds anything in the app: pages and things you can do ("add tenant",
   "meter photo", "sign out"), people (tenants, managers, staff, enquiries),
   places (PGs, rooms, beds) and repairs. Results drop down under the box;
   arrow keys + Enter work on a laptop, a tap works on a phone. "/" jumps
   to the box from anywhere. */
"use strict";

/* Extra words people may type for each page. */
const SEARCH_WORDS = {
  dash: "home start today dashboard overview",
  rent: "payment paid unpaid due pending upi receipt collect money rent",
  tenants: "people resident guest boarder aadhaar kyc profile tenant",
  properties: "pg property building hostel room bed vacant empty occupied",
  report: "monthly report summary month print pdf share",
  bookings: "enquiry enquiries booking lead visitor waitlist waiting new person call",
  electricity: "meter light bill units reading electricity current",
  meals: "food meal menu mess tiffin plate breakfast lunch dinner pass",
  complaints: "repair complaint maintenance fix broken problem issue",
  staff: "staff cook cleaner guard salary attendance worker",
  money: "money profit loss expense income p&l pnl accounts",
  history: "history audit log changes who did",
  settings: "settings upi pg name backup export import",
  managers: "manager warden invite access login team",
  camera: "camera attendance face",
};

/* Things you can do, each opening the page and (where possible) the form. */
function searchActions(role) {
  const owner = role === "owner";
  const list = [
    { label: "Add tenant", sub: "Someone is moving in", words: "new tenant move in admit join", route: "tenants", fn: () => addTenantForm() },
    { label: "Record payment", sub: "Rent page · tap Record payment on a tenant", words: "pay paid collect rent receive cash upi", route: "rent" },
    { label: "Not paid yet", sub: "Who still owes rent", words: "unpaid due pending dues defaulter late", route: "rent" },
    { label: "Empty beds", sub: "PGs page shows empty beds per PG", words: "vacant free available bed", route: "properties" },
    { label: "New enquiry", sub: "Someone asked for a bed", words: "enquiry booking lead walk in call", route: "bookings", click: "#addB" },
    { label: "Meter photo", sub: "Take this month's meter photo", words: "electricity meter reading photo camera units", route: "electricity", fn: () => meterPhotoFlow() },
    { label: "Log complaint", sub: "Something needs repair", words: "repair complaint fix broken", route: "complaints", click: "#addC" },
    { label: "Add staff", sub: "Cook, cleaner, guard…", words: "staff worker employee", route: "staff", click: "#addS" },
    { label: "Book a meal", sub: "Food page", words: "meal food plate", route: "meals", click: "#addBook" },
    { label: "Check Aadhaar", sub: "Open a tenant, then Check Aadhaar", words: "aadhaar kyc verify id document qr", route: "tenants" },
    { label: "Leaving date", sub: "Open a tenant, then Leaving date", words: "notice vacate move out checkout leaving", route: "tenants" },
    { label: "Dark / light screen", sub: "Change the screen colours", words: "dark light theme night", fn: () => { const t = document.getElementById("themeBtn"); if (t) t.click(); } },
    { label: "Sign out", sub: "Leave this device", words: "logout log out sign out exit", fn: () => signOutAndReload() },
  ];
  if (owner) list.push(
    { label: "Add PG", sub: "A new building", words: "new pg property building hostel", route: "properties", fn: () => propForm(null, () => render()) },
    { label: "Add manager", sub: "Send a WhatsApp invite", words: "new manager invite warden", route: "managers", fn: () => addManagerFlow() },
    { label: "Add expense", sub: "Money page", words: "expense spend bill cost", route: "money", click: "#addE" },
    { label: "Backup / export", sub: "Settings page", words: "backup export download data excel", route: "settings" },
    { label: "Approve meter readings", sub: "Electricity page", words: "approve reading meter check", route: "electricity" },
  );
  return list.filter((a) => !a.route || ROUTES.canAccess(role, a.route));
}

/* 3 = starts with, 2 = a word starts with, 1 = found inside */
function hitScore(q, label, extra) {
  const n = norm(q);
  if (!n) return 0;
  const l = String(label || "").toLowerCase();
  if (norm(l).indexOf(n) === 0) return 3;
  if (l.split(/[\s›·,()&-]+/).some((w) => norm(w).indexOf(n) === 0)) return 2;
  if (norm(l).indexOf(n) >= 0) return 1.5;
  if (extra && extra.some((f) => norm(f).indexOf(n) >= 0)) return 1;
  return 0;
}

// pages and actions edge ahead of a person with the same kind of match
function bonus(score, extra) { return score > 0 ? score + extra : 0; }

function searchEverything(q) {
  const prof = currentProfile();
  if (!prof || !norm(q)) return [];
  const role = prof.role;
  const out = [];
  const add = (group, score, label, sub, href, more) => { if (score > 0) out.push(Object.assign({ group, score, label, sub, href }, more || {})); };

  // pages
  (ROUTES.ROLE_NAV[role] || []).forEach((id) => {
    const label = ROUTES.NAV_LABELS[id] || id;
    add("Pages", bonus(hitScore(q, label, [SEARCH_WORDS[id] || "", ROUTES.NAV_HELP[id] || ""]), 0.5), label, ROUTES.NAV_HELP[id] || "Open " + label, "#/" + id, { icon: ROUTES.NAV_ICONS[id] });
  });
  // things to do
  searchActions(role).forEach((a) => add("Things to do", bonus(hitScore(q, a.label, [a.words, a.sub]), 0.4), a.label, a.sub, a.route ? "#/" + a.route : "", { action: a }));

  // people
  db.tenants.forEach((t) => {
    const pl = tenantPlace(t);
    add("Tenants", hitScore(q, t.name, [t.phone, t.email, t.aadhaarLast4 && "aadhaar " + t.aadhaarLast4]),
      t.name, (t.status === "active" ? (pl.bed ? bedName(pl.bed) : "no bed") : "moved out") + (t.phone ? " · " + t.phone : ""),
      "#/tenants/" + t.id, { propId: pl.prop ? pl.prop.id : "" });
  });
  if (role === "owner" && typeof _mgr !== "undefined" && _mgr.list) {
    _mgr.list.forEach((m) => add("Managers", hitScore(q, m.name || m.email, [m.email, m.phone, "manager"]),
      m.name || m.email, "Manager · " + pgNamesOf(m.propertyIds) + (m.active === false ? " · switched off" : ""), "#/managers/" + m.userId));
  }
  (db.staff || []).forEach((s) => add("Staff", hitScore(q, s.name, [s.phone, s.role]), s.name, (s.role || "Staff") + (s.phone ? " · " + s.phone : ""), "#/staff"));
  (db.bookings || []).forEach((b) => add("Enquiries", hitScore(q, b.name, [b.phone]), b.name,
    (BOOKING_WORDS[b.status] || b.status || "") + (b.phone ? " · " + b.phone : ""), "#/bookings/" + b.id));

  // places
  db.properties.forEach((p) => add("PGs", hitScore(q, p.name, [p.address]), p.name, p.address || roomsOfProp(p.id).length + " rooms", "#/properties/" + p.id, { propId: p.id }));
  db.rooms.forEach((r) => {
    const pn = displayName("properties", r.propId);
    const rl = /^room\b/i.test(r.name) ? r.name : "Room " + r.name;
    add("Rooms", hitScore(q, r.name, [rl, pn + r.name]), rl, pn + " · " + bedsOfRoom(r.id).length + " beds",
      "#/properties/" + r.propId + "/" + r.id, { propId: r.propId });
  });
  if (norm(q).length >= 2) db.beds.forEach((b) => {
    const r = byId("rooms", b.roomId);
    if (!r) return;
    add("Beds", hitScore(q, r.name + " " + b.label, [r.name + b.label, "bed" + r.name + b.label]), bedName(b),
      ({ occupied: "Occupied", empty: "Empty", repair: "Under repair" })[bedState(b)] || "", "#/properties/" + r.propId + "/" + r.id, { propId: r.propId });
  });
  (db.complaints || []).forEach((c) => add("Repairs", hitScore(q, c.title, [c.details]), c.title, c.status === "resolved" ? "Done" : "Open", "#/complaints"));

  // groups ordered by their best hit, items by score then name
  const best = {};
  out.forEach((o) => { best[o.group] = Math.max(best[o.group] || 0, o.score); });
  const order = ["Pages", "Things to do", "Tenants", "Managers", "Staff", "Enquiries", "PGs", "Rooms", "Beds", "Repairs"];
  out.sort((a, b) => (best[b.group] - best[a.group]) || (order.indexOf(a.group) - order.indexOf(b.group)) ||
    (b.score - a.score) || String(a.label).localeCompare(String(b.label)));
  return out;
}

/* What shows when the box is empty and focused: the pages, so a first-time
   user sees what the app can do. */
function searchStarters() {
  const prof = currentProfile();
  if (!prof) return [];
  return (ROUTES.ROLE_NAV[prof.role] || []).map((id) => ({
    group: "Go to", label: ROUTES.NAV_LABELS[id] || id, sub: ROUTES.NAV_HELP[id] || "", href: "#/" + id, icon: ROUTES.NAV_ICONS[id],
  }));
}

function runSearchItem(it) {
  // a person or place outside the chosen PG: show all PGs so the page can open
  if (it.propId && pgScope && it.propId !== pgScope) {
    pgScope = "";
    try { localStorage.setItem("pgm-scope", ""); } catch (_) { /* ignore */ }
  }
  const a = it.action;
  const after = () => {
    if (!a) return;
    if (a.fn) a.fn();
    else if (a.click) { const b = document.querySelector(a.click); if (b) b.click(); }
  };
  if (it.href && location.hash !== it.href) {
    location.hash = it.href;
    setTimeout(after, 120);
  } else {
    if (it.href) render();
    after();
  }
}

function renderSearchBar() {
  const prof = currentProfile();
  let wrap = document.getElementById("gsWrap");
  if (!prof || prof.role === "tenant") { if (wrap) wrap.remove(); return; }
  if (wrap) return; // built once; a refresh of the page must not wipe what is typed
  wrap = h('<div id="gsWrap" class="gsbar" role="search">' +
    '<span class="ico" aria-hidden="true">🔍</span>' +
    '<input type="search" id="gsInput" autocomplete="off" enterkeyhint="search" ' +
    'placeholder="Search tenant, room, PG, or what to do (e.g. add tenant)" aria-label="Search everything">' +
    '<kbd class="gskey" aria-hidden="true">/</kbd>' +
    '<div class="gsdrop" role="listbox" hidden></div></div>');
  const inp = wrap.querySelector("input");
  const drop = wrap.querySelector(".gsdrop");
  let items = [];
  let sel = 0;

  const highlight = () => {
    drop.querySelectorAll(".gs-item").forEach((el, i) => el.classList.toggle("on", i === sel));
    const on = drop.querySelector(".gs-item.on");
    if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest" });
  };
  const close = () => { drop.hidden = true; wrap.classList.remove("open"); };
  const paint = () => {
    const q = inp.value.trim();
    items = q ? searchEverything(q).slice(0, 40) : searchStarters();
    sel = 0;
    drop.innerHTML = "";
    if (!items.length) {
      drop.appendChild(h('<div class="gs-none">Nothing found for “' + esc(q) + '”. Try a name, mobile number or room number.</div>'));
    }
    let group = "";
    items.forEach((it, i) => {
      if (it.group !== group) { group = it.group; drop.appendChild(h('<div class="gs-group">' + esc(group) + "</div>")); }
      const el = h('<a class="gs-item" role="option" href="' + esc(it.href || "#") + '">' +
        (it.icon ? '<span class="gi" aria-hidden="true">' + esc(it.icon) + "</span>" : "") +
        '<span class="gt"><span class="t">' + esc(it.label) + '</span><span class="d">' + esc(it.sub || "") + "</span></span></a>");
      el.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus until the click lands
      el.addEventListener("mouseenter", () => { sel = i; highlight(); });
      el.addEventListener("click", (e) => { e.preventDefault(); choose(i); });
      drop.appendChild(el);
    });
    drop.hidden = false;
    wrap.classList.add("open");
    highlight();
  };
  const choose = (i) => {
    const it = items[i];
    if (!it) return;
    inp.value = "";
    close();
    inp.blur();
    runSearchItem(it);
  };

  inp.addEventListener("input", paint);
  inp.addEventListener("focus", () => {
    if (prof.role === "owner" && typeof mgrLoad === "function") mgrLoad().then(() => { if (document.activeElement === inp) paint(); });
    paint();
  });
  inp.addEventListener("blur", () => setTimeout(close, 150));
  inp.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (items.length) { sel = (sel + 1) % items.length; highlight(); } }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (items.length) { sel = (sel - 1 + items.length) % items.length; highlight(); } }
    else if (e.key === "Enter") { e.preventDefault(); choose(sel); }
    else if (e.key === "Escape") { inp.value = ""; close(); inp.blur(); }
  });

  // the long hint fits a laptop; a phone gets the short one
  const mq = window.matchMedia ? window.matchMedia("(min-width: 860px)") : null;
  const hint = () => { inp.placeholder = mq && mq.matches ? "Search tenant, room, PG, or what to do (e.g. add tenant)" : "Search anything: name, room, PG…"; };
  hint();
  if (mq && mq.addEventListener) mq.addEventListener("change", hint);

  const row = document.querySelector(".app-header .row1");
  row.insertBefore(wrap, document.getElementById("pgTitle").nextSibling);
}

/* "/" from anywhere puts the cursor in the search box. */
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || "";
  if (/INPUT|TEXTAREA|SELECT/.test(tag) || document.querySelector(".overlay")) return;
  const inp = document.getElementById("gsInput");
  if (!inp) return;
  e.preventDefault();
  inp.focus();
});
