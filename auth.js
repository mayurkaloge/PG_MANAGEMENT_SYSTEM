/* PG Manager V2 — D2: sign-in gate.
   The MVP's tenant portal was reached by picking a name from a list — screens,
   not accounts. Every person now signs in: owner/manager with email+password
   (invited by the owner), tenants with an OTP to their phone — the same number
   that later attributes their WhatsApp messages (D3). The profile row decides
   the role; the database's RLS decides the reach. */
"use strict";

function signOutAndReload() {
  api.signOut().catch((err) => console.error("sign-out failed:", err)).finally(() => {
    setSignedIn(false);
    location.hash = "";
    render();
  });
}

/* ---------- login screen ---------- */
/* The green side of the sign-in screen: who we are and what the app does.
   A laptop shows it as the left half; a phone, as a band above the card. */
function loginHero() {
  return h('<section class="login-hero" aria-label="About PG Manager">' +
    '<div class="lh-brand"><img src="logo.svg" alt="" width="56" height="56"><span>PG Manager</span></div>' +
    '<div class="lh-body"><h1 class="lh-title">Your PGs run right,<br>even when you are not there.</h1>' +
    '<p class="lh-sub">Every rupee, bed and meter reading is recorded with who did it and when.</p>' +
    '<ul class="lh-points">' +
    '<li><span class="lp-i" aria-hidden="true">₹</span><span class="lp-t"><b>Rent comes straight to you</b><span>UPI to the owner, a receipt for every payment, late payers listed for you.</span></span></li>' +
    '<li><span class="lp-i" aria-hidden="true">🔒</span><span class="lp-t"><b>No silent edits</b><span>Every change keeps who and when. Nobody can erase the history, not even a manager.</span></span></li>' +
    '<li><span class="lp-i" aria-hidden="true">📷</span><span class="lp-t"><b>Meter readings with photo proof</b><span>Taken in the room, approved only by you.</span></span></li>' +
    '<li><span class="lp-i" aria-hidden="true">🛡️</span><span class="lp-t"><b>Managers work, you stay in control</b><span>Give each manager their PGs. Switch off access in one tap.</span></span></li>' +
    "</ul></div>" +
    '<p class="lh-foot">Real Aadhaar check by QR · Works on any phone · Keeps working when the internet drops</p>' +
    "</section>");
}
function renderLogin(root, notice) {
  document.body.classList.add("signed-out");
  const join = (location.hash || "").match(/^#\/join\/([A-Za-z0-9]+)/);
  if (join && !notice) return renderJoin(root, join[1]);
  const outer = h('<div class="login-wrap"><div class="login-card card"></div></div>');
  outer.insertBefore(loginHero(), outer.firstChild);
  const wrap = outer.querySelector(".login-card"); // everything goes inside the one card
  wrap.appendChild(h('<div class="login-brand"><img src="logo.svg" alt="" width="64" height="64"><div><div class="lb-name">PG Manager</div>' +
    '<div class="lb-tag">Rent, rooms and tenants in one place</div></div></div>'));
  wrap.appendChild(h('<div class="login-head"><h2>Welcome back</h2><p>Sign in to see your PGs.</p></div>'));
  if (notice) wrap.appendChild(h('<div class="login-notice">' + esc(notice) + "</div>"));
  if (!pgmConfigured()) {
    wrap.appendChild(h(
      '<div class="login-notice">This app is not configured yet. Point <code>config.js</code> at your Supabase project ' +
      '(URL + anon key), or run the development stub server from <code>dev/</code>.</div>'
    ));
  }

  const tabsBar = h('<div class="login-tabs"></div>');
  const staffBtn = h('<button class="btn active">Staff</button>');
  const tenantBtn = h('<button class="btn">Tenant</button>');
  tabsBar.appendChild(staffBtn);
  tabsBar.appendChild(tenantBtn);
  wrap.appendChild(tabsBar);

  const staffPane = h('<form class="formgrid login-pane"></form>');
  staffPane.appendChild(h('<div class="field"><label>Email</label><input type="email" name="email" required></div>'));
  staffPane.appendChild(h('<div class="field"><label>Password</label><input type="password" name="password" required></div>'));
  const staffGo = h('<button type="submit" class="btn primary">Sign in</button>');
  staffPane.appendChild(staffGo);
  wrap.appendChild(staffPane);

  const tenantPane = h('<div class="login-pane" style="display:none"><form class="formgrid"></form></div>');
  const tenantForm = tenantPane.querySelector("form");
  const phoneStep = h(
    '<div class="field"><label>Phone number</label><input type="tel" name="phone" placeholder="9876500013" required>' +
    '<small class="mutetext">We text you a one-time code. Use the number your PG has on file.</small></div>'
  );
  const codeStep = h(
    '<div class="field" style="display:none"><label>One-time code</label><input type="text" name="code" inputmode="numeric" placeholder="123456">' +
    '<small class="mutetext">Sent by SMS.</small></div>'
  );
  const tenantGo = h('<button type="submit" class="btn primary">Send code</button>');
  tenantForm.appendChild(phoneStep);
  tenantForm.appendChild(codeStep);
  tenantForm.appendChild(tenantGo);
  wrap.appendChild(tenantPane);

  const err = h('<p class="form-err" role="alert"></p>');
  wrap.appendChild(err);
  const signOutBar = h('<p class="mutetext" style="margin-top:10px">No account yet? Ask the PG owner to add you.</p>');
  wrap.appendChild(signOutBar);
  root.appendChild(outer);

  let tenantPhone = "";

  staffBtn.addEventListener("click", () => {
    staffBtn.classList.add("active"); tenantBtn.classList.remove("active");
    staffPane.style.display = ""; tenantPane.style.display = "none";
  });
  tenantBtn.addEventListener("click", () => {
    tenantBtn.classList.add("active"); staffBtn.classList.remove("active");
    staffPane.style.display = "none"; tenantPane.style.display = "";
  });

  staffPane.addEventListener("submit", (e) => {
    e.preventDefault();
    err.textContent = "";
    staffGo.disabled = true;
    api.signInPassword(staffPane.email.value, staffPane.password.value)
      .then(() => bootAuthenticated())
      .catch((e2) => { err.textContent = e2.message || "Sign-in failed."; staffGo.disabled = false; });
  });

  tenantForm.addEventListener("submit", (e) => {
    e.preventDefault();
    err.textContent = "";
    tenantGo.disabled = true;
    if (!tenantPhone) {
      tenantPhone = tenantForm.phone.value.replace(/\D/g, "");
      api.signInOtp(tenantPhone).then(() => {
        phoneStep.style.display = "none";
        codeStep.style.display = "";
        tenantGo.textContent = "Sign in";
        tenantGo.disabled = false;
        toast("Code sent to " + tenantPhone);
      }).catch((e2) => {
        tenantPhone = "";
        err.textContent = e2.message || "Could not send the code.";
        tenantGo.disabled = false;
      });
    } else {
      api.verifyOtp(tenantPhone, tenantForm.code.value.replace(/\D/g, ""))
        .then(() => bootAuthenticated())
        .catch((e2) => { err.textContent = e2.message || "That code did not match."; tenantGo.disabled = false; });
    }
  });
}

/* Signed in: load the profile, land the role on its dashboard. A user without
   a profile row (not yet provisioned by the owner) stops here with a reason. */
function bootAuthenticated() {
  return api.fetchProfile().then((profile) => {
    if (!profile) {
      renderLogin(view, "Signed in, but this account has no profile yet. Ask the PG owner to provision it.");
      return;
    }
    if (profile.role === "manager" && profile.active === false) {
      return api.signOut().then(() => renderLogin(view, "The PG owner has switched off your access. Call them if this is a mistake."));
    }
    if (profile.role === "tenant" && !profile.tenantId) {
      return api.signOut().then(() => renderLogin(view, "This account is not linked to any PG yet. Ask the PG owner to add you."));
    }
    setSignedIn(true);
    return loadFromServer().then(() => {
      ensureMonthRecords(thisMonth());
      location.hash = "#/dash";
      currentTab = "dash";
      render();
      startLiveSync();
    });
  }).catch((err) => {
    /* Offline reload (OD-2 Deliverable B): sign-in can work and the workspace
       load can still fail with no network. If a snapshot of this role's store
       exists, render from it under the offline banner instead of locking the
       user out at the login screen. */
    if (api.classifyError && api.classifyError(err) === "offline" && tryOfflineRestore()) return;
    console.error("post-signin bootstrap failed:", err);
    renderLogin(view, "Sign-in worked, but loading your workspace failed: " + (err.message || "unknown error"));
  });
}
