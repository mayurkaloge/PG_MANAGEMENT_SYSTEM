/* Managers — the owner adds a manager, picks their PGs, and can change or
   switch off their access later. Nobody handles passwords for anyone: the
   owner sends a one-time link (WhatsApp), the manager picks their own login.
   The database decides everything (00015): the invite makes the manager
   profile, a switched-off manager fails every manager check at once. */
"use strict";

let _mgr = { at: 0, list: null, invites: null, error: "" };

function mgrLoad(force) {
  if (!force && _mgr.list && Date.now() - _mgr.at < 20000) return Promise.resolve(_mgr);
  return Promise.all([api.staffList(), api.staffInvites()]).then(([list, invites]) => {
    _mgr = { at: Date.now(), list, invites, error: "" };
    return _mgr;
  }).catch((err) => {
    console.error("managers load:", err);
    _mgr = { at: Date.now(), list: _mgr.list, invites: _mgr.invites,
      error: /staff_list|staff_invites|does not exist|schema cache/i.test(err.message || "")
        ? "This needs a one-time database update (00015). Ask whoever set up the app."
        : "Could not load managers. Check the internet and try again." };
    return _mgr;
  });
}

function pgNamesOf(ids) {
  const names = (ids || []).map((id) => { const p = db.properties.find((x) => x.id === id); return p ? p.name : null; }).filter(Boolean);
  return names.length ? names.join(", ") : "No PG";
}
function agoWords(iso) {
  if (!iso) return "never";
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return days + " days ago";
  return fmtDate(String(iso).slice(0, 10));
}
/* One question, the consequence in plain words, two big buttons. */
function askSure(title, text, okLabel, onOk) {
  const box = h('<div><h2>' + esc(title) + '</h2><p class="sub">' + esc(text) + '</p>' +
    '<div class="bigchoices"><button type="button" class="btn danger big ok">' + esc(okLabel) + '</button>' +
    '<button type="button" class="btn big no">Keep as it is</button></div></div>');
  box.querySelector(".ok").addEventListener("click", () => { closeModal(); onOk(); });
  box.querySelector(".no").addEventListener("click", closeModal);
  openModal(box);
}
function inviteLink(code) { return location.origin + location.pathname + "#/join/" + code; }
function waLink(phone, text) {
  const d = String(phone || "").replace(/\D/g, "");
  return "https://wa.me/" + (d.length === 10 ? "91" + d : d) + "?text=" + encodeURIComponent(text);
}
function inviteText(inv) {
  return "Hi " + inv.name + ", I have added you as manager of " + pgNamesOf(inv.propertyIds) +
    " on PG Manager. Open this link to make your login (works once, for 7 days):\n" + inviteLink(inv.code);
}

Views.managers = (root, args) => {
  if (args && args[0]) return managerPage(root, args[0]);
  const wrap = h("<div></div>");
  const head = h('<div class="pagebar"><span class="sub">People who run your PGs day to day.</span>' +
    '<button class="btn primary" id="addMgr">+ Add manager</button></div>');
  head.querySelector("#addMgr").addEventListener("click", addManagerFlow);
  wrap.appendChild(head);
  const body = h('<div><div class="card"><p class="sub">Loading…</p></div></div>');
  wrap.appendChild(body);
  root.appendChild(wrap);

  mgrLoad().then((m) => {
    body.innerHTML = "";
    if (m.error) body.appendChild(h('<div class="card"><p class="warntext">' + esc(m.error) + "</p></div>"));
    if (m.invites && m.invites.length) {
      const c = h('<div class="card"><h3>Link sent, not joined yet</h3></div>');
      m.invites.forEach((inv) => {
        const row = h('<div class="mgrinvite"><div><b>' + esc(inv.name) + '</b><span class="d">' + esc(pgNamesOf(inv.propertyIds)) +
          " · link works till " + esc(fmtDate(String(inv.expiresAt).slice(0, 10))) + "</span></div>" +
          '<div class="actions"><a class="btn small" target="_blank" rel="noopener">Send again</a>' +
          '<button class="btn small ghost">Cancel link</button></div></div>');
        row.querySelector("a").href = waLink(inv.phone, inviteText(inv));
        row.querySelector("button").addEventListener("click", () => {
          askSure("Cancel the link for " + inv.name + "?", "The link will stop working. You can make a new one any time.", "Cancel link", () =>
          api.cancelStaffInvite(inv.id).then(() => mgrLoad(true)).then(render)
            .catch((e) => toast("Could not cancel: " + e.message)));
        });
        c.appendChild(row);
      });
      body.appendChild(c);
    }
    const list = m.list || [];
    if (!list.length && !m.error) {
      body.appendChild(h('<div class="card"><div class="empty">No managers yet. Add one and send them the link on WhatsApp.</div></div>'));
      return;
    }
    const c = h('<div class="card list"></div>');
    list.forEach((s) => {
      const name = s.name || s.email || "Manager";
      const row = h('<a class="rowlink" href="#/managers/' + esc(s.userId) + '">' + avatar({ name }, 40) +
        '<span class="grow"><b>' + esc(name) + '</b><span class="d">' + esc(pgNamesOf(s.propertyIds)) +
        " · opened app " + esc(agoWords(s.lastSignInAt)) + "</span></span>" +
        (s.active ? '<span class="pill good">Active</span>' : '<span class="pill bad">Switched off</span>') + '<span class="chev">›</span></a>');
      c.appendChild(row);
    });
    body.appendChild(c);
  });
};

function managerPage(root, userId) {
  const wrap = h('<div><div class="card"><p class="sub">Loading…</p></div></div>');
  root.appendChild(wrap);
  mgrLoad().then((m) => {
    const s = (m.list || []).find((x) => x.userId === userId);
    wrap.innerHTML = "";
    wrap.appendChild(h('<div class="crumbs"><a href="#/managers">Managers</a> › ' + esc(s ? (s.name || s.email) : "Not found") + "</div>"));
    if (!s) { wrap.appendChild(h('<div class="card"><p class="warntext">' + esc(m.error || "This manager was not found.") + "</p></div>")); return; }
    const name = s.name || s.email;
    const digits = String(s.phone || "").replace(/\D/g, "");

    // who
    const top = h('<div class="card profilehead">' + avatar({ name }, 56) + '<div class="grow"><h2>' + esc(name) + "</h2>" +
      '<span class="d">' + esc(s.email || "") + "</span>" +
      '<span class="d">Manager since ' + esc(fmtDate(String(s.createdAt).slice(0, 10))) + " · opened app " + esc(agoWords(s.lastSignInAt)) + "</span>" +
      (s.active ? "" : '<span class="pill bad">Switched off</span>') + "</div></div>");
    if (digits) {
      const acts = h('<div class="actions"><a class="btn small" href="tel:' + esc(digits) + '">📞 Call</a>' +
        '<a class="btn small" target="_blank" rel="noopener">💬 WhatsApp</a></div>');
      acts.querySelector('a[target]').href = waLink(digits, "Hi " + name + ", ");
      top.querySelector(".grow").appendChild(acts);
    }
    wrap.appendChild(top);

    // PGs they look after
    const pgs = h('<div class="card"><h3>PGs they look after</h3><p class="sub">They see only these PGs: rooms, tenants, rent, meter photos.</p><div class="checks"></div>' +
      '<div class="actions"><button class="btn primary" disabled>Save PGs</button></div></div>');
    const box = pgs.querySelector(".checks");
    db.properties.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((p) => {
      const id = "pg_" + p.id.slice(0, 8);
      const line = h('<div class="checkline big"><input type="checkbox" id="' + id + '" value="' + esc(p.id) + '"><label for="' + id + '">' + esc(p.name) + "</label></div>");
      line.querySelector("input").checked = (s.propertyIds || []).indexOf(p.id) >= 0;
      box.appendChild(line);
    });
    const saveBtn = pgs.querySelector("button");
    const picked = () => [...box.querySelectorAll("input:checked")].map((i) => i.value);
    box.addEventListener("change", () => {
      saveBtn.disabled = picked().slice().sort().join() === (s.propertyIds || []).slice().sort().join();
    });
    saveBtn.addEventListener("click", () => {
      const ids = picked();
      if (!ids.length) { toast("Pick at least one PG. To stop all access, use “Switch off access” below."); return; }
      saveBtn.disabled = true;
      api.updateManager(s.userId, { propertyIds: ids }).then(() => mgrLoad(true)).then(() => { toast("Saved. " + name + " now sees " + pgNamesOf(ids) + "."); render(); })
        .catch((e) => { saveBtn.disabled = false; toast("Could not save: " + e.message); });
    });
    wrap.appendChild(pgs);

    // what they did
    const acts = (db.audit || []).filter((a) => a.actor === s.userId).slice(-12).reverse();
    const log = h('<div class="card"><h3>What they did recently</h3></div>');
    if (!acts.length) log.appendChild(h('<p class="sub">Nothing recorded yet.</p>'));
    acts.forEach((a) => log.appendChild(h('<div class="kvline"><span>' + esc(a.summary || (a.action + " " + a.entity)) + '</span><span class="d">' + esc(fmtDateTime(a.ts)) + "</span></div>")));
    wrap.appendChild(log);

    // details + access
    const more = h('<div class="card"><h3>Details and access</h3><div class="actions">' +
      '<button class="btn" id="edit">Change name / phone</button>' +
      (s.active ? '<button class="btn danger" id="off">Switch off access</button>' : '<button class="btn primary" id="on">Switch access back on</button>') +
      "</div></div>");
    more.querySelector("#edit").addEventListener("click", () => {
      openForm("Change details — " + name, [
        { key: "name", label: "Name", required: true },
        { key: "phone", label: "Phone (10 digits)", type: "tel" },
      ], { name: s.name || "", phone: s.phone || "" }, (v) => {
        const ph = String(v.phone || "").replace(/\D/g, "");
        if (ph && ph.length !== 10) { toast("Phone must be 10 digits."); return; }
        api.updateManager(s.userId, { name: String(v.name || "").trim(), phone: ph }).then(() => mgrLoad(true))
          .then(() => { closeModal(); render(); }).catch((e) => toast("Could not save: " + e.message));
      }, "Save");
    });
    const off = more.querySelector("#off");
    if (off) off.addEventListener("click", () => {
      askSure("Switch off " + name + "?", name + " will not see any PG from the next tap, and cannot sign in. You can switch them back on later.", "Switch off", () =>
      api.updateManager(s.userId, { active: false }).then(() => mgrLoad(true)).then(() => { toast(name + " is switched off."); render(); })
        .catch((e) => toast("Could not switch off: " + e.message)));
    });
    const on = more.querySelector("#on");
    if (on) on.addEventListener("click", () => {
      api.updateManager(s.userId, { active: true }).then(() => mgrLoad(true)).then(() => { toast(name + " can use the app again."); render(); })
        .catch((e) => toast("Could not switch on: " + e.message));
    });
    wrap.appendChild(more);
  });
}

function addManagerFlow() {
  const box = h('<div><div class="mhead"><h2>Add manager</h2><button type="button" class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>' +
    '<form class="formgrid"><div class="field"><label>Name</label><input name="name" required placeholder="e.g. Ravi Kumar"></div>' +
    '<div class="field"><label>WhatsApp number</label><input name="phone" type="tel" inputmode="numeric" placeholder="10 digits"></div>' +
    '<div class="field"><label>Which PGs will they look after?</label><div class="checks"></div></div>' +
    '<p class="warntext" hidden></p><button type="submit" class="btn primary big">Make invite link</button></form></div>');
  box.querySelector(".x").addEventListener("click", closeModal);
  const checks = box.querySelector(".checks");
  const props = db.properties.slice().sort((a, b) => a.name.localeCompare(b.name));
  props.forEach((p) => {
    const id = "npg_" + p.id.slice(0, 8);
    const line = h('<div class="checkline big"><input type="checkbox" id="' + id + '" value="' + esc(p.id) + '"><label for="' + id + '">' + esc(p.name) + "</label></div>");
    line.querySelector("input").checked = props.length === 1 || p.id === pgScope;
    checks.appendChild(line);
  });
  const err = box.querySelector(".warntext");
  const say = (m) => { err.textContent = m; err.hidden = !m; };
  const form = box.querySelector("form");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = form.name.value.trim();
    const phone = form.phone.value.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    const ids = [...checks.querySelectorAll("input:checked")].map((i) => i.value);
    if (!name) return say("Write their name.");
    if (phone.length !== 10) return say("WhatsApp number must be 10 digits — the link is sent there.");
    if (!ids.length) return say("Pick at least one PG.");
    say("");
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    api.createStaffInvite(name, phone, ids).then((inv) => { mgrLoad(true).then(render); showInvite(inv); })
      .catch((e2) => { btn.disabled = false; say(/does not exist|schema cache|create_staff_invite/i.test(e2.message || "") ? "This needs a one-time database update (00015) first." : "Could not make the link: " + e2.message); });
  });
  openModal(box);
}

function showInvite(inv) {
  const box = h('<div><div class="mhead"><h2>Send the link to ' + esc(inv.name) + '</h2><button type="button" class="iconbtn x" style="background:var(--brand-soft);color:var(--brand)">✕</button></div>' +
    '<p class="sub">They open it, pick their email and password, and can start at once. The link works once, for 7 days.</p>' +
    '<div class="bigchoices"><a class="btn primary big" target="_blank" rel="noopener">💬 Send on WhatsApp</a>' +
    '<button type="button" class="btn big copy">📋 Copy link</button></div></div>');
  box.querySelector(".x").addEventListener("click", closeModal);
  box.querySelector("a").href = waLink(inv.phone, inviteText(inv));
  box.querySelector(".copy").addEventListener("click", () => {
    (navigator.clipboard ? navigator.clipboard.writeText(inviteLink(inv.code)) : Promise.reject())
      .then(() => toast("Link copied."), () => prompt("Copy this link:", inviteLink(inv.code)));
  });
  openModal(box);
}

/* The page a new manager lands on from the link. Not signed in yet. */
function renderJoin(root, code) {
  document.body.classList.add("signed-out");
  const outer = h('<div class="login-wrap"><div class="login-card card"></div></div>');
  outer.insertBefore(loginHero(), outer.firstChild);
  const card = outer.querySelector(".login-card");
  card.appendChild(h('<div class="login-brand"><img src="logo.svg" alt="" width="64" height="64"><div><div class="lb-name">PG Manager</div>' +
    '<div class="lb-tag">Rent, rooms and tenants in one place</div></div></div>'));
  const body = h('<div><p class="sub">Checking your link…</p></div>');
  card.appendChild(body);
  root.appendChild(outer);
  const toLogin = () => { location.hash = ""; render(); };

  api.inviteInfo(code).catch(() => null).then((info) => {
    body.innerHTML = "";
    if (!info || !info.valid) {
      const why = !info ? "This link is not valid." : info.reason === "used" ? "This link was already used." :
        info.reason === "cancelled" ? "The owner cancelled this link." : "This link has expired.";
      body.appendChild(h('<div><h2>Link not working</h2><p class="sub">' + esc(why) + " Ask the PG owner to send a new one.</p></div>"));
      const b = h('<button class="btn">I already have a login</button>'); b.addEventListener("click", toLogin); body.appendChild(b);
      return;
    }
    body.appendChild(h("<div><h2>Hi " + esc(info.name) + "</h2><p class=\"sub\">You have been added as manager of <b>" +
      esc((info.pgNames || []).join(", ")) + "</b>. Make your login once — you will use it every time.</p></div>"));
    const form = h('<form class="formgrid login-pane">' +
      '<div class="field"><label>Your email</label><input type="email" name="email" required autocomplete="email"></div>' +
      '<div class="field"><label>Choose a password <small>at least 8 letters or numbers</small></label><input type="password" name="pw" required autocomplete="new-password"></div>' +
      '<div class="field"><label>Same password again</label><input type="password" name="pw2" required autocomplete="new-password"></div>' +
      '<p class="warntext" hidden></p><button type="submit" class="btn primary">Make my login</button></form>');
    const err = form.querySelector(".warntext");
    const say = (m) => { err.textContent = m; err.hidden = !m; };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const email = form.email.value.trim(), pw = form.pw.value;
      if (pw.length < 8) return say("Password must be at least 8 letters or numbers.");
      if (pw !== form.pw2.value) return say("The two passwords are not the same.");
      say("");
      const btn = form.querySelector("button"); btn.disabled = true; btn.textContent = "Making your login…";
      api.joinWithInvite(code, email, pw).then(() => bootAuthenticated()).catch((e2) => {
        btn.disabled = false; btn.textContent = "Make my login";
        const m = e2.message || "";
        say(/already registered|already exists/i.test(m) ? "This email already has a login. Use another email, or sign in." :
          /rate limit/i.test(m) ? "Too many sign-ups just now. Please try again in an hour." :
          /email.*invalid|invalid.*email/i.test(m) ? "That email does not look right." : "Could not make the login: " + m);
      });
    });
    body.appendChild(form);
    const b = h('<button class="btn ghost" style="margin-top:8px">I already have a login</button>'); b.addEventListener("click", toLogin); body.appendChild(b);
  });
}
