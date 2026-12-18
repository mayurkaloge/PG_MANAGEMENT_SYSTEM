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
function toast(msg, action) {
  let el = document.getElementById("toast");
  el.textContent = msg;
  const oldBtn = el.querySelector("button");
  if (oldBtn) oldBtn.remove();
  if (action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = action.label || "Retry";
    btn.addEventListener("click", () => { el.classList.remove("show"); action.onClick(); });
    el.appendChild(btn);
  }
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 6000);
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
  // the save button lives outside <form>, so it needs an explicit form
  // association — a bare type=submit out here would never submit anything
  foot.appendChild(h('<button type="submit" form="pgm-form" class="btn primary">' + esc(saveLabel || "Save") + "</button>"));
  form.id = "pgm-form";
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
  box.appendChild(h('<div class="mhead"><h2>History</h2><button class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>'));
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
  if (v === "verified") return pill("Verified", "good");
  if (v === "rejected") return pill("Not OK", "bad");
  if (v === "submitted") return pill("Documents collected", "warn");
  return pill("Not checked", "bad");
}

/* =========================================================
   VIEWS
   ========================================================== */
/* V2: the 13-tab bar is gone. Login decides the single screen you land on;
   everything else is a drill-down. The role→route map lives in routes.js and
   is the same data the tests check. */
const ROUTES = window.PGM_ROUTES;
let currentTab = "dash";
let lastPageKey = "";
const scrollMem = {};
let signedIn = false;
/* auth.js flips this once the profile is confirmed; render() gates on it. */
function setSignedIn(v) { signedIn = !!v; }

/* Menus. Laptop: the everyday sections as tabs across the top (DESK_NAV);
   phone: a bottom bar of the four daily things (PRIMARY_NAV). Everything
   else is one tap away on "More". */
function moreCounts() {
  const c = {};
  c.complaints = db.complaints.filter((x) => x.status !== "resolved").length;
  c.bookings = db.bookings.filter((x) => x.status === "new").length;
  c.electricity = db.readings.filter((x) => x.status === "flagged").length;
  return c;
}
const WIDE = window.matchMedia ? window.matchMedia("(min-width: 860px)") : { matches: false };
function navShown(role) {
  const all = ROUTES.ROLE_NAV[role] || [];
  const list = (WIDE.matches ? ROUTES.DESK_NAV : ROUTES.PRIMARY_NAV)[role] || [];
  return list.filter((id) => all.indexOf(id) >= 0);
}
function navRest(role) {
  const shown = navShown(role);
  return (ROUTES.ROLE_NAV[role] || []).filter((id) => shown.indexOf(id) < 0);
}
function renderNav() {
  const nav = document.getElementById("tabs");
  nav.innerHTML = "";
  const profile = api.cachedProfile();
  if (!profile) return;
  const shown = navShown(profile.role);
  const rest = navRest(profile.role);
  document.body.classList.toggle("has-bottomnav", shown.length > 0);
  if (!shown.length) return;
  const counts = moreCounts();
  // laptop: ☰ at the start opens every section; it stands in for "More"
  if (WIDE.matches) {
    const hb = h('<button type="button" class="navburger" data-tab="menu" aria-label="All sections" title="All sections"><span class="bars" aria-hidden="true"><i></i><i></i><i></i></span></button>');
    const n = rest.reduce((s, x) => s + (counts[x] || 0), 0);
    if (n) hb.appendChild(h('<span class="bubble">' + n + "</span>"));
    hb.addEventListener("click", openNavDrawer);
    nav.appendChild(hb);
  }
  shown.concat(rest.length && !WIDE.matches ? ["more"] : []).forEach((id) => {
    const on = id === currentTab || (id === "more" && rest.indexOf(currentTab) >= 0);
    const b = h('<button data-tab="' + id + '"><span class="ni" aria-hidden="true">' + esc(ROUTES.NAV_ICONS[id] || "") + "</span>" +
      '<span class="nl">' + esc(id === "money" ? "Money" : (ROUTES.NAV_LABELS[id] || id)) + "</span></button>");
    if (on) { b.classList.add("active"); b.setAttribute("aria-current", "page"); }
    const n = id === "more" ? rest.reduce((s, x) => s + (counts[x] || 0), 0) : (counts[id] || 0);
    if (n) b.appendChild(h('<span class="bubble">' + n + "</span>"));
    b.addEventListener("click", () => { location.hash = "#/" + id; });
    nav.appendChild(b);
  });
}
/* The ☰ panel: every section the role can open, with what it is for,
   plus dark screen and sign out. Slides in from the left. */
function openNavDrawer() {
  const profile = api.cachedProfile();
  if (!profile) return;
  const counts = moreCounts();
  const ov = h('<div class="navdrawer-ov" role="dialog" aria-label="All sections"><aside class="navdrawer">' +
    '<div class="nd-head"><img src="logo.svg" width="32" height="32" alt=""><b>PG Manager</b><button type="button" class="nd-x" aria-label="Close">✕</button></div>' +
    '<nav class="nd-list"></nav><div class="nd-foot"></div></aside></div>');
  const close = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
  ov.querySelector(".nd-x").addEventListener("click", close);
  const list = ov.querySelector(".nd-list");
  (ROUTES.ROLE_NAV[profile.role] || []).forEach((id) => {
    const n = counts[id] || 0;
    const a = h('<a class="nd-item' + (id === currentTab ? " on" : "") + '" href="#/' + id + '"><span class="ni" aria-hidden="true">' + esc(ROUTES.NAV_ICONS[id] || "") + "</span>" +
      '<span class="nt"><span class="l">' + esc(ROUTES.NAV_LABELS[id] || id) + "</span>" + (ROUTES.NAV_HELP[id] ? '<span class="h">' + esc(ROUTES.NAV_HELP[id]) + "</span>" : "") + "</span>" +
      (n ? '<span class="bubble">' + n + "</span>" : "") + "</a>");
    a.addEventListener("click", close);
    list.appendChild(a);
  });
  const foot = ov.querySelector(".nd-foot");
  const dark = h('<button type="button" class="btn">◐ Dark screen</button>');
  dark.addEventListener("click", () => { const t = document.getElementById("themeBtn"); if (t) t.click(); });
  const out = h('<button type="button" class="btn danger">Sign out</button>');
  out.addEventListener("click", signOutAndReload);
  foot.appendChild(dark); foot.appendChild(out);
  document.body.appendChild(ov);
  setTimeout(() => ov.classList.add("in"), 10);
  const first = ov.querySelector(".nd-item.on") || ov.querySelector(".nd-item");
  if (first) first.focus();
}

// turning a tablet or resizing the window swaps the menu
if (WIDE.addEventListener) WIDE.addEventListener("change", () => { if (signedIn) render(); });

/* Back: to the page you came from inside the app; opened from a link with
   nothing before it, one level up (tenant → Tenants, a section → Home). */
const navTrail = [];
function noteVisit(hash) {
  if (navTrail[navTrail.length - 1] === hash) return;
  if (navTrail[navTrail.length - 2] === hash) navTrail.pop(); // came back
  else navTrail.push(hash);
}
function parentOf(tab, args) {
  if (tab === "properties" && args.length > 1) return "#/properties/" + args[0];
  if (args.length) return "#/" + tab;
  const prof = api.cachedProfile();
  if (prof && navRest(prof.role).indexOf(tab) >= 0) return "#/more";
  return "#/dash";
}
function renderBackButton(tab, args) {
  let b = document.getElementById("backBtn");
  if (!b) {
    b = h('<button class="iconbtn backbtn" id="backBtn" title="Back" aria-label="Back"><span aria-hidden="true">‹</span><span class="bl">Back</span></button>');
    b.addEventListener("click", () => {
      if (navTrail.length > 1) history.back();
      else location.hash = b.dataset.up || "#/dash";
    });
    const row = document.querySelector(".app-header .row1");
    row.insertBefore(b, row.firstChild);
  }
  b.dataset.up = parentOf(tab, args);
  b.hidden = tab === "dash";
  // laptop: Back and the page name sit on their own light strip under the menu
  // laptop: Back, the page name and WHICH PG you are looking at, on their
  // own light strip under the menu (the PG choice is too important to hide)
  const ph = document.getElementById("pagehead");
  ph.innerHTML = "";
  ph.hidden = false;
  if (tab !== "dash") {
    const pb = h('<button type="button" class="btn small backlink"><span aria-hidden="true">‹</span> Back</button>');
    pb.addEventListener("click", () => b.click());
    ph.appendChild(pb);
  }
  ph.appendChild(h('<h2 class="phtitle">' + esc(ROUTES.NAV_LABELS[tab] || "") + "</h2>"));
  const pick = typeof pgPick === "function" ? pgPick() : null;
  if (pick) {
    const lab = h('<label class="stripscope"><span>Showing</span></label>');
    lab.appendChild(pick);
    if (scopeValid()) lab.classList.add("one");
    ph.appendChild(lab);
  }
}

/* "More": everything used less often, as big labelled tiles, plus the account. */
Views.more = (root) => {
  const profile = currentProfile();
  const extra = navRest(profile.role);
  const counts = moreCounts();
  const wrap = h('<div></div>');
  const grid = h('<div class="moregrid"></div>');
  extra.forEach((id) => {
    const n = counts[id] || 0;
    const a = h('<a class="moretile" data-go="' + id + '" href="#/' + id + '"><span class="mi" aria-hidden="true">' + esc(ROUTES.NAV_ICONS[id] || "") + "</span>" +
      '<span class="ml">' + esc(ROUTES.NAV_LABELS[id] || id) + (n ? ' <span class="bubble">' + n + "</span>" : "") + "</span>" +
      '<span class="mh">' + esc(ROUTES.NAV_HELP[id] || "") + "</span></a>");
    grid.appendChild(a);
  });
  wrap.appendChild(grid);
  const acct = h('<div class="card"><h3>Your account</h3><p class="sub">Signed in as <b>' + esc(profile.role === "owner" ? "Owner" : "Manager") + "</b>" +
    (profile.email ? " · " + esc(profile.email) : "") + '</p><div class="actions" style="display:flex;gap:8px;flex-wrap:wrap"></div></div>');
  const dark = h('<button class="btn">◐ Dark / light screen</button>');
  dark.addEventListener("click", () => { const t = document.getElementById("themeBtn"); if (t) t.click(); });
  const out = h('<button class="btn danger" id="signOutBtn">Sign out</button>');
  out.addEventListener("click", signOutAndReload);
  acct.querySelector(".actions").appendChild(dark);
  acct.querySelector(".actions").appendChild(out);
  wrap.appendChild(acct);
  root.appendChild(wrap);
};

function renderUserChip() {
  const old = document.getElementById("userChip");
  if (old) old.remove();
  const profile = api.cachedProfile();
  if (!profile) return;
  const label = { owner: "Owner", manager: "Manager", tenant: "Tenant" }[profile.role] || profile.role;
  const chip = h('<span id="userChip" class="user-chip">' + esc(label) + "</span>");
  // tenants have no "More" page, and a laptop shows no "More" tab: sign-out
  // sits in the header there (on a phone, staff find it on "More")
  const b = h(' <button class="btn small hsignout" id="hdrSignOut">Sign out</button>');
  if (profile.role !== "tenant") b.classList.add("desk-only");
  b.addEventListener("click", signOutAndReload);
  chip.appendChild(b);
  document.querySelector(".app-header .row1").appendChild(chip);
}

function notPermitted(root, viewId) {
  const card = h('<div class="card"><h2>Not permitted</h2>' +
    '<p class="sub">Your account (' + esc(currentProfile().role) + ") can\u2019t open \u201C" +
    esc(ROUTES.NAV_LABELS[viewId] || viewId) + "\u201D. Nothing was shown.</p></div>");
  const back = h('<button class="btn primary">Back to your dashboard</button>');
  back.addEventListener("click", () => { location.hash = "#/dash"; });
  card.appendChild(back);
  root.appendChild(card);
}

function render() {
  /* OD-3: a leaving view closes its frame source — a live getUserMedia stream
     must never outlive the camera view that opened it. */
  if (typeof window !== "undefined" && typeof window.__pgmViewCleanup === "function") {
    try { window.__pgmViewCleanup(); } catch (err) { console.error("view cleanup:", err); }
    window.__pgmViewCleanup = null;
  }
  /* Remember the scroll position of each page: Back lands where you were,
     and a refresh of the same page keeps its place. */
  const pageKey = location.hash || "#/dash";
  const keepY = pageKey === lastPageKey ? window.scrollY : null;
  if (lastPageKey && pageKey !== lastPageKey) scrollMem[lastPageKey] = window.scrollY;
  lastPageKey = pageKey;
  setTimeout(() => window.scrollTo(0, keepY != null ? keepY : (scrollMem[pageKey] || 0)), 0);
  view.innerHTML = "";
  const profile = api.cachedProfile();
  document.body.classList.toggle("role-tenant", !!(signedIn && profile && profile.role === "tenant"));
  document.body.classList.toggle("signed-out", !(signedIn && profile));
  if (!signedIn || !profile) {
    document.body.classList.remove("has-bottomnav");
    const bb = document.getElementById("backBtn");
    if (bb) bb.hidden = true;
    document.getElementById("pagehead").hidden = true;
    document.getElementById("tabs").innerHTML = "";
    const chip = document.getElementById("userChip");
    if (chip) chip.remove();
    document.querySelector("#pgTitle").innerHTML = esc(db.settings.pgName);
    renderLogin(view);
    return;
  }
  const parts = (location.hash || "").replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  currentTab = parts[0] || "dash";
  const routeArgs = parts.slice(1);
  noteVisit(location.hash || "#/dash");
  renderNav();
  renderUserChip();
  renderSearchBar();
  renderBackButton(currentTab, routeArgs);
  if (currentTab === "join") { // an invite link opened while already signed in
    const c = h('<div class="card"><h2>You are already signed in</h2><p class="sub">This link is for a new manager. Sign out first if you want to use it on this phone.</p>' +
      '<div class="actions"><button class="btn primary">Sign out</button><a class="btn" href="#/dash">Go to Home</a></div></div>');
    c.querySelector("button").addEventListener("click", signOutAndReload);
    view.appendChild(c);
    return;
  }
  if (!ROUTES.canAccess(profile.role, currentTab)) {
    notPermitted(view, currentTab);
  } else {
    const fn = Views[currentTab] || Views.dash;
    withScope(() => fn(view, routeArgs));
    wireHistory(view);
  }
  renderScopePicker(); // after the page: list pages carry their own PG picker
  document.title = db.settings.pgName + " · PG Manager";
  document.querySelector("#pgTitle").innerHTML = esc(headerTitle(profile));
}

/* Header title: the page you are on. WHERE you are (which PG) is the
   "📍" picker under it — never the business name, which reads as if one PG
   were open. */
function headerTitle(profile) {
  if (profile.role === "tenant") return db.settings.pgName;
  // the header is one row on a phone: short words there, full words on More
  const SHORT = { report: "Report", money: "Money", bookings: "Enquiries", complaints: "Repairs" };
  return SHORT[currentTab] || ROUTES.NAV_LABELS[currentTab] || "";
}

/* The Views registry itself is declared in dashboards.js, which loads first
   and is where the per-role dashboards register (shared global lexical scope). */


/* Properties, rooms, beds and the tenant list/profile live in places.js. */

/* ---------- bookings, enquiries, waitlist ---------- */
/* Enquiries: who asked for a bed. The list shows name (a link to the
   enquiry's own page), where things stand and ONE next step; the page shows
   everything we know and, once they move in, links to their tenant profile. */
const BOOKING_WORDS = { new: "New", contacted: "Called", confirmed: "Booked", "moved-in": "Moved in", converted: "Moved in", closed: "Closed" };
const BOOKING_PILL = { new: "warn", contacted: "", confirmed: "good", "moved-in": "good", converted: "good", closed: "" };
const BOOKING_TYPE = { enquiry: "Asked about a bed", booking: "Booking", waitlist: "Waiting list" };
function bookingPill(b) { return pill(BOOKING_WORDS[b.status] || b.status, BOOKING_PILL[b.status] || ""); }
function bookingLink(b) { return '<a class="xlink" href="#/bookings/' + esc(b.id) + '">' + esc(b.name) + "</a>"; }
function bookingTenant(b) { // the tenant this enquiry became, matched on phone
  if (b.status !== "moved-in" && b.status !== "converted") return null;
  const ph = String(b.phone || "").replace(/\D/g, "").slice(-10);
  return ph ? db.tenants.find((t) => String(t.phone || "").replace(/\D/g, "").slice(-10) === ph) || null : null;
}
/* the one obvious next step for an enquiry */
function bookingNext(b) {
  if (b.status === "new") return ["Mark called", () => { save("bookings", Object.assign({}, b, { status: "contacted" }), "update", "Enquiry called: " + b.name); render(); }, "primary"];
  if (b.status === "contacted") return ["Confirm booking", () => { save("bookings", Object.assign({}, b, { type: "booking", status: "confirmed" }), "update", "Booking confirmed: " + b.name); render(); }, "okbtn"];
  if (b.status === "confirmed") return ["Add as tenant", () => moveInFromBooking(b), "primary"];
  return null;
}
function bookingMore(b) {
  return [
    ["Edit details", () => bookingForm(b, () => render())],
    b.status === "new" && ["Confirm booking", () => { save("bookings", Object.assign({}, b, { type: "booking", status: "confirmed" }), "update", "Booking confirmed: " + b.name); render(); }],
    b.status !== "moved-in" && b.status !== "converted" && b.status !== "closed" && ["Close (not coming)", () => { save("bookings", Object.assign({}, b, { status: "closed" }), "update", "Enquiry closed: " + b.name); render(); }],
    b.status === "closed" && ["Open again", () => { save("bookings", Object.assign({}, b, { status: "new" }), "update", "Enquiry opened again: " + b.name); render(); }],
    ["History", () => showHistory("bookings", b.id)],
  ];
}

Views.bookings = (root, args) => {
  if (args && args[0]) return bookingPage(root, args[0]);
  const mem = pageMem("bookings", { filter: "open" });
  const wrap = h("<div></div>");
  const head = h('<div class="pagebar"><span class="sub">People who asked for a bed.</span></div>');
  const add = h('<button class="btn primary" id="addB">+ New enquiry</button>');
  add.addEventListener("click", () => bookingForm(null, () => render()));
  head.appendChild(add);
  wrap.appendChild(head);

  const all = db.bookings.slice();
  const isOpen = (b) => b.status === "new" || b.status === "contacted" || b.status === "confirmed";
  const groups = {
    open: all.filter(isOpen),
    done: all.filter((b) => b.status === "moved-in" || b.status === "converted"),
    closed: all.filter((b) => b.status === "closed"),
    all,
  };
  if (!all.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No enquiries yet. Note down the next call or walk-in so nobody is forgotten.</div></div>'));
    root.appendChild(wrap);
    return;
  }
  const tools = h('<div class="card tools"></div>');
  tools.appendChild(toolRow(searchBox({
    mem, placeholder: "Search name or phone",
    suggest: (q) => all.filter((b) => matches(q, b.name, b.phone)).map((b) => ({ label: b.name, sub: (BOOKING_WORDS[b.status] || "") + " · " + (b.phone || ""), href: "#/bookings/" + b.id })),
    onType: () => paint(),
  })));
  tools.appendChild(chipRow([
    { id: "open", label: "To follow up", count: groups.open.length },
    { id: "done", label: "Moved in", count: groups.done.length },
    { id: "closed", label: "Closed", count: groups.closed.length },
    { id: "all", label: "All", count: all.length },
  ], mem.filter, (id) => { mem.filter = id; render(); }));
  wrap.appendChild(tools);
  const list = h("<div></div>");
  wrap.appendChild(list);
  const order = { new: 0, contacted: 1, confirmed: 2 };

  function paint() {
    list.innerHTML = "";
    const rows = (groups[mem.filter] || groups.open).filter((b) => matches(mem.q, b.name, b.phone))
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    if (!rows.length) { list.appendChild(h('<div class="card"><div class="empty">' + (mem.q ? "No match for “" + esc(mem.q) + "”." : mem.filter === "open" ? "✅ Nobody waiting for a call back." : "Nobody here.") + "</div></div>")); return; }
    rows.forEach((b) => {
      const when = b.startDate ? "wants to come " + fmtDate(b.startDate) : "";
      const card = h('<div class="card bkcard"><div class="rtop">' + avatar({ name: b.name }, 40) +
        '<div class="grow"><div class="t">' + bookingLink(b) + " " + bookingPill(b) + "</div>" +
        '<div class="d">' + [esc(b.phone || ""), b.propId ? esc(displayName("properties", b.propId)) : "", when].filter(Boolean).join(" · ") + "</div></div></div>" +
        '<div class="actions"></div></div>');
      const acts = card.querySelector(".actions");
      const nx = bookingNext(b);
      if (nx) { const bt = h('<button class="btn small ' + nx[2] + '">' + nx[0] + "</button>"); bt.addEventListener("click", nx[1]); acts.appendChild(bt); }
      const tn = bookingTenant(b);
      if (tn) acts.appendChild(h('<a class="btn small ghost" href="#/tenants/' + esc(tn.id) + '">Open tenant profile ›</a>'));
      foldActions(acts, bookingMore(b));
      list.appendChild(card);
    });
  }
  paint();
  root.appendChild(wrap);
};

function bookingPage(root, id) {
  const b = byId("bookings", id);
  if (!b) { root.appendChild(h('<div class="card"><div class="empty">This enquiry is not here any more. <a href="#/bookings">Back to enquiries</a></div></div>')); return; }
  const wrap = h("<div></div>");
  wrap.appendChild(crumbs([["Enquiries", "#/bookings"], [b.name]]));
  const ph = String(b.phone || "").replace(/\D/g, "").slice(-10);
  const head = h('<div class="card profilehead"><div class="rtop">' + avatar({ name: b.name }, 64) +
    '<div class="grow"><h2 style="margin:0">' + esc(b.name) + "</h2>" +
    "<div>" + bookingPill(b) + (b.type === "waitlist" ? ' <span class="mutetext">on the waiting list</span>' : "") + "</div>" +
    (ph ? '<div class="d"><a href="tel:' + ph + '">📞 ' + esc(b.phone) + '</a> · <a href="https://wa.me/91' + ph + '" target="_blank" rel="noopener">WhatsApp</a></div>' : "") +
    '</div></div><div class="actions"></div></div>');
  const acts = head.querySelector(".actions");
  const nx = bookingNext(b);
  if (nx) { const bt = h('<button class="btn ' + nx[2] + '">' + nx[0] + "</button>"); bt.addEventListener("click", nx[1]); acts.appendChild(bt); }
  const tn = bookingTenant(b);
  if (tn) acts.appendChild(h('<a class="btn primary" href="#/tenants/' + esc(tn.id) + '">Open tenant profile ›</a>'));
  wrap.appendChild(head);
  foldActions(acts, bookingMore(b));

  const row = (k, v) => "<div><span>" + esc(k) + "</span><b>" + (v || "—") + "</b></div>";
  wrap.appendChild(h('<div class="card"><h3>What they asked for</h3><div class="kv">' +
    row("PG", b.propId ? propLink(b.propId) : "") +
    row("Wants to move in", b.startDate ? esc(fmtDate(b.startDate)) : "") +
    row("Rent agreed", b.rent ? esc(fmtINR(b.rent)) + " a month" : "") +
    row("Asked on", b.createdAt ? esc(fmtDate(String(b.createdAt).slice(0, 10))) : "") +
    (tn ? row("Now a tenant", tenantLink(tn.id)) : "") +
    "</div>" + (b.notes ? '<p class="notes">' + esc(b.notes) + "</p>" : "") + "</div>"));

  // same person asked before? (matched on phone)
  const others = ph ? db.bookings.filter((x) => x.id !== b.id && String(x.phone || "").replace(/\D/g, "").slice(-10) === ph) : [];
  if (others.length) wrap.appendChild(h('<div class="card"><h3>Asked before</h3>' + others.map((x) =>
    '<div class="d">' + bookingLink(x) + " " + bookingPill(x) + (x.createdAt ? " · " + esc(fmtDate(String(x.createdAt).slice(0, 10))) : "") + "</div>").join("") + "</div>"));
  root.appendChild(wrap);
}

function bookingForm(b, done) {
  const fields = [
    { key: "type", label: "Type", type: "select", options: [
      { value: "enquiry", label: "Asked about a bed" }, { value: "booking", label: "Booking (confirmed)" }, { value: "waitlist", label: "Waiting list" }] },
    { key: "name", label: "Name", required: true },
    { key: "phone", label: "Phone", required: true },
    { key: "propId", label: "PG", type: "select", options: db.properties.map((p) => ({ value: p.id, label: p.name })) },
    { key: "startDate", label: "Wants to move in on", type: "date" },
    { key: "rent", label: "Rent agreed (₹ a month)", type: "number" },
    { key: "notes", label: "Notes", type: "textarea" },
  ];
  openForm(b ? "Edit enquiry — " + b.name : "New enquiry", fields, b || { type: "enquiry", status: "new" }, (v) => {
    v.rent = v.rent ? Number(v.rent) : 0;
    if (b) save("bookings", Object.assign({}, b, v), "update", "Booking updated: " + v.name);
    else { const rec = Object.assign({ id: uid("bkg"), status: "new" }, v); save("bookings", rec, "create", (v.type === "waitlist" ? "Waitlist: " : "Enquiry: ") + v.name); }
    closeModal(); done();
  });
}

function moveInFromBooking(b) {
  addTenantForm({ booking: b });
}

/* ---------- tenants ---------- */
function tenantForm(t, done) {
  const fields = [
    { key: "name", label: "Full name", required: true },
    { key: "phone", label: "Mobile number", type: "tel", required: true },
    { key: "email", label: "Email (optional)", type: "email" },
    { key: "dob", label: "Date of birth", type: "date" },
    { key: "gender", label: "Gender", type: "select", options: [{ value: "", label: "—" }, { value: "m", label: "Male" }, { value: "f", label: "Female" }, { value: "o", label: "Other" }] },
    { key: "workOrCollege", label: "Work place or college" },
    { key: "homeAddress", label: "Home address", type: "textarea" },
    { key: "emergencyName", label: "Emergency contact name" },
    { key: "emergencyPhone", label: "Emergency contact mobile", type: "tel" },
    { key: "aadhaarLast4", label: "Aadhaar — last 4 digits only", placeholder: "e.g. 1234" },
    { key: "notes", label: "Notes", type: "textarea" },
  ];
  openForm("Edit details — " + t.name, fields, t, (v) => {
    const phone = String(v.phone).replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    if (phone.length !== 10) { toast("Mobile number must be 10 digits."); return; }
    const ep = String(v.emergencyPhone || "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    if (ep && ep.length !== 10) { toast("Emergency mobile must be 10 digits."); return; }
    const last4 = String(v.aadhaarLast4 || "").replace(/\D/g, "");
    if (last4 && last4.length !== 4) { toast("Type only the LAST 4 digits of Aadhaar, never the full number."); return; }
    if (!v.dob) v.dob = null;
    save("tenants", Object.assign({}, t, v, { phone, emergencyPhone: ep, aadhaarLast4: last4 }), "update", "Tenant details updated: " + v.name);
    closeModal(); done();
  }, "Save details");
}

/* Verification: managers collect documents ("Documents collected");
   only the owner marks Verified / Not OK or undoes a decision. The database
   enforces the same rule (00011 guard_tenant_verification) and stamps who
   decided and when. */
const VERIF_WORDS = { pending: "Not checked yet", submitted: "Documents collected", verified: "Verified ✓", rejected: "Not OK ✗" };
function verifyForm(t, done) {
  const owner = currentProfile() && currentProfile().role === "owner";
  const opts = (cur) => {
    const ids = owner ? ["pending", "submitted", "verified", "rejected"]
      : (cur === "verified" || cur === "rejected") ? [cur] : ["pending", "submitted"];
    return ids.map((id) => ({ value: id, label: VERIF_WORDS[id] }));
  };
  const stamp = (at) => at ? " · decided " + fmtDateTime(at) : "";
  const fields = [
    { key: "aadhaarStatus", label: "Aadhaar", type: "select", options: opts(t.aadhaarStatus),
      small: (!owner && (t.aadhaarStatus === "verified" || t.aadhaarStatus === "rejected") ? "only the owner can change this" : "") + stamp(t.aadhaarCheckedAt) },
    { key: "aadhaarRef", label: "Aadhaar note", small: "last 4 digits only, e.g. XXXX-XXXX-1234", value: t.aadhaarRef || "" },
    { key: "policeStatus", label: "Police verification", type: "select", options: opts(t.policeStatus),
      small: (!owner && (t.policeStatus === "verified" || t.policeStatus === "rejected") ? "only the owner can change this" : "") + stamp(t.policeCheckedAt) },
    { key: "policeRef", label: "Police form number", value: t.policeRef || "" },
  ];
  openForm("Verification — " + t.name, fields, { aadhaarStatus: t.aadhaarStatus, policeStatus: t.policeStatus }, (v) => {
    if (/\d{8,}/.test(String(v.aadhaarRef).replace(/[\s-]/g, ""))) {
      toast("Don't type the full Aadhaar number — only the last 4 digits."); return;
    }
    const next = Object.assign({}, t, v);
    save("tenants", next, "update", "Verification: " + t.name + " · Aadhaar " + VERIF_WORDS[v.aadhaarStatus] + ", police " + VERIF_WORDS[v.policeStatus]);
    closeModal(); done();
  }, "Save");
}

function agreementForm(t, ag, done) {
  if (ag) { // view existing signed agreement
    const body = h('<div class="receipt"></div>');
    body.innerHTML =
      '<div class="rrow"><span>Tenant</span><span>' + tenantLink(t.id) + "</span></div>" +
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
    save("agreements", rec, "create", "Agreement e-signed: " + t.name + " · " + fmtINR(rec.rent) + "/month");
    closeModal(); done();
  }, "E-sign");
}

function checkOut(t, done) {
  openForm("Check out — " + t.name, [
    { key: "leftOn", label: "Check-out date", type: "date", value: t.leavingOn && t.leavingOn <= todayISO() ? t.leavingOn : todayISO(), required: true },
    { key: "dues", label: "Pending dues cleared?", type: "select", options: [{ value: "yes", label: "Yes, no dues" }, { value: "adjust", label: "Adjust from deposit" }] },
  ], {}, (v) => {
    const steps = [
      { label: "Tenant checked out", run: () => save("tenants", Object.assign({}, t, { status: "checked_out", checkedOutOn: v.leftOn }), "update", "Tenant checked out: " + t.name + " (" + fmtDate(v.leftOn) + ")") },
    ];
    const bed = t.bedId ? byId("beds", t.bedId) : null;
    if (bed) steps.push({ label: "Bed " + bed.label + " vacant", run: () => save("beds", Object.assign({}, bed, { status: "vacant" }), "update", "Bed " + bed.label + " vacant after check-out of " + t.name) });
    runFlow("Check out " + t.name, steps, () => { closeModal(); done(); });
  }, "Check out");
}

/* ---------- rent ---------- */
function monthShortName(mk) { return new Date(mk + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" }); }

Views.rent = (root) => {
  ensureMonthRecords(thisMonth());
  const mem = pageMem("rent", { filter: "unpaid", month: thisMonth() });
  if (!mem.month) mem.month = thisMonth();
  const owner = currentProfile().role === "owner";
  const wrap = h("<div></div>");

  // month: one big "‹ December 2026 ›" line
  const mbar = h('<div class="monthbar"><button class="btn mprev" aria-label="Previous month">‹</button>' +
    '<span class="mname"></span><button class="btn mnext" aria-label="Next month">›</button></div>');
  const shift = (d) => { const [y, m] = mem.month.split("-").map(Number); mem.month = monthKey(new Date(y, m - 1 + d, 15)); paint(); };
  mbar.querySelector(".mprev").addEventListener("click", () => shift(-1));
  mbar.querySelector(".mnext").addEventListener("click", () => shift(1));
  wrap.appendChild(mbar);
  const stripHolder = h("<div></div>");
  wrap.appendChild(stripHolder);
  const tools = h('<div class="card tools"></div>');
  const chipsHolder = h("<div></div>");
  tools.appendChild(toolRow(searchBox({
    mem, placeholder: "Search name, phone, room or PG",
    suggest: (q) => db.rent.filter((r) => r.month === mem.month).map((r) => byId("tenants", r.tenantId)).filter((t) => t && matches(q, t.name, t.phone, placeLine(t)))
      .map((t) => ({ label: t.name, sub: placeLine(t), href: "#/tenants/" + t.id })),
    onType: () => paint(),
  })));
  tools.appendChild(chipsHolder);
  wrap.appendChild(tools);
  const list = h('<div class="rentlist"></div>');
  wrap.appendChild(list);

  function placeLine(t) { const pl = tenantPlace(t); return pl.bed ? bedName(pl.bed) : ""; }

  function paint() { withScope(() => {
    if (mem.month === thisMonth()) ensureMonthRecords(thisMonth());
    mbar.querySelector(".mname").textContent = fmtMonth(mem.month);
    const rows = db.rent.filter((r) => r.month === mem.month);
    const unpaid = rows.filter((r) => rentBalance(r) > 0);
    const paid = rows.filter((r) => rentBalance(r) <= 0);
    const asks = rows.filter((r) => r.waiverStatus === "pending");
    const collected = rows.reduce((a, r) => a + (Number(r.paidAmount) || 0), 0);
    const pending = unpaid.reduce((a, r) => a + rentBalance(r), 0);
    const late = unpaid.filter((r) => isOverdue(r));
    const older = db.rent.filter((r) => r.month < mem.month && rentBalance(r) > 0);
    const olderAmt = older.reduce((a, r) => a + rentBalance(r), 0);

    stripHolder.innerHTML = "";
    stripHolder.appendChild(statStrip([
      { v: fmtINR(collected), k: "collected", cls: "good", onClick: () => { mem.filter = "paid"; paint(); } },
      { v: fmtINR(pending), k: unpaid.length + " not paid" + (late.length ? " · " + late.length + " late" : " yet"), cls: pending ? "bad" : "good", onClick: () => { mem.filter = "unpaid"; paint(); } },
    ]));
    // money still owed from before this month never drops out of sight
    if (olderAmt) {
      const ob = h('<button type="button" class="oldowed">⚠ ' + fmtINR(olderAmt) + " still owed from earlier months · " +
        new Set(older.map((r) => r.tenantId)).size + " tenant" + (new Set(older.map((r) => r.tenantId)).size > 1 ? "s" : "") + " <b>Show ›</b></button>");
      ob.addEventListener("click", () => { mem.filter = "earlier"; paint(); });
      stripHolder.appendChild(ob);
    }

    chipsHolder.innerHTML = "";
    const chips = [
      { id: "unpaid", label: "Not paid", count: unpaid.length },
      { id: "paid", label: "Paid", count: paid.length },
      { id: "all", label: "All", count: rows.length },
    ];
    if (older.length) chips.push({ id: "earlier", label: "Earlier months", count: older.length });
    if (asks.length) chips.push({ id: "asks", label: owner ? "Discount to approve" : "Discount asked", count: asks.length });
    chipsHolder.appendChild(chipRow(chips, mem.filter, (id) => { mem.filter = id; paint(); }));

    const earlier = older.slice().sort((a, b) => a.month.localeCompare(b.month));
    const pool = { unpaid, paid, all: rows, asks, earlier }[mem.filter] || unpaid;
    const shown = pool.filter((r) => { const t = byId("tenants", r.tenantId); return t && matches(mem.q, t.name, t.phone, placeLine(t)); })
      .sort((a, b) => (rentBalance(b) > 0) - (rentBalance(a) > 0) || (isOverdue(b) - isOverdue(a)) || displayName("tenants", a.tenantId).localeCompare(displayName("tenants", b.tenantId)));

    list.innerHTML = "";
    if (!rows.length && mem.filter !== "earlier") {
      const e = h('<div class="card"><div class="empty">No rent for ' + esc(fmtMonth(mem.month)) + ". Rent appears here once tenants are added.<br>" +
        '<a class="btn" href="#/tenants" style="margin-top:8px">Go to tenants</a></div></div>');
      list.appendChild(e);
      return;
    }
    if (!shown.length) {
      list.appendChild(h('<div class="card"><div class="empty">' + (mem.q ? "No match for “" + esc(mem.q) + "”." :
        mem.filter === "unpaid" ? "✅ Everyone has paid for " + esc(fmtMonth(mem.month)) + "." : "Nobody here yet.") + "</div></div>"));
      return;
    }
    shown.forEach((r) => list.appendChild(rentCard(r)));
  }); }

  function rentCard(r) {
    const t = byId("tenants", r.tenantId);
    const bal = rentBalance(r);
    const due = rentDue(r);
    const paidAmt = Number(r.paidAmount) || 0;
    const days = r.dueDate ? daysBetween(r.dueDate, todayISO()) : 0;
    let status, cls;
    if (bal <= 0) { status = "Paid " + fmtINR(paidAmt) + (r.paidOn ? " · " + fmtDate(r.paidOn) : ""); cls = "good"; }
    else if (paidAmt > 0) { status = fmtINR(bal) + " still to pay (paid " + fmtINR(paidAmt) + " of " + fmtINR(due) + ")"; cls = isOverdue(r) ? "bad" : "warn"; }
    else if (isOverdue(r)) { status = "Not paid · " + days + " day" + (days === 1 ? "" : "s") + " late"; cls = "bad"; }
    else { status = "Not paid yet · due " + fmtDate(r.dueDate); cls = "warn"; }
    const card = h('<div class="card rentcard st-' + cls + '"><div class="rtop">' + avatar(t, 40) +
      '<div class="grow"><div class="t">' + tenantLink(t.id) + '</div><div class="d">' + esc(placeLine(t)) + "</div></div>" +
      '<div class="amt">' + fmtINR(bal > 0 ? bal : paidAmt) + "</div></div>" +
      '<div class="rstat ' + cls + 'text">' + (r.month !== mem.month ? "<b>" + esc(fmtMonth(r.month)) + ":</b> " : "") + esc(status) + "</div>" +
      (() => { // also owes for earlier months? say so on this card
        if (r.month !== mem.month) return "";
        const old = earlierOwed(r.tenantId, r.month);
        if (!old.length) return "";
        const amt = old.reduce((a, x) => a + rentBalance(x), 0);
        return '<div class="rnote badtext">Also owes ' + fmtINR(amt) + " from " + old.map((x) => esc(monthShortName(x.month))).join(", ") + "</div>";
      })() +
      (r.waiverStatus === "pending" ? '<div class="rnote">Discount asked: <b>' + fmtINR(r.waiverAmount) + "</b>" + (r.waiverNote ? " — " + esc(r.waiverNote) : "") + "</div>" : "") +
      (r.waiverStatus === "approved" ? '<div class="rnote goodtext">Discount given: ' + fmtINR(r.waiverAmount) + "</div>" : "") +
      '<div class="ractions"></div><div class="rmore" hidden></div></div>');
    const acts = card.querySelector(".ractions");
    const more = card.querySelector(".rmore");
    const btn = (label, fn, cls2, where) => { const b = h('<button class="btn ' + (cls2 || "") + '">' + label + "</button>"); b.addEventListener("click", fn); (where || acts).appendChild(b); return b; };
    if (r.waiverStatus === "pending" && owner) {
      btn("✓ Give discount", () => approveWaiver(r, true), "okbtn");
      btn("✗ Say no", () => approveWaiver(r, false));
    }
    if (bal > 0) btn("Record payment", () => payForm(r, () => render()), "paybtn");
    const rcp = db.receipts.filter((x) => x.rentId === r.id).slice(-1)[0];
    if (rcp) btn("Receipt", () => showReceipt(rcp));
    // rarely used: behind "More ▾"
    if (bal > 0 && db.settings.ownerVpa) btn("Open UPI to collect " + fmtINR(bal), () => {
      window.location.href = upiLink(r);
      setTimeout(() => toast("Opened your UPI app for " + fmtINR(bal)), 300);
    }, "", more);
    if (bal > 0 && r.waiverStatus === "none") btn(owner ? "Give a discount" : "Ask owner for a discount", () => waiverForm(r, () => render()), "", more);
    if (t && t.phone && bal > 0) {
      const msg = "Hi " + t.name.split(" ")[0] + ", gentle reminder: rent of " + fmtINR(bal) + " for " + fmtMonth(r.month) + " is pending. Thank you!";
      const a = h('<a class="btn" target="_blank" rel="noopener">Send WhatsApp reminder</a>');
      a.href = "https://wa.me/91" + String(t.phone).replace(/\D/g, "").slice(-10) + "?text=" + encodeURIComponent(msg);
      more.appendChild(a);
    }
    btn("History", () => showHistory("rent", r.id), "", more);
    const tog = btn("More ▾", () => { more.hidden = !more.hidden; tog.textContent = more.hidden ? "More ▾" : "Less ▴"; }, "ghost");
    return card;
  }

  paint();
  root.appendChild(wrap);
};

function payForm(r, done) {
  const tenant = byId("tenants", r.tenantId);
  openForm("Record payment — " + (tenant ? tenant.name : "") + " · " + fmtMonth(r.month), [
    { key: "amount", label: "Amount received (₹)", type: "number", required: true, value: Math.max(0, rentBalance(r)) },
    { key: "paidOn", label: "Paid on", type: "date", value: todayISO(), required: true },
    { key: "method", label: "Paid by", type: "select", options: [{ value: "UPI", label: "UPI / GPay / PhonePe" }, { value: "Cash", label: "Cash" }, { value: "Bank transfer", label: "Bank transfer" }] },
    { key: "note", label: "Note (optional)" },
  ], {}, (v) => {
    const amt = Number(v.amount);
    // Payment + receipt are ONE server transaction (D1 record_payment) — the
    // receipt number is issued by the server sequence, not a client max+1 scan.
    recordPayment(r.id, amt, v.method, v.paidOn, "Rent " + fmtMonth(r.month) + (v.note ? " · " + v.note : ""))
      .then((receiptId) => {
        closeModal();
        const rcp = receiptId ? byId("receipts", receiptId) : null;
        toast("Payment recorded" + (rcp ? " · receipt " + rcp.no : ""));
        if (done) done();
      })
      .catch((err) => {
        if (err && err.name === "ConflictError") { closeModal(); conflictPrompt(); }
        else saveError(err);
      });
  }, "Save payment");
}

function waiverForm(r, done) {
  openForm("Ask owner for a discount", [
    { key: "waiverAmount", label: "Discount amount (₹)", type: "number", required: true },
    { key: "waiverNote", label: "Why?", type: "textarea", required: true },
  ], {}, (v) => {
    const next = Object.assign({}, r, { waiverStatus: "pending", waiverAmount: Number(v.waiverAmount), waiverNote: v.waiverNote });
    commitRecord("rent", next, "note", "Discount asked: " + fmtINR(next.waiverAmount) + " — waiting for owner", next)
      .then(() => { closeModal(); done(); })
      .catch((err) => { if (err && err.name === "ConflictError") { closeModal(); conflictPrompt(); } else saveError(err); });
  }, "Send for approval");
}

function approveWaiver(r, approve) {
  const tenant = byId("tenants", r.tenantId);
  // Owner-only decision through the security-definer function (D1) — a manager
  // tapping this is refused by the server, not just hidden by the UI.
  approveWaiverRpc(r.id, approve, "")
    .then(() => { toast((approve ? "Discount given: " : "Discount refused: ") + (tenant ? tenant.name : "")); render(); })
    .catch((err) => saveError(err));
}

/* ---------- electricity (D4 meter pipeline review surface) ---------- */
Views.electricity = (root) => {
  const wrap = h("<div></div>");
  const owner = currentProfile().role === "owner";
  const missing = roomsMissingMeter(thisMonth());
  const head = h('<div class="card"><button class="btn primary big" id="meterGo">📷 Add meter photo</button>' +
    '<p class="sub" style="margin:8px 0 0">' + (missing.length ? missing.length + (missing.length > 1 ? " rooms still need" : " room still needs") + " a photo for " + esc(fmtMonth(thisMonth())) + "." : "✅ All rooms done for " + esc(fmtMonth(thisMonth())) + ".") + "</p>" +
    (owner ? '<button class="btn small ghost" id="addR" style="margin-top:6px">Type a reading without photo</button>' : "") + "</div>");
  head.querySelector("#meterGo").addEventListener("click", () => meterPhotoFlow());
  wrap.appendChild(head);

  const list = db.readings.slice().sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : (a.status === "flagged" ? -1 : 1)));
  if (!list.length) wrap.appendChild(h('<div class="card"><div class="empty">No readings yet. Tap “📷 Add meter photo” and pick a room.</div></div>'));

  const _from = wrap.children.length;
  list.forEach((rd) => {
    const room = byId("rooms", rd.roomId);
    const bill = electricityBill(rd);
    const statusPill = pill({ flagged: "To check", verified: "Approved", charged: "Billed", rejected: "Rejected", submitted: "Sent" }[rd.status] || rd.status, rd.status === "flagged" ? "warn" : rd.status === "charged" || rd.status === "verified" ? "good" : "");
    // the evidence row: photo on one side, the bot's read on the other
    const evidenceBit = rd.photoUrl
      ? '<div class="meter-evidence"><img class="meter-photo" alt="Meter photo ' + esc(displayName("rooms", rd.roomId)) + " " + esc(fmtMonth(rd.month)) + '" data-photo="' + esc(rd.photoUrl) + '" loading="lazy">' +
        '<div class="meter-read"><div class="d">' + (rd.extractedValue != null ? "Camera read: <b>" + rd.extractedValue + "</b>" : "Number typed: <b>" + rd.curr + "</b>") +
        (rd.confidence != null && rd.confidence < 0.9 ? " · camera not sure, please check" : "") + "</div>" +
        (rd.gateResults && rd.gateResults.failed
          ? '<div class="d">To check: ' + esc(meterReasons(rd)) +
            (rd.gateResults.trailingAverage != null ? " · usual about " + Math.round(rd.gateResults.trailingAverage) + " units" : "") +
            (rd.gateResults.takenBy ? " · photo by " + esc(rd.gateResults.takenBy) : "") + "</div>"
          : "") +
        "</div></div>"
      : "";
    const flaggedBit = rd.status === "flagged"
      ? '<div class="d">⚠️ ' + (owner ? "Look at the photo, then approve." : "Waiting for the owner to check.") + "</div>"
      : "";
    const actions = [];
    if (rd.status === "flagged" && owner) {
      actions.push('<button class="btn small primary" data-act="approve">Approve</button>');
      actions.push('<button class="btn small" data-act="correct">Correct</button>');
      actions.push('<button class="btn small" data-act="reject">Reject</button>');
    }
    if (rd.status === "verified" && owner) {
      actions.push('<button class="btn small primary" data-act="charge">Add to tenants\u2019 bills</button>');
    }
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + (room ? roomLink(room.id) : "?") + " · " + fmtMonth(rd.month) + " " + statusPill + "</div>" +
      '<div class="d">Meter ' + rd.prev + " → " + rd.curr + " · " + bill.units + " units @ " + fmtINR(rd.rate) + "/unit = <b>" + fmtINR(bill.amount) + "</b></div>" +
      '<div class="d">' + bill.occupants + " occupied bed" + (bill.occupants === 1 ? "" : "s") + " → <b>" + fmtINR(bill.perHead) + "</b> per tenant</div>" +
      evidenceBit + flaggedBit +
      '</div><div class="actions">' + actions.join("") + historyBtn("readings", rd.id) + "</div></div></div>");

    // evidence photos load through short-lived signed URLs (private bucket)
    const img = card.querySelector(".meter-photo");
    if (img) {
      api.photoUrl(img.getAttribute("data-photo"))
        .then((url) => { img.src = url; })
        .catch(() => { img.replaceWith(h('<div class="d">photo unavailable</div>')); });
    }

    const act = (name, fn) => {
      const btn = card.querySelector('[data-act="' + name + '"]');
      if (btn) btn.addEventListener("click", fn);
    };
    // one tap each; all three go through the audited review_reading RPC —
    // the approver's id is written server-side, never by this page.
    act("approve", () => {
      reviewReadingRpc(rd.id, "approve", null)
        .then(() => toast("Reading approved: " + displayName("rooms", rd.roomId) + " · " + fmtMonth(rd.month)))
        .catch(saveError);
    });
    act("reject", () => {
      reviewReadingRpc(rd.id, "reject", null)
        .then(() => toast("Reading rejected — photo kept as evidence"))
        .catch(saveError);
    });
    act("correct", () => {
      openForm("Correct reading", [
        { key: "curr", label: "Correct reading", type: "number", required: true },
      ], { curr: rd.extractedValue != null ? rd.extractedValue : rd.curr }, (v) => {
        reviewReadingRpc(rd.id, "correct", Number(v.curr))
          .then(() => toast("Reading corrected and approved"))
          .catch(saveError);
        closeModal();
      });
    });
    act("charge", () => {
      postChargesRpc(rd.id)
        .then((posted) => toast("Charge posted for " + posted + " tenant" + (posted === 1 ? "" : "s")))
        .catch(saveError);
    });
    wrap.appendChild(card);
  });
  cardSearch(wrap, [...wrap.children].slice(_from), "electricity", "Search room or PG");
  if (owner) wrap.querySelector("#addR").addEventListener("click", () => {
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
      save("readings", rec, "create", "Meter reading: " + displayName("rooms", rec.roomId) + " · " + fmtMonth(rec.month) + " · " + bill.units + " units · " + fmtINR(bill.amount), rec);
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
  const menuCard = h('<div class="card"><h2>Food menu</h2><p class="sub">Tap a day to change its menu.</p><div id="menuBody"></div></div>');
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
      ], m, (v) => { save("mealsMenu", Object.assign({}, m, v), "update", "Menu updated: " + m.day); closeModal(); render(); });
    });
    mb.appendChild(line);
  });
  if (!db.mealsMenu.length) {
    mb.appendChild(h('<div class="empty">No menu set. Start with today\u2019s menu — tenants see it in the app.<br>' +
      '<button class="btn small" id="emptyAddMenu" style="margin-top:8px">+ Set today\u2019s menu</button></div>'));
    mb.querySelector("#emptyAddMenu").addEventListener("click", () => {
      openForm("Menu — " + todayName, [
        { key: "breakfast", label: "Breakfast" }, { key: "lunch", label: "Lunch" }, { key: "dinner", label: "Dinner" },
      ], { day: todayName }, (v) => {
        save("mealsMenu", Object.assign({ id: uid("menu"), day: todayName }, v), "create", "Menu added: " + todayName);
        closeModal(); render();
      });
    });
  }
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
      '<div class="d">' + (list.length ? list.map((x) => tenantLink(x.tenantId)).join(", ") : "no bookings") + "</div></div></div>");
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
      save("mealBookings", rec, "create", "Meal booked: " + displayName("tenants", v.tenantId) + " · " + v.meal + " · " + fmtDate(v.date));
      closeModal(); render();
    });
  });
  wrap.appendChild(bookCard);

  // guest passes
  const passCard = h('<div class="card"><h2>Guest meals (paid)</h2>' +
    '<p class="sub">Meals sold to visitors. Counted as income. Price: ' + fmtINR(db.settings.mealPrice) + "/plate.</p>" +
    '<div id="passBody"></div><button class="btn primary" id="addPass">+ Sell a pass</button></div>');
  const pb = passCard.querySelector("#passBody");
  db.mealPasses.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).forEach((p) => {
    const line = h('<div class="item"><div class="grow"><div class="t">' + esc(p.guestName) + "</div>" +
      '<div class="d">' + esc(p.meal) + " · " + fmtDate(p.date) + " · " + fmtINR(p.price) + (p.paid ? " " + pill("paid", "good") : " " + pill("unpaid", "warn")) + "</div></div>" +
      '<div class="actions">' + (p.paid ? "" : '<button class="btn small pk">Mark paid</button>') + historyBtn("mealPasses", p.id) + "</div></div>");
    const pk = line.querySelector(".pk");
    if (pk) pk.addEventListener("click", () => { save("mealPasses", Object.assign({}, p, { paid: true }), "payment", "Guest pass paid: " + p.guestName + " · " + fmtINR(p.price)); render(); });
    pb.appendChild(line);
  });
  if (!db.mealPasses.length) {
    pb.appendChild(h('<div class="empty">No guest passes sold yet.<br>' +
      '<button class="btn primary" id="emptyAddPass" style="margin-top:8px">+ Sell a pass</button></div>'));
    pb.querySelector("#emptyAddPass").addEventListener("click", () => passCard.querySelector("#addPass").click());
  }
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
      save("mealPasses", rec, "create", "Guest pass sold: " + v.guestName + " · " + v.meal + " · " + fmtINR(v.price) + (v.paid ? " (paid)" : " (unpaid)"), rec);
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
    '<p class="sub">Things to repair or fix. Stays here until marked done.</p>' +
    '<button class="btn primary" id="addC">+ Log complaint</button></div>'));

  const list = db.complaints.slice().sort((a, b) => (a.status === b.status ? (a.openedOn < b.openedOn ? 1 : -1) : a.status === "resolved" ? 1 : -1));
  if (!list.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No complaints. 🎉 If something breaks, log it here so it lands in the daily digest.<br>' +
      '<button class="btn primary" id="emptyAddC" style="margin-top:8px">+ Log complaint</button></div></div>'));
    wrap.querySelector("#emptyAddC").addEventListener("click", () => wrap.querySelector("#addC").click());
  }
  const _from = wrap.children.length;
  list.forEach((c) => {
    const card = h('<div class="card"><div class="item"><div class="grow">' +
      '<div class="t">' + esc(c.title) + " " + pill(c.status === "in_progress" ? "in progress" : c.status, c.status === "resolved" ? "good" : c.status === "open" ? "bad" : "warn") + " " + pill(c.priority + " priority", c.priority === "high" ? "bad" : "mute") + "</div>" +
      '<div class="d">' + (c.tenantId ? "by " + tenantLink(c.tenantId) + " · " : "") + (c.propId && db.properties.length > 1 ? propLink(c.propId) + " · " : "") + "opened " + fmtDate(c.openedOn) +
      (c.resolvedOn ? " · resolved " + fmtDate(c.resolvedOn) : "") + "</div>" +
      (c.details ? '<div class="d">' + esc(c.details) + "</div>" : "") +
      (c.notes && c.notes.length ? '<div class="d">' + c.notes.map((n) => "💬 " + esc(n.text)).join("<br>") + "</div>" : "") +
      '</div><div class="actions"></div></div></div>');
    const actions = card.querySelector(".actions");
    const mk = (label, fn, cls) => { const b = h('<button class="btn small ' + (cls || "") + '">' + label + "</button>"); b.addEventListener("click", fn); actions.appendChild(b); };
    if (c.status === "open") mk("Start work", () => {
      save("complaints", Object.assign({}, c, { status: "in_progress" }), "update", "Complaint in progress: " + c.title); render();
    });
    if (c.status !== "resolved") mk("Resolve", () => {
      save("complaints", Object.assign({}, c, { status: "resolved", resolvedOn: todayISO() }), "update", "Complaint resolved: " + c.title); render();
    }, "okbtn");
    mk("Add note", () => {
      openForm("Note — " + c.title, [{ key: "text", label: "Note", type: "textarea", required: true }], {}, (v) => {
        const next = Object.assign({}, c, { notes: c.notes.concat([{ ts: nowISO(), text: v.text }]) });
        save("complaints", next, "note", "Note added on complaint: " + c.title, next);
        closeModal(); render();
      });
    });
    mk("History", () => showHistory("complaints", c.id));
    wrap.appendChild(card);
  });
  cardSearch(wrap, [...wrap.children].slice(_from), "complaints", "Search repairs, tenant or PG");

  wrap.querySelector("#addC").addEventListener("click", () => {
    openForm("Log complaint", [
      { key: "title", label: "What is the problem?", required: true },
      { key: "tenantId", label: "Reported by", type: "select", small: "optional", options: [{ value: "", label: "— none —" }].concat(activeTenants().map((t) => ({ value: t.id, label: t.name }))) },
      { key: "priority", label: "Priority", type: "select", options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
      { key: "details", label: "Details", type: "textarea" },
    ], {}, (v) => {
      const rec = { id: uid("cmp"), title: v.title, tenantId: v.tenantId || null, propId: db.properties[0] ? db.properties[0].id : null, details: v.details, priority: v.priority, status: "open", openedOn: todayISO(), resolvedOn: null, notes: [] };
      save("complaints", rec, "create", "Complaint opened: " + v.title);
      closeModal(); render();
    });
  });
  root.appendChild(wrap);
};

/* ---------- staff ---------- */
Views.staff = (root) => {
  const wrap = h("<div></div>");
  wrap.appendChild(h('<div class="card"><h2>Staff</h2>' +
    '<p class="sub">Daily attendance, monthly salary paid.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="addS">+ Add staff</button>' +
    '<button class="btn" id="markAtt">Mark today\'s attendance</button>' +
    '<button class="btn" id="paySalary">Pay salary</button></div></div>'));

  if (!db.staff.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No staff added yet. Add the people whose attendance and salary you track.<br>' +
      '<button class="btn primary" id="emptyAddS" style="margin-top:8px">+ Add staff</button></div></div>'));
    wrap.querySelector("#emptyAddS").addEventListener("click", () => wrap.querySelector("#addS").click());
  }
  const _from = wrap.children.length;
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
  cardSearch(wrap, [...wrap.children].slice(_from), "staff", "Search staff name or job", true); // staff are not tied to one PG

  wrap.querySelector("#addS").addEventListener("click", () => {
    openForm("Add staff", [
      { key: "name", label: "Name", required: true },
      { key: "role", label: "Role", required: true, placeholder: "Cook / Housekeeping / Warden" },
      { key: "salary", label: "Monthly salary ₹", type: "number", required: true },
      { key: "joinedOn", label: "Joined on", type: "date", value: todayISO(), required: true },
    ], {}, (v) => {
      const rec = Object.assign({ id: uid("stf"), active: true }, v, { salary: Number(v.salary) });
      save("staff", rec, "create", "Staff added: " + v.name + " (" + v.role + ")");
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
      const steps = [];
      fields.forEach((f) => {
        const v = vals[f.key];
        if (v === "skip") return;
        const existing = db.attendance.find((x) => x.staffId === f.key && x.date === todayISO());
        const rec = { id: existing ? existing.id : uid("att"), staffId: f.key, date: todayISO(), status: v };
        const label = displayName("staff", f.key) + " · " + v;
        steps.push({
          label,
          run: () => existing
            ? save("attendance", rec, "update", "Attendance updated: " + label)
            : save("attendance", rec, "create", "Attendance: " + label),
        });
      });
      runFlow("Attendance · " + fmtDate(todayISO()), steps, () => { closeModal(); render(); });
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
      save("payrolls", rec, "payment", "Salary paid: " + displayName("staff", v.staffId) + " · " + fmtMonth(rec.month) + " · " + fmtINR(rec.amount));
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
  if (!rows.length) {
    eb.appendChild(h('<div class="empty" style="margin-top:8px">No expenses recorded this month.<br>' +
      '<button class="btn small" id="emptyAddE" style="margin-top:8px">+ Add expense</button></div>'));
    eb.querySelector("#emptyAddE").addEventListener("click", () => expCard.querySelector("#addE").click());
  }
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
      save("expenses", rec, "create", "Expense: " + v.category + " · " + fmtINR(rec.amount) + " · " + fmtDate(v.date));
      closeModal(); render();
    });
  });
  wrap.appendChild(expCard);
  root.appendChild(wrap);
};
/* ---------- tenant view (V2) ----------
   The read-only name-picker portal is replaced by real tenant accounts:
   OTP sign-in lands the tenant on their own dashboard (dashboards.js),
   and RLS guarantees they read only their own rows. */

/* ---------- history (all) ---------- */
Views.history = (root) => {
  const wrap = h("<div></div>");
  const entities = Array.from(new Set(db.audit.map((a) => a.entity))).sort();
  wrap.appendChild(h('<div class="card"><h2>History</h2>' +
    '<p class="sub">Every change, who made it and when. Nobody can edit or delete this.</p>' +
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
        '<div class="when">#' + a.seq + " · " + esc(a.entity) + " · " + esc(a.action) + " · " + esc(actorLabel(a.actor)) + " · " + fmtDateTime(a.ts) + "</div></div>"));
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
    '<p class="sub">Your name and UPI ID, shown on receipts and payment links.</p>' +
    '<button class="btn primary" id="editSet">Edit PG details</button>' +
    "<hr class=\"sep\">" +
    '<p class="sub"><b>Backup.</b> Your data is saved online automatically. You can also download a copy for safekeeping.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="btn" id="expBtn">⬇ Export snapshot (JSON)</button>' +
    "</div></div>"));

  // OD-2 Deliverable D: import from a Foundation-MVP (V1) backup. Client-side
  // validation produces the per-record report; the one-RPC server import
  // (migration 00009) applies everything in a single transaction.
  wrap.appendChild(h('<div class="card"><h2>Bring in old data (advanced)</h2>' +
    '<p class="sub">Only if your helper gave you a backup file from the old app. Everything is checked first; if anything is wrong, nothing is changed.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<input type="file" id="v1ImportFile" accept=".json,application/json" style="max-width:280px">' +
    '<button class="btn primary" id="v1ImportGo" disabled>Import records</button>' +
    '</div><div id="v1ImportReport" style="margin-top:8px"></div></div>'));
  wireV1ImportSection(wrap);

  /* OD-5: camera alert rules for the entrance-camera pilot. The card is
     inside the owner-only settings view (routes.js gates settings to the
     owner); the write lands in alert_rules where the audit trigger
     records it with this account's identity. */
  const prop = db.properties[0];
  const camCard = h('<div class="card"><h2>Camera alerts</h2>' +
    '<p class="sub">Get one WhatsApp message if the entrance camera sees someone during quiet hours (at night). Trial feature.</p>' +
    '<div id="camAlertBody" class="sub">Loading…</div></div>');
  wrap.appendChild(camCard);
  const camBody = camCard.querySelector("#camAlertBody");
  api.fetchAlertRule(prop ? prop.id : null).then((rule) => {
    camBody.innerHTML = "";
    const line = h('<div class="checkline"><input type="checkbox" id="camStranger">' +
      '<label for="camStranger" style="margin:0">Alert on person detected after quiet hours</label></div>');
    camBody.appendChild(line);
    const times = h('<div class="field"><label>Quiet hours <small>from — to (alerts fire only inside this window)</small></label>' +
      '<div style="display:flex;gap:8px;align-items:center">' +
      '<input type="time" id="camQuietStart" style="max-width:130px">' +
      '<span>—</span>' +
      '<input type="time" id="camQuietEnd" style="max-width:130px">' +
      '<button class="btn primary" id="camSave">Save</button>' +
      '</div></div>');
    camBody.appendChild(times);
    const startIn = camBody.querySelector("#camQuietStart");
    const endIn = camBody.querySelector("#camQuietEnd");
    const toggle = camBody.querySelector("#camStranger");
    toggle.checked = !!(rule && rule.strangerAfterHoursEnabled);
    startIn.value = rule && rule.quietStart ? String(rule.quietStart).slice(0, 5) : "22:00";
    endIn.value = rule && rule.quietEnd ? String(rule.quietEnd).slice(0, 5) : "06:00";
    camBody.querySelector("#camSave").addEventListener("click", () => {
      if (!prop) { toast("Add a property first."); return; }
      camBody.querySelector("#camSave").disabled = true;
      api.saveAlertRule(prop.id, {
        strangerAfterHoursEnabled: toggle.checked,
        quietStart: startIn.value,
        quietEnd: endIn.value,
      }).then(() => { toast("Camera alerts saved."); })
        .catch((err) => saveError(err))
        .finally(() => { camBody.querySelector("#camSave").disabled = false; });
    });
  }).catch((err) => {
    camBody.textContent = "Could not load camera alert settings — " + (err && err.message ? err.message : "try again.");
  });


  wrap.appendChild(h('<div class="card"><p class="mutetext">' + db.audit.length +
    " audit entries · every change is recorded on the server with the actor\u2019s account id.</p></div>"));

  wrap.querySelector("#editSet").addEventListener("click", () => {
    openForm("PG details", [
      { key: "pgName", label: "PG name", required: true },
      { key: "ownerName", label: "Owner name", required: true },
      { key: "ownerVpa", label: "UPI VPA", small: "e.g. yourname@upi — rent is paid straight here", required: true },
      { key: "elecRate", label: "Electricity rate ₹/unit", type: "number" },
      { key: "mealPrice", label: "Guest meal price ₹", type: "number" },
    ], db.settings, (v) => {
      v.elecRate = Number(v.elecRate); v.mealPrice = Number(v.mealPrice);
      saveSettings(v).then(() => { closeModal(); toast("Settings saved."); }).catch(saveError);
    });
  });
  wrap.querySelector("#expBtn").addEventListener("click", () => { exportJSON(); toast("Snapshot downloaded."); });
  root.appendChild(wrap);
};

/* ---------- boot ---------- */
(async function boot() {
  const savedTheme = localStorage.getItem("pgm-theme");
  if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);
  document.getElementById("themeBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("pgm-theme", next);
  });
  window.addEventListener("hashchange", render);

  /* Reconnect (OD-2 Deliverable B): flush the offline write queue and leave
     offline mode when the network returns. The live-sync's connection
     listener covers the poll's own recovery; this covers the browser's. */
  window.addEventListener("online", () => onBackOnline());

  if (!pgmConfigured()) {
    renderLogin(view); // login screen carries the configuration notice
  } else {
    try {
      const session = await api.getSession();
      if (session) await bootAuthenticated(); // restores profile + data + render + live sync
      else renderLogin(view);
    } catch (err) {
      console.warn("Session restore failed:", err);
      // offline reload with a stored session can land here — snapshot first
      if (!(api.classifyError(err) === "offline" && tryOfflineRestore())) renderLogin(view);
    }
  }

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      /* A new deployment activates silently (skipWaiting) — the controller
         change must surface as a prompt, never swap the app under the user. */
      pgmOffline.watchForServiceWorker(navigator.serviceWorker, {
        onUpdate: () => toast("Update available — refresh to get the latest version.", { label: "Refresh", onClick: () => location.reload() }),
      });
    }).catch((err) => console.warn("SW registration skipped:", err.message));
  }
})();

