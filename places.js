/* PG Manager — simple drill-down for places and people.
   PGs → Rooms → Beds → Tenant profile, each its own page (hash route) so the
   phone's Back button returns to the same level with the same search and
   filters. Every list has a search box that shows matches in a dropdown while
   typing and filters the list at the same time. Rent lives on the bed only.

   Loaded after app.js (shared global scope): uses h, esc, pill, toast, openForm,
   closeModal, save, runFlow, render, showHistory and the store lookups. */
"use strict";

/* Bed → tenant lookup, built once per synchronous paint (a microtask clears it),
   so 70 PGs with a thousand beds stay instant while typing in a search box. */
let _occ = null;
function bedTenant(bedId) {
  if (!_occ) {
    _occ = {};
    activeTenants().forEach((t) => { if (t.bedId) _occ[t.bedId] = t; });
    Promise.resolve().then(() => { _occ = null; });
  }
  return _occ[bedId] || null;
}

/* ---------- PG switcher: "All PGs" or one PG ----------
   The owner (or a manager with several PGs) picks one PG at the top; every
   screen then shows only that PG's rooms, beds, tenants, rent, readings,
   bookings and complaints. Implemented once, here: while a screen draws,
   the global db is swapped for a filtered view of it. Rows added during the
   draw are forwarded to the real arrays. The database's RLS stays the real
   boundary — this only narrows what an allowed user is looking at. */
let pgScope = "";
try { pgScope = localStorage.getItem("pgm-scope") || ""; } catch (_) { /* private mode */ }

function scopeValid() {
  return !!pgScope && !!db && db.properties.some((p) => p.id === pgScope);
}
function scopedDb(real) {
  const sub = Object.assign({}, real);
  const fwd = (col, rows) => {
    rows.push = function (...items) { real[col].push(...items); return Array.prototype.push.apply(this, items); };
    sub[col] = rows;
  };
  const roomIds = new Set(real.rooms.filter((r) => r.propId === pgScope).map((r) => r.id));
  const bedIds = new Set(real.beds.filter((b) => roomIds.has(b.roomId)).map((b) => b.id));
  const tenantIds = new Set(real.tenants.filter((t) => bedIds.has(t.bedId)).map((t) => t.id));
  fwd("properties", real.properties.filter((p) => p.id === pgScope));
  fwd("rooms", real.rooms.filter((r) => roomIds.has(r.id)));
  fwd("beds", real.beds.filter((b) => bedIds.has(b.id)));
  fwd("tenants", real.tenants.filter((t) => tenantIds.has(t.id)));
  ["rent", "receipts", "charges", "agreements", "mealBookings"].forEach((c) => {
    if (Array.isArray(real[c])) fwd(c, real[c].filter((r) => !r.tenantId || tenantIds.has(r.tenantId)));
  });
  if (Array.isArray(real.readings)) fwd("readings", real.readings.filter((r) => roomIds.has(r.roomId)));
  ["bookings", "complaints"].forEach((c) => {
    if (Array.isArray(real[c])) fwd(c, real[c].filter((r) => (r.propId ? r.propId === pgScope : (!r.tenantId || tenantIds.has(r.tenantId)))));
  });
  return sub;
}
let _scopeReal = null; // the unfiltered db while a screen draws inside one PG
function withScope(fn) {
  if (!scopeValid()) return fn();
  const real = db;
  db = scopedDb(real);
  _scopeReal = real;
  _occ = null;
  try { return fn(); } finally { db = real; _scopeReal = null; _occ = null; }
}
function setScope(id) {
  pgScope = id || "";
  try { localStorage.setItem("pgm-scope", pgScope); } catch (_) { /* ignore */ }
  render();
}
/* The switcher in the header: only when there is more than one PG to choose. */
function renderScopePicker() {
  const old = document.getElementById("pgScope");
  if (old) old.remove();
  const prof = currentProfile();
  if (!prof || prof.role === "tenant" || !db || db.properties.length < 2) return;
  if (document.querySelector("#view .pgpick")) return; // the page has its own, next to its search
  if (pgScope && !scopeValid()) pgScope = "";
  const sel = h('<select id="pgScope" class="scopepick" aria-label="Show which PG"></select>');
  sel.appendChild(h('<option value="">📍 All PGs</option>'));
  db.properties.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((p) =>
    sel.appendChild(h('<option value="' + esc(p.id) + '">📍 ' + esc(p.name) + "</option>")));
  sel.value = pgScope;
  sel.addEventListener("change", () => setScope(sel.value));
  const header = document.querySelector(".app-header");
  // same row as the page title: saves a whole row on every screen
  const row = header.querySelector(".row1");
  // after the search bar when it is there (laptop: brand · search · PG · you)
  const anchor = document.getElementById("gsWrap") || document.getElementById("pgTitle");
  row.insertBefore(sel, anchor.nextSibling);
}

/* ---------- per-page memory: search text, filter, sort, open rows ---------- */
const uiMem = {};
function pageMem(key, defaults) {
  if (!uiMem[key]) uiMem[key] = Object.assign({ q: "", filter: "all", sort: "name", open: {} }, defaults || {});
  return uiMem[key];
}

function norm(s) { return String(s == null ? "" : s).toLowerCase().replace(/\s+/g, ""); }
function matches(q, ...fields) {
  const n = norm(q);
  if (!n) return true;
  return fields.some((f) => norm(f).indexOf(n) >= 0);
}
function isOwner() { const p = currentProfile(); return !!p && p.role === "owner"; }

/* ---------- small building blocks ---------- */
function crumbs(parts) {
  const nav = h('<nav class="crumbs" aria-label="You are here"></nav>');
  parts.forEach(([label, href], i) => {
    if (i) nav.appendChild(h('<span class="sep">›</span>'));
    nav.appendChild(href && i < parts.length - 1
      ? h('<a href="' + esc(href) + '">' + esc(label) + "</a>")
      : h('<span class="here">' + esc(label) + "</span>"));
  });
  return nav;
}

function initials(name) {
  return String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "?";
}
function avatar(t, size) {
  const s = size || 40;
  const base = '<span class="avatar" style="width:' + s + "px;height:" + s + "px;font-size:" + Math.round(s * 0.38) + 'px"' +
    (t && t.photoPath ? ' data-photo="' + esc(t.photoPath) + '"' : "") + ">" + esc(initials(t && t.name)) + "</span>";
  if (t && t.photoPath) setTimeout(loadAvatars, 0);
  return base;
}
/* Tenant photos live in a private bucket: swap initials for the photo via a
   short-lived signed link, once the element is on the page. */
function loadAvatars() {
  document.querySelectorAll(".avatar[data-photo]").forEach((el) => {
    const path = el.getAttribute("data-photo");
    el.removeAttribute("data-photo");
    if (!api.docUrl) return;
    api.docUrl(path).then((url) => {
      el.textContent = "";
      el.style.backgroundImage = "url('" + url.replace(/'/g, "%27") + "')";
      el.classList.add("hasphoto");
    }).catch(() => { /* keep initials */ });
  });
}

/* Shrink a photo before upload: phones make 4–12 MB images, 1600 px is
   plenty for a document and keeps uploads fast on mobile data. */
function shrinkImage(file, maxSide, quality) {
  return new Promise((resolve) => {
    if (!/^image\//.test(file.type) || file.type === "image/gif") { resolve(file); return; }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, (maxSide || 1600) / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => resolve(b || file), "image/jpeg", quality || 0.82);
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}
/* Open the phone camera or file picker; resolves with the chosen File. */
function pickFile(accept, capture) {
  return new Promise((resolve) => {
    const inp = document.createElement("input");
    inp.type = "file"; inp.accept = accept;
    if (capture) inp.setAttribute("capture", capture);
    inp.style.display = "none";
    inp.addEventListener("change", () => { resolve(inp.files && inp.files[0] || null); inp.remove(); });
    document.body.appendChild(inp);
    inp.click();
  });
}
const DOC_KINDS = { photo: "Photo", aadhaar: "Aadhaar copy", police: "Police form", agreement: "Signed agreement", other: "Other" };
async function uploadDoc(t, kind, file, note) {
  if (!file) return null;
  if (file.size > 10 * 1024 * 1024 && !/^image\//.test(file.type)) { toast("File is too big (over 10 MB)."); return null; }
  if (!/^image\/|^application\/pdf$/.test(file.type)) { toast("Only photos or PDF files can be added."); return null; }
  const blob = kind === "photo" ? await shrinkImage(file, 600, 0.85) : await shrinkImage(file, 1600, 0.82);
  const mime = blob.type || file.type;
  toast("Uploading…");
  try {
    const row = await api.uploadTenantDoc(t.id, blob, { kind, mimeType: mime, fileName: file.name || kind, note: note || "" });
    if (!db.tenantDocuments) db.tenantDocuments = [];
    db.tenantDocuments.push(row);
    toast(DOC_KINDS[kind] + " saved.");
    return row;
  } catch (err) { handleSaveError(err); return null; }
}

/* "More ▾": rarely used actions folded under one quiet button, so each
   card shows at most one or two buttons. items: [label, fn] (falsy = skip). */
function foldActions(acts, items) {
  items = items.filter(Boolean);
  if (!items.length) return;
  if (items.length === 1) { // one extra action needs no fold
    const b = h('<button class="btn small ghost">' + items[0][0] + "</button>"); b.addEventListener("click", items[0][1]); acts.appendChild(b); return;
  }
  const panel = h('<div class="foldpanel" hidden></div>');
  items.forEach(([label, fn]) => { const b = h('<button class="btn small">' + label + "</button>"); b.addEventListener("click", fn); panel.appendChild(b); });
  const tog = h('<button class="btn small ghost">More ▾</button>');
  tog.addEventListener("click", () => { panel.hidden = !panel.hidden; tog.textContent = panel.hidden ? "More ▾" : "Less ▴"; });
  acts.appendChild(tog);
  acts.parentNode.insertBefore(panel, acts.nextSibling);
}

/* Chips: [{ id, label, count }] → one row of big tap-able filters. */
function chipRow(chips, current, onPick) {
  const row = h('<div class="chips" role="tablist"></div>');
  chips.forEach((c) => {
    const b = h('<button type="button" role="tab" class="chip' + (c.id === current ? " on" : "") + '">' +
      esc(c.label) + (c.count != null ? ' <span class="n">' + c.count + "</span>" : "") + "</button>");
    b.setAttribute("aria-selected", c.id === current ? "true" : "false");
    b.addEventListener("click", () => onPick(c.id));
    row.appendChild(b);
  });
  return row;
}

/* Search box with a live dropdown of matches.
   opts: { mem, placeholder, suggest(q) → [{ label, sub, href }], onType(q) } */
function searchBox(opts) {
  const box = h('<div class="searchbox"><span class="ico" aria-hidden="true">🔍</span>' +
    '<input type="search" autocomplete="off" enterkeyhint="search">' +
    '<button type="button" class="clr" aria-label="Clear search">✕</button>' +
    '<div class="sdrop" role="listbox" hidden></div></div>');
  const input = box.querySelector("input");
  const drop = box.querySelector(".sdrop");
  const clr = box.querySelector(".clr");
  input.placeholder = opts.placeholder || "Search";
  input.setAttribute("aria-label", opts.placeholder || "Search");
  input.value = opts.mem.q || "";
  clr.hidden = !input.value;

  function paintDrop() {
    const q = input.value.trim();
    drop.innerHTML = "";
    if (!q || !opts.suggest || document.activeElement !== input) { drop.hidden = true; return; }
    const hits = (opts.suggest(q) || []).slice(0, 8);
    if (!hits.length) {
      drop.appendChild(h('<div class="none">No match for “' + esc(q) + '”</div>'));
    }
    hits.forEach((m) => {
      const a = h('<a class="opt" role="option" href="' + esc(m.href) + '"><span class="l">' + esc(m.label) + "</span>" +
        (m.sub ? '<span class="s">' + esc(m.sub) + "</span>" : "") + "</a>");
      // keep the tap from blurring the input before navigation happens
      a.addEventListener("mousedown", (e) => e.preventDefault());
      a.addEventListener("click", () => { drop.hidden = true; });
      drop.appendChild(a);
    });
    drop.hidden = false;
  }
  input.addEventListener("input", () => {
    opts.mem.q = input.value;
    clr.hidden = !input.value;
    if (opts.onType) opts.onType(input.value);
    paintDrop();
  });
  input.addEventListener("focus", () => { opts.mem.focus = true; paintDrop(); });
  input.addEventListener("blur", () => { opts.mem.focus = false; setTimeout(() => { drop.hidden = true; }, 120); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { drop.hidden = true; input.blur(); }
    if (e.key === "Enter") { drop.hidden = true; input.blur(); }
  });
  clr.addEventListener("click", () => {
    input.value = ""; opts.mem.q = ""; clr.hidden = true;
    if (opts.onType) opts.onType("");
    drop.hidden = true; input.focus();
  });
  // a background refresh re-renders the page: put the cursor back where it was
  if (opts.mem.focus) setTimeout(() => { input.focus(); const n = input.value.length; input.setSelectionRange(n, n); }, 0);
  return box;
}

/* PG picker for a list page: "All PGs" or one PG, the same choice as the
   header switcher (it moves here, next to the search, on list pages). */
function pgPick() {
  const all = (_scopeReal || db).properties;
  if (all.length < 2) return null;
  const sel = h('<select class="pgpick" aria-label="Show which PG"></select>');
  sel.appendChild(h('<option value="">📍 All PGs</option>'));
  all.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((p) =>
    sel.appendChild(h('<option value="' + esc(p.id) + '">📍 ' + esc(p.name) + "</option>")));
  sel.value = scopeValid() ? pgScope : "";
  sel.addEventListener("change", () => setScope(sel.value));
  return sel;
}
/* Search box + PG picker on one line (the picker drops under it on a phone). */
function toolRow(search) {
  const row = h('<div class="toolrow"></div>');
  if (search) row.appendChild(search);
  const pick = pgPick();
  if (pick) row.appendChild(pick);
  return row;
}
/* Search for a page of cards (repairs, meter readings, staff): hides the
   cards whose words do not match. Adds the tools line above the first card. */
function cardSearch(wrap, cards, key, placeholder, noPg) {
  const mem = pageMem(key);
  const tools = h('<div class="card tools"></div>');
  const none = h('<div class="card" hidden><div class="empty"></div></div>');
  const apply = () => {
    let shown = 0;
    cards.forEach((c) => { const ok = matches(mem.q, c.textContent); c.hidden = !ok; if (ok) shown += 1; });
    none.hidden = !(cards.length && !shown);
    none.querySelector(".empty").textContent = "No match for “" + mem.q + "”.";
  };
  const sb = searchBox({ mem, placeholder, onType: apply });
  tools.appendChild(noPg ? sb : toolRow(sb));
  if (cards.length) { wrap.insertBefore(tools, cards[0]); wrap.insertBefore(none, cards[0]); }
  else wrap.appendChild(tools);
  apply();
}

/* ---------- numbers for a PG / room ---------- */
function bedState(bed) {
  const ten = bedTenant(bed.id);
  if (ten) return "occupied";
  return bed.status === "maintenance" ? "repair" : "empty";
}
function bedStateLabel(s) {
  return s === "occupied" ? pill("Occupied", "good") : s === "repair" ? pill("Under repair", "warn") : pill("Empty", "accent");
}
function placeStats(beds) {
  const st = { beds: beds.length, occupied: 0, empty: 0, repair: 0, rentDue: 0, unpaid: 0, unpaidPeople: 0 };
  const mk = thisMonth();
  beds.forEach((b) => {
    const s = bedState(b);
    st[s] += 1;
    if (s === "occupied") {
      const t = bedTenant(b.id);
      const r = db.rent.find((x) => x.tenantId === t.id && x.month === mk);
      const due = r ? Number(r.due) || 0 : bedRent(b);
      const paid = r ? Number(r.paidAmount) || 0 : 0;
      st.rentDue += due;
      if (paid < due) { st.unpaid += due - paid; st.unpaidPeople += 1; }
    }
  });
  return st;
}
function bedsOfProp(propId) {
  const roomIds = roomsOfProp(propId).map((r) => r.id);
  return db.beds.filter((b) => roomIds.indexOf(b.roomId) >= 0);
}
function rentRange(beds) {
  const vals = beds.map(bedRent).filter((n) => n > 0);
  if (!vals.length) return "rent not set";
  const lo = Math.min(...vals), hi = Math.max(...vals);
  return lo === hi ? fmtINR(lo) + " a bed" : fmtINR(lo) + "–" + fmtINR(hi) + " a bed";
}
function bedName(bed) {
  if (!bed) return "—";
  const room = byId("rooms", bed.roomId);
  const prop = room ? byId("properties", room.propId) : null;
  return (prop ? prop.name + " › " : "") + (room ? room.name + " › " : "") + "Bed " + bed.label;
}
function tenantPlace(t) {
  const bed = t && t.bedId ? byId("beds", t.bedId) : null;
  const room = bed ? byId("rooms", bed.roomId) : null;
  const prop = room ? byId("properties", room.propId) : null;
  return { bed, room, prop };
}

/* Search across everything the user can see: PGs, rooms, tenants. */
function suggestEverywhere(q, propId) {
  const out = [];
  db.properties.forEach((p) => {
    if (propId && p.id !== propId) return;
    if (!propId && matches(q, p.name, p.address)) out.push({ label: p.name, sub: "PG · " + (p.address || roomsOfProp(p.id).length + " rooms"), href: "#/properties/" + p.id });
  });
  db.rooms.forEach((r) => {
    if (propId && r.propId !== propId) return;
    if (matches(q, r.name)) out.push({ label: r.name, sub: "Room · " + displayName("properties", r.propId), href: "#/properties/" + r.propId + "/" + r.id });
  });
  activeTenants().forEach((t) => {
    const pl = tenantPlace(t);
    if (propId && (!pl.prop || pl.prop.id !== propId)) return;
    if (matches(q, t.name, t.phone)) out.push({ label: t.name, sub: "Tenant · " + (pl.bed ? bedName(pl.bed) : "no bed"), href: "#/tenants/" + t.id });
  });
  return out;
}

/* =========================================================
   1. PG list
   ========================================================= */
Views.properties = (root, args) => {
  if (args && args[0]) {
    const prop = byId("properties", args[0]);
    if (!prop) { root.appendChild(h('<div class="card"><div class="empty">This PG was not found. <a href="#/properties">Back to all PGs</a></div></div>')); return; }
    if (args[1]) return roomPage(root, prop, args[1]);
    return propPage(root, prop);
  }
  // one PG chosen in the switcher (or a manager with one PG): open it directly
  if (scopeValid()) return propPage(root, byId("properties", pgScope));
  if (!isOwner() && db.properties.length === 1) return propPage(root, db.properties[0]);
  const mem = pageMem("props", { sort: "name" });
  const wrap = h("<div></div>");
  const head = h('<div class="pagebar"><span class="sub">Tap a PG to see its rooms and beds.</span></div>');
  if (isOwner()) {
    const add = h('<button class="btn primary">+ Add PG</button>');
    add.addEventListener("click", () => propForm(null, () => render()));
    head.appendChild(add);
  }
  wrap.appendChild(head);

  if (!db.properties.length) {
    wrap.appendChild(h('<div class="card"><div class="empty">No PGs yet.' + (isOwner() ? " Tap “+ Add PG” to add your first one." : " Ask the owner to give you access to a PG.") + "</div></div>"));
    root.appendChild(wrap);
    return;
  }

  // totals strip — every number opens the list behind it
  const all = placeStats(db.beds);
  wrap.appendChild(statStrip([
    { v: all.empty, k: "empty beds", cls: all.empty ? "warn" : "", href: "#/properties", onClick: () => { mem.sort = "empty"; render(); } },
    { v: all.occupied, k: "tenants", href: "#/tenants" },
    { v: fmtINR(all.unpaid), k: "rent not paid", cls: all.unpaid ? "bad" : "good", onClick: () => goFiltered("rent", "unpaid") },
  ], { compact: true }));

  const tools = h('<div class="card tools"></div>');
  const list = h('<div class="card list"></div>');
  tools.appendChild(searchBox({
    mem, placeholder: "Search PG, room or tenant",
    suggest: (q) => suggestEverywhere(q),
    onType: () => paint(),
  }));
  const sortSel = h('<label class="sortline">Sort <select aria-label="Sort PGs">' +
    '<option value="name">Name A–Z</option><option value="empty">Most empty beds</option>' +
    '<option value="beds">Most beds</option><option value="rooms">Most rooms</option>' +
    '<option value="unpaid">Most rent not paid</option></select></label>');
  const sel = sortSel.querySelector("select");
  sel.value = mem.sort;
  sel.addEventListener("change", () => { mem.sort = sel.value; paint(); });
  tools.appendChild(sortSel);
  // sort only matters with a few PGs; search is always there
  if (db.properties.length < 3) sortSel.hidden = true;
  wrap.appendChild(tools);
  wrap.appendChild(list);

  function paint() { withScope(() => {
    list.innerHTML = "";
    const rows = db.properties.map((p) => ({ p, rooms: roomsOfProp(p.id).length, st: placeStats(bedsOfProp(p.id)) }))
      .filter((x) => matches(mem.q, x.p.name, x.p.address) ||
        roomsOfProp(x.p.id).some((r) => matches(mem.q, r.name)) ||
        activeTenants().some((t) => { const pl = tenantPlace(t); return pl.prop && pl.prop.id === x.p.id && matches(mem.q, t.name, t.phone); }));
    const by = {
      name: (a, b) => a.p.name.localeCompare(b.p.name),
      empty: (a, b) => b.st.empty - a.st.empty || a.p.name.localeCompare(b.p.name),
      beds: (a, b) => b.st.beds - a.st.beds || a.p.name.localeCompare(b.p.name),
      rooms: (a, b) => b.rooms - a.rooms || a.p.name.localeCompare(b.p.name),
      unpaid: (a, b) => b.st.unpaid - a.st.unpaid || a.p.name.localeCompare(b.p.name),
    }[mem.sort] || (() => 0);
    rows.sort(by);
    list.appendChild(h('<div class="count">' + rows.length + (rows.length === 1 ? " PG" : " PGs") + (mem.q ? (rows.length === 1 ? " matches" : " match") + " “" + esc(mem.q) + "”" : "") + "</div>"));
    if (!rows.length) list.appendChild(h('<div class="empty">No PG matches “' + esc(mem.q) + '”.</div>'));
    rows.forEach(({ p, rooms, st }) => {
      const open = !!mem.open[p.id];
      const row = h('<div class="prow' + (open ? " open" : "") + '">' +
        '<a class="main" href="#/properties/' + esc(p.id) + '">' +
        '<span class="t">' + esc(p.name) + "</span>" +
        '<span class="d">' + (rooms ? rooms + (rooms === 1 ? " room" : " rooms") + " · " + st.beds + (st.beds === 1 ? " bed" : " beds") + " · " +
        (st.empty ? '<b class="warntext">' + st.empty + " empty</b>" : (st.beds ? "Full" : "no beds yet")) : "No rooms added yet") + "</span></a>" +
        '<button type="button" class="more" aria-expanded="' + open + '" aria-label="Show details of ' + esc(p.name) + '">▼</button>' +
        '<div class="details"' + (open ? "" : " hidden") + "></div></div>");
      const det = row.querySelector(".details");
      if (open) det.appendChild(propDetails(p, rooms, st));
      row.querySelector(".more").addEventListener("click", () => { mem.open[p.id] = !open; paint(); });
      list.appendChild(row);
    });
  }); }
  paint();
  root.appendChild(wrap);
};

function statStrip(items, opts) {
  const strip = h('<div class="statstrip' + (opts && opts.compact ? " compact" : "") + '"></div>');
  items.forEach((it) => {
    const el = h('<a class="sbox ' + (it.cls || "") + '" href="' + esc(it.href || "javascript:void 0") + '"><span class="v">' + esc(String(it.v)) + '</span><span class="k">' + esc(it.k) + "</span></a>");
    if (it.onClick) el.addEventListener("click", (e) => { e.preventDefault(); it.onClick(); });
    if (!it.href && !it.onClick) el.classList.add("static");
    strip.appendChild(el);
  });
  return strip;
}

function propDetails(p, rooms, st) {
  const el = h('<div><div class="kv">' +
    "<div><span>Address</span><b>" + esc(p.address || "—") + "</b></div>" +
    "<div><span>Rooms</span><b>" + rooms + "</b></div>" +
    "<div><span>Beds</span><b>" + st.beds + " (" + st.occupied + " occupied, " + st.empty + " empty" + (st.repair ? ", " + st.repair + " under repair" : "") + ")</b></div>" +
    "<div><span>Rent this month</span><b>" + fmtINR(st.rentDue - st.unpaid) + " paid of " + fmtINR(st.rentDue) + "</b></div>" +
    "<div><span>Not paid yet</span><b class=\"" + (st.unpaid ? "badtext" : "goodtext") + '">' + (st.unpaid ? fmtINR(st.unpaid) + " · " + st.unpaidPeople + (st.unpaidPeople === 1 ? " person" : " people") : "Everyone paid") + "</b></div>" +
    '</div><a class="btn primary small" href="#/properties/' + esc(p.id) + '">Open ' + esc(p.name) + " ›</a></div>");
  return el;
}

/* =========================================================
   2. One PG → its rooms
   ========================================================= */
function propPage(root, prop) {
  const mem = pageMem("prop:" + prop.id);
  const wrap = h("<div></div>");
  wrap.appendChild(crumbs([["My PGs", "#/properties"], [prop.name]]));
  const rooms = roomsOfProp(prop.id);
  const st = placeStats(bedsOfProp(prop.id));
  const head = h('<div class="card pagehead"><div class="titlerow"><h2>' + esc(prop.name) + '</h2></div>' +
    '<p class="sub">' + esc(prop.address || "") + "</p>" +
    '<div class="actions"></div></div>');
  const acts = head.querySelector(".actions");
  if (st.empty) {
    const addT = h('<button class="btn primary">+ Add tenant</button>');
    addT.addEventListener("click", () => addTenantForm({ propId: prop.id }));
    acts.appendChild(addT);
  } else if (isOwner()) {
    const addRoom = h('<button class="btn primary">+ Add room</button>');
    addRoom.addEventListener("click", () => roomForm(null, () => render(), prop.id));
    acts.appendChild(addRoom);
  }
  wrap.appendChild(head);
  foldActions(acts, [
    isOwner() && st.empty && ["+ Add room", () => roomForm(null, () => render(), prop.id)],
    isOwner() && ["Edit PG name / address", () => propForm(prop, () => render())],
    ["History", () => showHistory("properties", prop.id)],
  ]);

  wrap.appendChild(statStrip([
    { v: rooms.length, k: "Rooms" },
    { v: st.empty, k: "Empty beds", cls: st.empty ? "warn" : "", onClick: () => { mem.filter = "hasEmpty"; paint(); } },
    { v: st.occupied, k: "Tenants", onClick: () => { mem.filter = "all"; paint(); } },
    { v: fmtINR(st.unpaid), k: "Rent not paid", cls: st.unpaid ? "bad" : "good", href: "#/rent" },
  ], { compact: true }));

  const tools = h('<div class="card tools"></div>');
  const list = h('<div class="card list"></div>');
  tools.appendChild(searchBox({
    mem, placeholder: "Search room or tenant in " + prop.name,
    suggest: (q) => suggestEverywhere(q, prop.id),
    onType: () => paint(),
  }));
  const chipsHolder = h("<div></div>");
  tools.appendChild(chipsHolder);
  wrap.appendChild(tools);
  wrap.appendChild(list);

  function paint() { withScope(() => {
    const data = rooms.map((r) => ({ r, beds: bedsOfRoom(r.id) })).map((x) => Object.assign(x, { st: placeStats(x.beds) }));
    const counts = { all: data.length, hasEmpty: data.filter((x) => x.st.empty).length, full: data.filter((x) => !x.st.empty && x.st.beds).length };
    chipsHolder.innerHTML = "";
    chipsHolder.appendChild(chipRow([
      { id: "all", label: "All rooms", count: counts.all },
      { id: "hasEmpty", label: "Has empty bed", count: counts.hasEmpty },
      { id: "full", label: "Full", count: counts.full },
    ], mem.filter, (id) => { mem.filter = id; paint(); }));
    list.innerHTML = "";
    const rows = data.filter((x) =>
      (mem.filter === "all" || (mem.filter === "hasEmpty" ? x.st.empty > 0 : (!x.st.empty && x.st.beds))) &&
      (matches(mem.q, x.r.name) || x.beds.some((b) => { const t = bedTenant(b.id); return matches(mem.q, "bed" + b.label) || (t && matches(mem.q, t.name, t.phone)); })))
      .sort((a, b) => a.r.name.localeCompare(b.r.name, undefined, { numeric: true }));
    if (!rooms.length) {
      const e = h('<div class="empty">No rooms yet in ' + esc(prop.name) + "." + (isOwner() ? '<br><button class="btn primary" style="margin-top:8px">+ Add the first room</button>' : " Ask the owner to add rooms.") + "</div>");
      if (isOwner()) e.querySelector("button").addEventListener("click", () => roomForm(null, () => render(), prop.id));
      list.appendChild(e);
      return;
    }
    if (!rows.length) list.appendChild(h('<div class="empty">No room matches. Try clearing the search or picking “All rooms”.</div>'));
    rows.forEach(({ r, beds, st: rs }) => {
      const names = beds.map((b) => bedTenant(b.id)).filter(Boolean).map((t) => t.name.split(" ")[0]);
      list.appendChild(h('<a class="rowlink" href="#/properties/' + esc(prop.id) + "/" + esc(r.id) + '">' +
        '<span class="grow"><span class="t">' + esc(r.name) + "</span>" +
        '<span class="d">' + rs.beds + (rs.beds === 1 ? " bed" : " beds") + " · " +
        (rs.empty ? '<b class="warntext">' + rs.empty + " empty</b>" : (rs.beds ? "Full" : "no beds yet")) +
        (rs.repair ? " · " + rs.repair + " under repair" : "") + " · " + esc(rentRange(beds)) + "</span>" +
        (names.length ? '<span class="d">' + esc(names.join(", ")) + "</span>" : "") +
        '</span><span class="chev" aria-hidden="true">›</span></a>'));
    });
  }); }
  paint();
  root.appendChild(wrap);
}

/* =========================================================
   3. One room → its beds
   ========================================================= */
function roomPage(root, prop, roomId) {
  const room = byId("rooms", roomId);
  if (!room || room.propId !== prop.id) {
    root.appendChild(h('<div class="card"><div class="empty">This room was not found. <a href="#/properties/' + esc(prop.id) + '">Back to ' + esc(prop.name) + "</a></div></div>"));
    return;
  }
  const mem = pageMem("room:" + room.id);
  const wrap = h("<div></div>");
  wrap.appendChild(crumbs([["My PGs", "#/properties"], [prop.name, "#/properties/" + prop.id], [room.name]]));
  const beds = bedsOfRoom(room.id).slice().sort((a, b) => String(a.label).localeCompare(String(b.label), undefined, { numeric: true }));
  const st = placeStats(beds);
  const head = h('<div class="card pagehead"><div class="titlerow"><h2>' + esc(room.name) + '</h2></div>' +
    '<p class="sub">' + esc(prop.name) + " · " + beds.length + (beds.length === 1 ? " bed" : " beds") + " · " + esc(rentRange(beds)) + "</p>" +
    '<div class="actions"></div></div>');
  const acts = head.querySelector(".actions");
  if (isOwner()) {
    const addBed = h('<button class="btn">+ Add bed</button>');
    addBed.addEventListener("click", () => bedForm(null, () => render(), room.id));
    acts.appendChild(addBed);
  }
  const mp = h('<button class="btn">📷 Meter photo</button>');
  mp.addEventListener("click", () => meterPhotoFlow({ roomId: room.id }));
  acts.insertBefore(mp, acts.firstChild);
  wrap.appendChild(head);
  foldActions(acts, [
    isOwner() && ["Edit room name", () => roomForm(room, () => render(), prop.id)],
    ["History", () => showHistory("rooms", room.id)],
  ]);

  const tools = h('<div class="card tools"></div>');
  const list = h('<div class="bedgrid"></div>');
  {
    tools.appendChild(searchBox({
      mem, placeholder: "Search bed or tenant",
      suggest: (q) => beds.filter((b) => { const t = bedTenant(b.id); return matches(q, "bed" + b.label, b.label) || (t && matches(q, t.name, t.phone)); })
        .map((b) => { const t = bedTenant(b.id); return t ? { label: t.name, sub: "Bed " + b.label, href: "#/tenants/" + t.id } : { label: "Bed " + b.label, sub: bedState(b) === "repair" ? "Under repair" : "Empty", href: "#/properties/" + prop.id + "/" + room.id }; }),
      onType: () => paint(),
    }));
  }
  const chipsHolder = h("<div></div>");
  tools.appendChild(chipsHolder);
  wrap.appendChild(tools);
  wrap.appendChild(list);

  function paint() { withScope(() => {
    chipsHolder.innerHTML = "";
    chipsHolder.appendChild(chipRow([
      { id: "all", label: "All", count: st.beds },
      { id: "empty", label: "Empty", count: st.empty },
      { id: "occupied", label: "Occupied", count: st.occupied },
    ].concat(st.repair ? [{ id: "repair", label: "Under repair", count: st.repair }] : []), mem.filter, (id) => { mem.filter = id; paint(); }));
    list.innerHTML = "";
    if (!beds.length) {
      const e = h('<div class="card"><div class="empty">No beds in ' + esc(room.name) + " yet." + (isOwner() ? '<br><button class="btn primary" style="margin-top:8px">+ Add the first bed</button>' : " Ask the owner to add beds.") + "</div></div>");
      if (isOwner()) e.querySelector("button").addEventListener("click", () => bedForm(null, () => render(), room.id));
      list.appendChild(e);
      return;
    }
    const shown = beds.filter((b) => (mem.filter === "all" || bedState(b) === mem.filter) &&
      (matches(mem.q, "bed" + b.label, b.label) || (bedTenant(b.id) && matches(mem.q, bedTenant(b.id).name, bedTenant(b.id).phone))));
    if (!shown.length) list.appendChild(h('<div class="card"><div class="empty">No bed matches this filter.</div></div>'));
    shown.forEach((bed) => list.appendChild(bedCard(bed, prop, room)));
  }); }
  paint();
  root.appendChild(wrap);
}

function bedCard(bed, prop, room) {
  const s = bedState(bed);
  const t = bedTenant(bed.id);
  const card = h('<div class="card bedcard st-' + s + '">' +
    '<div class="top"><span class="bl">Bed ' + esc(bed.label) + "</span>" + bedStateLabel(s) + "</div>" +
    '<div class="rent">' + fmtINR(bedRent(bed)) + " <small>a month</small></div>" +
    '<div class="who"></div><div class="actions"></div></div>');
  const who = card.querySelector(".who");
  const acts = card.querySelector(".actions");
  if (t) {
    const pl = db.rent.find((x) => x.tenantId === t.id && x.month === thisMonth());
    const paid = pl && (pl.status === "paid" || Number(pl.paidAmount) >= Number(pl.due));
    who.appendChild(h('<a class="person" href="#/tenants/' + esc(t.id) + '">' + avatar(t, 36) +
      '<span><span class="t">' + esc(t.name) + '</span><span class="d">' + (paid ? "Rent paid" : "Rent not paid") + " · since " + fmtDate(t.joinedOn) + "</span>" +
      (t.leavingOn ? '<span class="d warntext">' + esc(leavingWords(t)) + "</span>" : "") + "</span></a>"));
  } else if (s === "empty") {
    const b = h('<button class="btn primary small">+ Add tenant here</button>');
    b.addEventListener("click", () => addTenantForm({ propId: prop.id, bedId: bed.id }));
    acts.appendChild(b);
  }
  const repairToggle = () => {
    const next = s === "repair" ? "vacant" : "maintenance";
    save("beds", Object.assign({}, bed, { status: next }), "update", "Bed " + bed.label + (next === "maintenance" ? " marked under repair" : " ready again"));
    render();
  };
  // a bed under repair shows its one useful action directly
  if (!t && s === "repair") { const b = h('<button class="btn small">Ready again</button>'); b.addEventListener("click", repairToggle); acts.appendChild(b); }
  foldActions(acts, [
    isOwner() && ["Change rent / bed name", () => bedForm(bed, () => render(), room.id)],
    !t && s !== "repair" && ["Mark under repair", repairToggle],
    ["History", () => showHistory("beds", bed.id)],
  ]);
  return card;
}

/* ---------- forms: PG, room, bed (rent lives on the bed only) ---------- */
function propForm(p, done) {
  openForm(p ? "Edit PG" : "Add PG",
    [{ key: "name", label: "PG name", required: true, placeholder: "e.g. Sunrise PG" }, { key: "address", label: "Address", type: "textarea" }],
    p || {}, (v) => {
      if (p) save("properties", Object.assign({}, p, v), "update", "PG updated: " + v.name);
      else { const rec = Object.assign({ id: uid("prop") }, v); save("properties", rec, "create", "PG added: " + v.name); }
      closeModal(); done();
    }, p ? "Save PG" : "Add PG");
}
function roomForm(room, done, propId) {
  const fixedProp = propId || (room && room.propId);
  const fields = fixedProp ? [] : [
    { key: "propId", label: "PG", type: "select", required: true, options: db.properties.map((p) => ({ value: p.id, label: p.name })) },
  ];
  fields.push({ key: "name", label: "Room name or number", required: true, placeholder: "e.g. Room 101" });
  openForm(room ? "Edit room" : "Add room" + (fixedProp ? " to " + displayName("properties", fixedProp) : ""), fields, room || {}, (v) => {
    if (fixedProp) v.propId = fixedProp;
    if (room) save("rooms", Object.assign({}, room, v), "update", "Room updated: " + v.name);
    else { const rec = Object.assign({ id: uid("room"), rent: 0 }, v); save("rooms", rec, "create", "Room added: " + v.name); }
    closeModal(); done();
  }, room ? "Save room" : "Add room");
}
function bedForm(bed, done, roomId) {
  const fixedRoom = roomId || (bed && bed.roomId);
  const siblings = fixedRoom ? bedsOfRoom(fixedRoom) : [];
  const suggestRent = bed ? bedRent(bed) : (siblings.length ? bedRent(siblings[siblings.length - 1]) : "");
  const nextLabel = bed ? bed.label : String.fromCharCode(65 + siblings.length); // A, B, C…
  const fields = fixedRoom ? [] : [
    { key: "roomId", label: "Room", type: "select", required: true, options: db.rooms.map((r) => ({ value: r.id, label: displayName("properties", r.propId) + " › " + r.name })) },
  ];
  fields.push({ key: "label", label: "Bed name", required: true, placeholder: "e.g. A", value: nextLabel });
  fields.push({ key: "rent", label: "Rent a month (₹)", type: "number", required: true, value: suggestRent, small: "each bed can have its own rent" });
  openForm(bed ? "Edit bed" : "Add bed" + (fixedRoom ? " to " + displayName("rooms", fixedRoom) : ""), fields, bed ? Object.assign({}, bed, { rent: bedRent(bed) }) : {}, (v) => {
    if (fixedRoom) v.roomId = fixedRoom;
    v.rent = Number(v.rent);
    if (!(v.rent > 0)) { toast("Enter the rent for this bed."); return; }
    v.status = bed ? bed.status : "vacant";
    if (bed) save("beds", Object.assign({}, bed, v), "update", "Bed updated: " + v.label + " · " + fmtINR(v.rent));
    else { const rec = Object.assign({ id: uid("bed") }, v); save("beds", rec, "create", "Bed added: " + v.label + " · " + fmtINR(v.rent)); }
    closeModal(); done();
  }, bed ? "Save bed" : "Add bed");
}

/* =========================================================
   Add tenant: PG first, then only that PG's empty beds
   ========================================================= */
function emptyBedsOf(propId) {
  return bedsOfProp(propId).filter((b) => bedState(b) === "empty")
    .sort((a, b) => {
      const ra = displayName("rooms", a.roomId), rb = displayName("rooms", b.roomId);
      return ra.localeCompare(rb, undefined, { numeric: true }) || String(a.label).localeCompare(String(b.label), undefined, { numeric: true });
    });
}
function bedOptions(propId) {
  return emptyBedsOf(propId).map((b) => ({ value: b.id, label: displayName("rooms", b.roomId) + " · Bed " + b.label + " · " + fmtINR(bedRent(b)) }));
}
function propsWithEmptyBeds() {
  return db.properties.filter((p) => emptyBedsOf(p.id).length);
}

/* opts: { propId, bedId, booking } — booking pre-fills name/phone and marks it moved in. */
function addTenantForm(opts) {
  opts = opts || {};
  const props = propsWithEmptyBeds();
  if (!props.length) { toast("No empty beds. Add a bed first, or check out a tenant."); return; }
  let propId = opts.propId && emptyBedsOf(opts.propId).length ? opts.propId : props[0].id;
  if (opts.bedId) { const b = byId("beds", opts.bedId); const r = b && byId("rooms", b.roomId); if (r) propId = r.propId; }
  const b = opts.booking;
  const fields = [
    { key: "propId", label: "PG", type: "select", required: true, options: props.map((p) => ({ value: p.id, label: p.name + " (" + emptyBedsOf(p.id).length + " empty)" })) },
    { key: "bedId", label: "Bed", type: "select", required: true, options: bedOptions(propId) },
    { key: "name", label: "Full name", required: true, placeholder: "As on Aadhaar" },
    { key: "phone", label: "Mobile number", type: "tel", required: true, placeholder: "10 digits" },
    { key: "joinedOn", label: "Moving in on", type: "date", value: todayISO(), required: true },
    { key: "notes", label: "Notes (optional)", type: "textarea" },
    { key: "consent", type: "check", required: true, label: "Tenant agrees that their details and ID documents are kept for this stay" },
  ];
  const initial = { propId, bedId: opts.bedId || "", name: b ? b.name : "", phone: b ? b.phone : "" };
  const box = openForm(b ? "Add " + b.name + " as tenant" : "Add tenant", fields, initial, (v) => {
    const phone = String(v.phone).replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    if (phone.length !== 10) { toast("Mobile number must be 10 digits."); return; }
    const bed = byId("beds", v.bedId);
    if (!bed || bedState(bed) !== "empty") { toast("That bed is no longer empty — pick another."); return; }
    if (!v.consent) { toast("Tick the consent box — the tenant must agree first."); return; }
    const t = {
      id: uid("ten"), name: v.name.trim(), phone, bedId: v.bedId, joinedOn: v.joinedOn, notes: v.notes || (b ? "Added from booking" : ""),
      status: "active", aadhaarStatus: "pending", policeStatus: "pending", aadhaarRef: "", policeRef: "",
      consentAt: nowISO(),
    };
    let savedId = null;
    const steps = [
      { label: "Tenant created", run: () => save("tenants", t, "create", "Tenant added: " + t.name + " · " + bedName(bed)).then((row) => { if (row && row.id) savedId = row.id; }) },
      { label: "Bed " + bed.label + " occupied", run: () => save("beds", Object.assign({}, bed, { status: "occupied" }), "update", "Bed " + bed.label + " occupied by " + t.name) },
    ];
    if (b) steps.push({ label: "Booking marked moved-in", run: () => save("bookings", Object.assign({}, b, { status: "moved-in" }), "update", "Booking converted to tenant: " + b.name) });
    runFlow("Add " + t.name, steps, () => {
      closeModal();
      toast(t.name + " added to " + bedName(bed) + ". Next: check Aadhaar.");
      location.hash = "#/tenants/" + (savedId || t.id);
      render();
    });
  }, "Add tenant");
  const propSel = box.querySelector('[name="propId"]');
  const bedSel = box.querySelector('[name="bedId"]');
  const fillBeds = () => {
    bedSel.innerHTML = "";
    bedOptions(propSel.value).forEach((o) => bedSel.appendChild(h('<option value="' + esc(o.value) + '">' + esc(o.label) + "</option>")));
  };
  propSel.addEventListener("change", fillBeds);
  if (opts.bedId) bedSel.value = opts.bedId;
  // one PG only: show it as fixed text, not a choice
  if (props.length === 1) propSel.closest(".field").querySelector("label").insertAdjacentHTML("beforeend", " <small>(your only PG with empty beds)</small>");
}

/* =========================================================
   Tenants: searchable list + profile page
   ========================================================= */
Views.tenants = (root, args) => {
  if (args && args[0]) return tenantProfile(root, args[0]);
  const mem = pageMem("tenants", { filter: "active" });
  const wrap = h("<div></div>");
  const head = h('<div class="pagebar"><span class="sub">Tap a name to open the full profile.</span></div>');
  const add = h('<button class="btn primary" id="addT">+ Add tenant</button>');
  add.addEventListener("click", () => addTenantForm({}));
  head.appendChild(add);
  wrap.appendChild(head);

  const active = db.tenants.filter((t) => t.status === "active");
  const unverified = active.filter((t) => t.aadhaarStatus !== "verified" || t.policeStatus !== "verified");
  const mk = thisMonth();
  const unpaid = active.filter((t) => { const r = db.rent.find((x) => x.tenantId === t.id && x.month === mk); return !r || Number(r.paidAmount) < Number(r.due); });
  const leaving = leavingTenants();
  const tools = h('<div class="card tools"></div>');
  const list = h('<div class="card list"></div>');
  tools.appendChild(toolRow(searchBox({
    mem, placeholder: "Search name, phone, PG or room",
    suggest: (q) => db.tenants.filter((t) => { const pl = tenantPlace(t); return matches(q, t.name, t.phone, pl.prop && pl.prop.name, pl.room && pl.room.name); })
      .map((t) => ({ label: t.name, sub: (t.status === "active" ? "" : "Moved out · ") + (tenantPlace(t).bed ? bedName(tenantPlace(t).bed) : t.phone), href: "#/tenants/" + t.id })),
    onType: () => paint(),
  })));
  const chipsHolder = h("<div></div>");
  tools.appendChild(chipsHolder);
  wrap.appendChild(tools);
  wrap.appendChild(list);

  function paint() { withScope(() => {
    chipsHolder.innerHTML = "";
    chipsHolder.appendChild(chipRow([
      { id: "active", label: "Staying now", count: active.length },
      { id: "unpaid", label: "Rent not paid", count: unpaid.length },
      { id: "unverified", label: "Not verified", count: unverified.length },
      { id: "leaving", label: "Leaving soon", count: leaving.length },
      { id: "left", label: "Moved out", count: db.tenants.length - active.length },
    ], mem.filter, (id) => { mem.filter = id; paint(); }));
    const pool = { active, unpaid, unverified, leaving, left: db.tenants.filter((t) => t.status !== "active") }[mem.filter] || active;
    const rows = pool.filter((t) => { const pl = tenantPlace(t); return matches(mem.q, t.name, t.phone, pl.prop && pl.prop.name, pl.room && pl.room.name); })
      .sort((a, b) => a.name.localeCompare(b.name));
    list.innerHTML = "";
    if (!db.tenants.length) {
      list.appendChild(h('<div class="empty">No tenants yet. Tap “+ Add tenant” when someone moves in.</div>'));
      return;
    }
    if (!rows.length) list.appendChild(h('<div class="empty">Nobody here' + (mem.q ? " matches “" + esc(mem.q) + "”" : "") + ".</div>"));
    rows.forEach((t) => {
      const pl = tenantPlace(t);
      const ok = t.aadhaarStatus === "verified" && t.policeStatus === "verified";
      list.appendChild(h('<a class="rowlink" href="#/tenants/' + esc(t.id) + '">' + avatar(t, 40) +
        '<span class="grow"><span class="t">' + esc(t.name) + "</span>" +
        '<span class="d">' + (pl.bed ? esc(bedName(pl.bed)) : "Moved out") + " · " + esc(t.phone || "") + "</span>" +
        '<span class="d">' + (ok ? pill("Verified", "good") : pill("Not verified", "bad")) + (t.status === "active" && t.leavingOn ? " " + pill(leavingWords(t), daysUntil(t.leavingOn) < 0 ? "bad" : "warn") : "") + "</span>" +
        '</span><span class="chev" aria-hidden="true">›</span></a>'));
    });
  }); }
  paint();
  root.appendChild(wrap);
};

function tenantProfile(root, id) {
  const t = byId("tenants", id);
  if (!t) { root.appendChild(h('<div class="card"><div class="empty">Tenant not found. <a href="#/tenants">Back to tenants</a></div></div>')); return; }
  const pl = tenantPlace(t);
  const owner = isOwner();
  const wrap = h("<div></div>");
  wrap.appendChild(crumbs([["Tenants", "#/tenants"], [t.name]]));
  const mk = thisMonth();
  const r = db.rent.find((x) => x.tenantId === t.id && x.month === mk);
  const due = r ? Number(r.due) : (pl.bed ? bedRent(pl.bed) : 0);
  const paid = r ? Number(r.paidAmount) || 0 : 0;
  const ag = db.agreements.filter((a) => a.tenantId === t.id).slice(-1)[0];
  const docs = (db.tenantDocuments || []).filter((d) => d.tenantId === t.id).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const hasDoc = (k) => docs.some((d) => d.kind === k);
  const btn = (label, fn, cls) => { const b = h('<button class="btn ' + (cls || "") + '">' + label + "</button>"); b.addEventListener("click", fn); return b; };

  /* --- header: photo, name, phone --- */
  const head = h('<div class="card profile"><div class="phead">' +
    '<button type="button" class="photobtn" aria-label="' + (t.photoPath ? "Change photo" : "Add photo") + '">' + avatar(t, 84) +
    '<span class="cam" aria-hidden="true">📷</span></button>' +
    '<div class="grow"><h2>' + esc(t.name) + "</h2>" +
    '<div class="d">' + (t.status !== "active" ? pill("Moved out", "mute") : t.leavingOn ? pill(leavingWords(t), daysUntil(t.leavingOn) < 0 ? "bad" : "warn") : pill("Staying now", "good")) + "</div>" +
    '<div class="d"><a href="tel:' + esc(t.phone) + '">📞 ' + esc(t.phone || "—") + "</a>" +
    (t.phone ? ' · <a href="https://wa.me/91' + esc(String(t.phone).replace(/\D/g, "").slice(-10)) + '" target="_blank" rel="noopener">WhatsApp</a>' : "") + "</div>" +
    (pl.bed ? '<div class="d"><a href="#/properties/' + esc(pl.prop.id) + "/" + esc(pl.room.id) + '">' + esc(bedName(pl.bed)) + "</a></div>" : "") +
    "</div></div></div>");
  head.querySelector(".photobtn").addEventListener("click", async () => {
    const f = await pickFile("image/*", "user");
    const row = await uploadDoc(t, "photo", f);
    if (row) { save("tenants", Object.assign({}, t, { photoPath: row.path }), "update", "Photo updated: " + t.name); render(); }
  });
  wrap.appendChild(head);

  /* --- notice: leaving date, with the next step --- */
  if (t.status === "active" && t.leavingOn) {
    const nc = h('<div class="card notice ' + (daysUntil(t.leavingOn) < 0 ? "late" : "") + '"><h3>' + esc(leavingWords(t)) + "</h3>" +
      (t.leavingNote ? '<p class="mutetext" style="margin:0 0 8px">' + esc(t.leavingNote) + "</p>" : "") +
      '<p class="mutetext" style="margin:0 0 8px">' + (pl.bed ? esc(bedName(pl.bed)) + " will be free after this date." : "") + "</p>" +
      '<div class="actions"></div></div>');
    const na = nc.querySelector(".actions");
    if (daysUntil(t.leavingOn) <= 0) na.appendChild(btn("Check out now", () => checkOut(t, () => render()), "primary"));
    na.appendChild(btn("Change date", () => noticeForm(t, () => render()), "small"));
    na.appendChild(btn("Not leaving any more", () => { save("tenants", Object.assign({}, t, { leavingOn: null, leavingNote: "" }), "update", "Notice taken back: " + t.name); render(); }, "small ghost"));
    wrap.appendChild(nc);
  }

  /* --- personal details --- */
  const g = { m: "Male", f: "Female", o: "Other" }[t.gender] || "";
  const det = h('<div class="card"><h3>Personal details</h3><div class="kv">' +
    "<div><span>Mobile</span><b>" + (t.phone ? '<a href="tel:' + esc(t.phone) + '">' + esc(t.phone) + "</a>" : "—") + "</b></div>" +
    "<div><span>Date of birth</span><b>" + (t.dob ? fmtDate(t.dob) : "—") + (g ? " · " + g : "") + "</b></div>" +
    "<div><span>Email</span><b>" + (t.email ? '<a href="mailto:' + esc(t.email) + '">' + esc(t.email) + "</a>" : "—") + "</b></div>" +
    "<div><span>Work / college</span><b>" + esc(t.workOrCollege || "—") + "</b></div>" +
    "<div><span>Home address</span><b>" + esc(t.homeAddress || "—") + "</b></div>" +
    "<div><span>Emergency contact</span><b>" + (t.emergencyName || t.emergencyPhone ? esc(t.emergencyName || "") + (t.emergencyPhone ? ' · <a href="tel:' + esc(t.emergencyPhone) + '">' + esc(t.emergencyPhone) + "</a>" : "") : "—") + "</b></div>" +
    (t.notes ? "<div><span>Notes</span><b>" + esc(t.notes) + "</b></div>" : "") +
    '</div><div class="actions"></div></div>');
  det.querySelector(".actions").appendChild(btn("Edit details", () => tenantForm(t, () => render())));


  /* --- where they stay: PG, room, bed, rent, dates --- */
  const st = h('<div class="card"><h3>Room and stay</h3><div class="kv">' +
    "<div><span>PG</span><b>" + (pl.prop ? propLink(pl.prop.id) : "—") + "</b></div>" +
    "<div><span>Room · Bed</span><b>" + (pl.room ? roomLink(pl.room.id, "Room " + pl.room.name.replace(/^room\s*/i, "")) + " · Bed " + esc(pl.bed.label) : (t.status === "active" ? "No bed" : "Moved out")) + "</b></div>" +
    "<div><span>Monthly rent</span><b>" + (pl.bed ? fmtINR(bedRent(pl.bed)) : "—") + "</b></div>" +
    (ag && ag.deposit ? "<div><span>Security deposit</span><b>" + fmtINR(ag.deposit) + "</b></div>" : "") +
    "<div><span>Staying since</span><b>" + fmtDate(t.joinedOn) + "</b></div>" +
    "<div><span>" + (t.status === "active" ? "Leaving on" : "Moved out on") + "</span><b>" +
      (t.status === "active" ? (t.leavingOn ? fmtDate(t.leavingOn) : "Not given") : (t.checkedOutOn ? fmtDate(t.checkedOutOn) : "—")) + "</b></div>" +
    "</div></div>");
  const pairs = h('<div class="pairgrid"></div>');
  pairs.appendChild(det);
  pairs.appendChild(st);
  wrap.appendChild(pairs);

  /* --- rent: this month first, anything older still owed, then recent months --- */
  const myRent = db.rent.filter((x) => x.tenantId === t.id).sort((a, b) => b.month.localeCompare(a.month));
  const owedOld = myRent.filter((x) => x.month < mk && rentBalance(x) > 0);
  const owedOldAmt = owedOld.reduce((s2, x) => s2 + rentBalance(x), 0);
  const thisBal = r ? rentBalance(r) : 0;
  const rc = h('<div class="card"><div class="titlerow"><h3>Rent</h3><a class="xlink" href="#/rent">Open Rent page ›</a></div>' +
    '<div class="rentsum">' +
    '<div class="rs"><span>' + esc(fmtMonth(mk)) + '</span><b class="' + (thisBal > 0 ? "badtext" : "goodtext") + '">' +
      (!r ? "—" : thisBal > 0 ? fmtINR(thisBal) + " not paid" : "Paid " + fmtINR(paid)) + "</b>" +
      (r && thisBal > 0 && isOverdue(r) ? '<small class="badtext">Late</small>' : "") + "</div>" +
    '<div class="rs"><span>Earlier months</span><b class="' + (owedOldAmt ? "badtext" : "goodtext") + '">' + (owedOldAmt ? fmtINR(owedOldAmt) + " still owed" : "Nothing owed") + "</b>" +
      (owedOld.length ? "<small>" + owedOld.map((x) => esc(monthShortName(x.month))).join(", ") + "</small>" : "") + "</div>" +
    '<div class="rs"><span>Total to collect</span><b class="' + (thisBal + owedOldAmt ? "badtext" : "goodtext") + '">' + fmtINR(thisBal + owedOldAmt) + "</b></div>" +
    "</div>" +
    (myRent.length ? '<table class="renthist"><thead><tr><th>Month</th><th>Rent</th><th>Paid</th><th>Status</th></tr></thead><tbody>' +
      myRent.slice(0, 6).map((x) => {
        const bal = rentBalance(x);
        return "<tr><td>" + esc(fmtMonth(x.month)) + "</td><td>" + fmtINR(x.due) + "</td><td>" + fmtINR(Number(x.paidAmount) || 0) + "</td><td>" +
          (bal > 0 ? pill(fmtINR(bal) + " due", "bad") : pill("Paid", "good")) + "</td></tr>";
      }).join("") + "</tbody></table>" : '<p class="mutetext">No rent records yet.</p>') +
    '<div class="actions"></div></div>');
  // the oldest unpaid month first: money is collected in order
  const payable = owedOld.length ? owedOld[owedOld.length - 1] : (thisBal > 0 ? r : null);
  if (t.status === "active" && payable && typeof payForm === "function") {
    rc.querySelector(".actions").appendChild(btn("Record payment" + (payable.month !== mk ? " for " + fmtMonth(payable.month) : ""), () => payForm(payable, () => render()), "primary"));
  }
  wrap.appendChild(rc);

  /* --- what still needs doing: one clear list, each with its button --- */
  const todo = [];
  if (!t.photoPath) todo.push(["Add a photo", () => head.querySelector(".photobtn").click()]);
  if (!hasDoc("aadhaar")) todo.push(["Add Aadhaar copy", () => addDocFlow(t, "aadhaar")]);
  if (t.aadhaarStatus !== "verified") todo.push([owner ? "Check Aadhaar (scan QR)" : "Scan Aadhaar QR for the owner", () => aadhaarCheckFlow(t)]);
  if (t.policeStatus !== "verified") todo.push(["Police verification", () => verifyForm(t, () => render())]);
  if (!ag) todo.push(["Make agreement", () => agreementForm(t, ag, () => render())]);
  if (!t.consentAt) todo.push(["Record consent", () => { save("tenants", Object.assign({}, t, { consentAt: nowISO() }), "update", "Consent recorded: " + t.name); render(); }]);
  if (t.status === "active" && todo.length) {
    const tc = h('<div class="card todo"><h3>Still to do (' + todo.length + ")</h3></div>");
    todo.forEach(([label, fn]) => { const b = btn(label + " ›", fn, "todo-btn"); tc.appendChild(b); });
    wrap.appendChild(tc);
  }

  /* --- money + checks --- */
  const checks = h('<div class="card"><h3>ID checks and papers</h3><div class="kv">' +
    "<div><span>Aadhaar</span><b>" + verifPill(t.aadhaarStatus) + (t.aadhaarLast4 ? " ending " + esc(t.aadhaarLast4) : "") + (t.aadhaarCheckedAt ? '<br><small class="mutetext">decided ' + esc(fmtDateTime(t.aadhaarCheckedAt)) + "</small>" : "") + "</b></div>" +
    "<div><span>Police verification</span><b>" + verifPill(t.policeStatus) + (t.policeRef ? " · " + esc(t.policeRef) : "") + (t.policeCheckedAt ? '<br><small class="mutetext">decided ' + esc(fmtDateTime(t.policeCheckedAt)) + "</small>" : "") + "</b></div>" +
    "<div><span>Agreement</span><b>" + (ag ? pill("Made", "good") : pill("Not made", "warn")) + (hasDoc("agreement") ? " " + pill("Signed copy saved", "good") : "") + "</b></div>" +
    "<div><span>Consent</span><b>" + (t.consentAt ? pill("Given " + fmtDate(String(t.consentAt).slice(0, 10)), "good") : pill("Not recorded", "warn")) + "</b></div>" +
    '</div><div class="actions"></div></div>');
  // each line opens what it is about — no second row of the same buttons
  const kvRows = checks.querySelectorAll(".kv > div");
  const tapRow = (i, fn) => { const el = kvRows[i]; if (!el) return; el.classList.add("tap"); el.setAttribute("role", "button"); el.tabIndex = 0; el.addEventListener("click", (e) => { if (e.target.closest("a")) return; fn(); }); };
  tapRow(0, () => aadhaarCheckFlow(t));
  tapRow(1, () => verifyForm(t, () => render()));
  tapRow(2, () => agreementForm(t, ag, () => render()));
  if (!t.consentAt) tapRow(3, () => { save("tenants", Object.assign({}, t, { consentAt: nowISO() }), "update", "Consent recorded: " + t.name); render(); });
  const ca = checks.querySelector(".actions");
  if (owner) ca.appendChild(btn("Mark verified / not verified by hand", () => verifyForm(t, () => render()), "small ghost"));
  wrap.appendChild(checks);

  /* --- documents --- */
  const dc = h('<div class="card"><div class="titlerow"><h3>Documents (' + docs.length + ')</h3></div><div class="doclist"></div><div class="actions"></div></div>');
  const dl = dc.querySelector(".doclist");
  if (!docs.length) dl.appendChild(h('<div class="mutetext" style="margin-bottom:8px">No documents yet. Add the Aadhaar copy, police form and signed agreement here.</div>'));
  docs.forEach((d) => {
    const isPdf = d.mimeType === "application/pdf";
    const row = h('<button type="button" class="docrow"><span class="dico">' + (isPdf ? "📄" : "🖼️") + "</span>" +
      '<span class="grow"><span class="t">' + esc(DOC_KINDS[d.kind] || d.kind) + "</span>" +
      '<span class="d">' + esc(fmtDateTime(d.createdAt)) + (d.note ? " · " + esc(d.note) : "") + "</span></span>" +
      '<span class="chev">›</span></button>');
    row.addEventListener("click", () => openDoc(d));
    dl.appendChild(row);
  });
  dc.querySelector(".actions").appendChild(btn("+ Add document", () => addDocFlow(t), "primary"));
  wrap.appendChild(dc);

  /* --- rarely used --- */
  const more = h('<div class="actions" style="display:flex;gap:8px;flex-wrap:wrap;margin:4px 2px 20px"></div>');
  more.appendChild(btn("History", () => showHistory("tenants", t.id)));
  if (t.status === "active" && !t.leavingOn) more.appendChild(btn("Giving notice (leaving on…)", () => noticeForm(t, () => render())));
  if (t.status === "active") more.appendChild(btn("Check out", () => checkOut(t, () => render()), "danger"));
  wrap.appendChild(more);
  root.appendChild(wrap);
}

function monthShortName(mk) { return new Date(mk + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" }); }

/* Notice: the day a tenant plans to leave. They stay active until checked out. */
function noticeForm(t, done) {
  const d = new Date(todayISO() + "T00:00:00"); d.setDate(d.getDate() + 30);
  const plus30 = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  openForm("Leaving date — " + t.name, [
    { key: "leavingOn", label: "Leaving on", type: "date", required: true, value: t.leavingOn || plus30 },
    { key: "leavingNote", label: "Why / note (optional)", placeholder: "e.g. job change, deposit to return" },
  ], { leavingOn: t.leavingOn || plus30, leavingNote: t.leavingNote || "" }, (v) => {
    if (v.leavingOn < t.joinedOn) { toast("Leaving date can't be before they joined (" + fmtDate(t.joinedOn) + ")."); return; }
    save("tenants", Object.assign({}, t, { leavingOn: v.leavingOn, leavingNote: v.leavingNote || "" }), "update", "Notice: " + t.name + " leaving " + fmtDate(v.leavingOn));
    closeModal(); done();
  }, "Save date");
}

/* Choose what kind of document, then camera or file. */
function addDocFlow(t, presetKind) {
  const box = h('<div><div class="mhead"><h2>Add document</h2><button type="button" class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>' +
    '<div class="field"><label>What is it?</label><select name="kind"></select></div>' +
    '<div class="field"><label>Note (optional)</label><input name="note" placeholder="e.g. front side"></div>' +
    '<div class="bigchoices"><button type="button" class="btn primary big cam">📷 Take photo</button>' +
    '<button type="button" class="btn big file">📁 Choose photo or PDF</button></div></div>');
  const sel = box.querySelector("select");
  ["aadhaar", "police", "agreement", "other"].forEach((k) => sel.appendChild(h('<option value="' + k + '">' + DOC_KINDS[k] + "</option>")));
  if (presetKind) sel.value = presetKind;
  box.querySelector(".x").addEventListener("click", closeModal);
  const go = async (capture) => {
    const f = await pickFile(capture ? "image/*" : "image/*,application/pdf", capture ? "environment" : null);
    if (!f) return;
    closeModal();
    const row = await uploadDoc(t, sel.value, f, box.querySelector('[name="note"]').value);
    if (row) render();
  };
  box.querySelector(".cam").addEventListener("click", () => go(true));
  box.querySelector(".file").addEventListener("click", () => go(false));
  openModal(box);
}

/* View a document: photos inline, PDFs in a new tab (both via a short-lived link). */
function openDoc(d) {
  api.docUrl(d.path).then((url) => {
    if (d.mimeType === "application/pdf") { window.open(url, "_blank", "noopener"); return; }
    const body = h('<div><img class="docview" alt="' + esc(DOC_KINDS[d.kind] || "") + '"><p class="mutetext"></p></div>');
    body.querySelector("img").src = url;
    body.querySelector("p").textContent = "Added " + fmtDateTime(d.createdAt) + (d.note ? " · " + d.note : "");
    infoModal(DOC_KINDS[d.kind] || "Document", body);
  }).catch((err) => handleSaveError(err));
}

/* =========================================================
   Aadhaar check: scan the Secure QR → UIDAI signature, details, card photo.
   Manager: saves the scan and marks "Documents collected"; the owner's
   device re-checks the saved scan itself before "Mark verified".
   ========================================================= */
function aadhaarCheckFlow(t) {
  const box = h('<div class="aqr"><div class="mhead"><h2>Check Aadhaar — ' + esc(t.name) + '</h2><button type="button" class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div><div class="aqr-body"></div></div>');
  const body = box.querySelector(".aqr-body");
  let stream = null;
  let timer = null;
  const stop = () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (stream) { stream.getTracks().forEach((tr) => tr.stop()); stream = null; }
  };
  const close = () => { stop(); closeModal(); };
  box.querySelector(".x").addEventListener("click", close);
  // stop the camera however the modal goes away
  const watch = setInterval(() => { if (!document.body.contains(box)) { stop(); clearInterval(watch); } }, 500);

  function startScreen() {
    stop();
    body.innerHTML = "";
    body.appendChild(h('<p class="sub">Point the camera at the big QR code on the Aadhaar card (or on the e-Aadhaar printout / mAadhaar app). Hold steady, fill the box.</p>'));
    const frame = h('<div class="cam-frame aqr-frame"><video playsinline muted></video><div class="aqr-target"></div><div class="cam-idle">Starting camera…</div></div>');
    body.appendChild(frame);
    const status = h('<p class="mutetext aqr-status">Looking for the QR…</p>');
    body.appendChild(status);
    const alt = h('<div class="bigchoices"><button type="button" class="btn big">🖼️ Use a photo or screenshot instead</button></div>');
    body.appendChild(alt);
    body.appendChild(h('<p class="mutetext">For an e-Aadhaar PDF: open it, take a screenshot of the QR, then choose that screenshot here.</p>'));
    alt.querySelector("button").addEventListener("click", async () => {
      const f = await pickFile("image/*", null);
      if (!f) return;
      status.textContent = "Reading the QR from the picture…";
      try {
        const text = await PGM_AADHAAR.decodeFromFile(f);
        if (!text) { status.textContent = "No QR found in that picture. Try a sharper, closer photo of just the QR."; return; }
        handlePayload(text, true);
      } catch (err) { status.textContent = err.message; }
    });
    const video = frame.querySelector("video");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      frame.querySelector(".cam-idle").textContent = "Camera not available here — use a photo instead.";
      status.textContent = "";
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false })
      .then((s) => {
        stream = s;
        video.srcObject = s;
        video.play();
        frame.classList.add("live");
        const c = document.createElement("canvas");
        let busy = false;
        timer = setInterval(async () => {
          if (busy || !video.videoWidth) return;
          busy = true;
          try {
            // read the centre square (where the guide box is) at full resolution
            const side = Math.min(video.videoWidth, video.videoHeight);
            c.width = side; c.height = side;
            c.getContext("2d", { willReadFrequently: true }).drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, side, side);
            const text = await PGM_AADHAAR.decodeFromCanvas(c);
            if (text) { handlePayload(text, true); }
          } catch (err) { status.textContent = err.message; }
          busy = false;
        }, 450);
      })
      .catch(() => { status.textContent = ""; frame.querySelector(".cam-idle").textContent = "Camera permission was refused — use a photo instead, or allow the camera in the browser settings."; });
  }

  async function handlePayload(text, fresh) {
    stop();
    body.innerHTML = '<p class="sub">Checking with UIDAI\'s signature…</p>';
    let res;
    try { res = await PGM_AADHAAR.check(text); }
    catch (err) { showResult({ kind: "error", message: err.message }, null); return; }
    showResult(res, fresh ? text : null);
  }

  function showResult(res, payloadToSave) {
    body.innerHTML = "";
    const owner = isOwner();
    if (res.kind !== "genuine" && res.kind !== "notGenuine") {
      body.appendChild(h('<div class="verdict warn"><b>Cannot check this card</b><span>' + esc(res.message || "") + "</span></div>"));
      const again = h('<button class="btn primary big" style="width:100%">Scan again</button>');
      again.addEventListener("click", startScreen);
      body.appendChild(again);
      return;
    }
    const ok = res.kind === "genuine";
    const nameOk = PGM_AADHAAR.nameMatch(t.name, res.name);
    body.appendChild(h(ok
      ? '<div class="verdict good"><b>✓ Genuine Aadhaar</b><span>The QR is signed by UIDAI and was not changed.</span></div>'
      : '<div class="verdict bad"><b>✗ Not genuine</b><span>This QR is not signed by UIDAI. It may be edited or fake. Do not accept it.</span></div>'));
    const faces = h('<div class="faces"><figure><div class="fimg card"></div><figcaption>Photo on Aadhaar</figcaption></figure>' +
      '<figure><div class="fimg live"></div><figcaption>Photo of tenant</figcaption></figure></div>');
    if (res.photoUrl) faces.querySelector(".card").style.backgroundImage = "url('" + res.photoUrl + "')";
    else faces.querySelector(".card").textContent = "no photo";
    const live = faces.querySelector(".live");
    if (t.photoPath) api.docUrl(t.photoPath).then((u) => { live.style.backgroundImage = "url('" + u.replace(/'/g, "%27") + "')"; }).catch(() => {});
    else live.textContent = "add a photo on the profile";
    body.appendChild(faces);
    body.appendChild(h('<p class="ask">Is this the same person standing in front of you?</p>'));
    const g = { M: "Male", F: "Female", T: "Transgender" }[res.gender] || res.gender || "—";
    body.appendChild(h('<div class="kv">' +
      "<div><span>Name on card</span><b>" + esc(res.name) + " " + (nameOk ? pill("matches", "good") : pill("different from " + t.name, "bad")) + "</b></div>" +
      "<div><span>Date of birth</span><b>" + esc(res.dob || "—") + " · " + esc(g) + "</b></div>" +
      "<div><span>Aadhaar ends with</span><b>" + esc(res.last4) + "</b></div>" +
      "<div><span>Address</span><b>" + esc(res.address || "—") + "</b></div>" +
      "</div>"));
    const acts = h('<div class="bigchoices"></div>');
    const big = (label, cls, fn) => { const b = h('<button type="button" class="btn big ' + (cls || "") + '">' + label + "</button>"); b.addEventListener("click", fn); acts.appendChild(b); };
    const details = () => {
      const patch = { aadhaarLast4: res.last4, aadhaarRef: res.referenceId };
      if (!t.dob && PGM_AADHAAR.isoDob(res.dob)) patch.dob = PGM_AADHAAR.isoDob(res.dob);
      if (!t.gender && /^[MF]$/.test(res.gender)) patch.gender = res.gender.toLowerCase();
      if (!t.homeAddress && res.address) patch.homeAddress = res.address;
      return patch;
    };
    const persist = async (statusPatch, label) => {
      try {
        if (payloadToSave) await api.saveAadhaarQr(t.id, payloadToSave, res.referenceId);
        save("tenants", Object.assign({}, t, details(), statusPatch), "update", label);
        close();
        render();
      } catch (err) { handleSaveError(err); }
    };
    if (ok && owner) {
      big("✓ Same person — mark Aadhaar verified", "primary", () => persist({ aadhaarStatus: "verified" }, "Aadhaar verified by QR: " + t.name + " (ends " + res.last4 + ")"));
      big("✗ Not the same person — mark Not OK", "danger", () => persist({ aadhaarStatus: "rejected" }, "Aadhaar rejected: " + t.name));
    } else if (ok) {
      big("Send to owner for approval", "primary", () => persist(t.aadhaarStatus === "verified" || t.aadhaarStatus === "rejected" ? {} : { aadhaarStatus: "submitted" }, "Aadhaar QR scanned for owner: " + t.name));
    } else if (owner) {
      big("Mark Aadhaar Not OK", "danger", () => persist({ aadhaarStatus: "rejected" }, "Aadhaar QR not genuine: " + t.name));
    }
    big("Scan again", "", startScreen);
    body.appendChild(acts);
    if (!payloadToSave) body.appendChild(h('<p class="mutetext">Re-checked on this phone from the scan saved earlier.</p>'));
  }

  openModal(box);
  // the owner first sees a scan a manager saved, re-checked on this device
  if (isOwner() && api.fetchAadhaarQr) {
    body.innerHTML = '<p class="sub">Looking for a saved scan…</p>';
    api.fetchAadhaarQr(t.id).then((row) => {
      if (row && row.payload) handlePayload(row.payload, false); else startScreen();
    }).catch(() => startScreen());
  } else startScreen();
}

/* =========================================================
   Links everywhere: any tenant, room or PG name is a tap away.
   ========================================================= */
function tenantLink(id, label) {
  const t = byId("tenants", id);
  if (!t) return esc(label || "—");
  return '<a class="xlink" href="#/tenants/' + esc(t.id) + '">' + esc(label || t.name) + "</a>";
}
function roomLink(roomId, label) {
  const r = byId("rooms", roomId);
  if (!r) return esc(label || "—");
  const p = byId("properties", r.propId);
  return '<a class="xlink" href="#/properties/' + esc(r.propId) + "/" + esc(r.id) + '">' +
    esc(label || ((db.properties.length > 1 && p ? p.name + " · " : "") + r.name)) + "</a>";
}
function propLink(propId) {
  const p = byId("properties", propId);
  return p ? '<a class="xlink" href="#/properties/' + esc(p.id) + '">' + esc(p.name) + "</a>" : "—";
}
// a link inside a tappable row opens the link, not the row
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a.xlink");
  if (a) e.stopPropagation();
}, true);

/* Search from any page: the bar in the header lives in search.js. */
