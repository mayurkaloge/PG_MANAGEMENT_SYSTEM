/* PG Manager — monthly report.

   One page per month, for the PG picked in the header (or all PGs):
   money, beds, people in and out, electricity and repairs, then the list of
   who still owes. Every number opens the list behind it. It can be sent on
   WhatsApp as a short text, or printed / saved as PDF from the browser. */
"use strict";

Views.report = (root) => {
  const mem = pageMem("report", { month: thisMonth() });
  if (!mem.month) mem.month = thisMonth();
  const wrap = h("<div></div>");
  const mbar = h('<div class="monthbar noprint"><button class="btn mprev" aria-label="Previous month">‹</button>' +
    '<span class="mname"></span><button class="btn mnext" aria-label="Next month">›</button></div>');
  const shift = (d) => { const [y, m] = mem.month.split("-").map(Number); mem.month = monthKey(new Date(y, m - 1 + d, 15)); render(); };
  mbar.querySelector(".mprev").addEventListener("click", () => shift(-1));
  mbar.querySelector(".mnext").addEventListener("click", () => shift(1));
  mbar.querySelector(".mnext").disabled = mem.month >= thisMonth();
  mbar.querySelector(".mname").textContent = fmtMonth(mem.month);
  wrap.appendChild(mbar);

  withScope(() => {
    const mk = mem.month;
    const scopeName = scopeValid() ? displayName("properties", pgScope) : (db.properties.length === 1 ? db.properties[0].name : "All PGs");
    const inMonth = (iso) => iso && String(iso).slice(0, 7) === mk;
    const r = reportNumbers(mk);

    wrap.appendChild(h('<p class="sub reportfor">' + esc(scopeName) + (mk === thisMonth() ? " · month still running" : "") + "</p>"));

    // money
    wrap.appendChild(statStrip([
      { v: fmtINR(r.collected), k: "rent collected", cls: "good", onClick: () => { pageMem("rent", {}).month = mk; goFiltered("rent", "paid"); } },
      { v: fmtINR(r.pending), k: "not paid for " + monthShort(mk), cls: r.pending ? "bad" : "good", onClick: () => { pageMem("rent", {}).month = mk; goFiltered("rent", "unpaid"); } },
      { v: fmtINR(r.older), k: "owed from before", cls: r.older ? "bad" : "good", onClick: () => { pageMem("rent", {}).month = mk; goFiltered("rent", "earlier"); } },
      { v: r.collectPct + "%", k: "of rent collected", cls: r.collectPct >= 90 ? "good" : "warn" },
    ]));

    const row = (k, v) => "<div><span>" + esc(k) + "</span><b>" + v + "</b></div>";
    // beds and people
    wrap.appendChild(h('<div class="card"><h3>Beds and people</h3><div class="kv">' +
      row("Beds filled", r.filled + " of " + r.beds + " (" + r.occPct + "%)") +
      row("Empty beds", '<a class="xlink" href="#/properties">' + r.empty + "</a>") +
      row("Moved in", r.movedIn.length ? r.movedIn.map((t) => tenantLink(t.id)).join(", ") : "—") +
      row("Moved out", r.movedOut.length ? r.movedOut.map((t) => tenantLink(t.id)).join(", ") : "—") +
      row("Leaving next", r.leaving.length ? r.leaving.map((t) => tenantLink(t.id) + ' <span class="mutetext">' + esc(fmtDate(t.leavingOn)) + "</span>").join(", ") : "—") +
      row("New enquiries", String(r.enquiries)) +
      "</div></div>"));

    // money details
    wrap.appendChild(h('<div class="card"><h3>Money</h3><div class="kv">' +
      row("Rent due", fmtINR(r.expected)) +
      row("Collected", fmtINR(r.collected)) +
      row("Discounts given", r.discounts ? fmtINR(r.discounts) : "—") +
      row("Electricity billed", r.elecAmt ? fmtINR(r.elecAmt) + " · " + r.elecUnits + " units" : "—") +
      row("Meter photos", r.meterDone + " of " + r.rooms + " rooms") +
      "</div></div>"));

    // per PG, only when looking at more than one
    if (!scopeValid() && db.properties.length > 1) {
      const t = h('<div class="card"><h3>Each PG</h3><table class="rtable"><thead><tr><th>PG</th><th>Beds</th><th>Collected</th><th>Not paid</th></tr></thead><tbody></tbody></table></div>');
      const tb = t.querySelector("tbody");
      db.properties.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((p) => {
        const real = db;
        let pr;
        pgScope = p.id; // scopedDb reads pgScope
        try { db = scopedDb(real); _occ = null; pr = reportNumbers(mk); } finally { db = real; _occ = null; pgScope = ""; }
        tb.appendChild(h("<tr><td>" + propLink(p.id) + "</td><td>" + pr.filled + "/" + pr.beds + "</td><td>" + fmtINR(pr.collected) + '</td><td class="' + (pr.pending ? "badtext" : "") + '">' + fmtINR(pr.pending) + "</td></tr>"));
      });
      wrap.appendChild(t);
    }

    // repairs
    wrap.appendChild(h('<div class="card"><h3>Repairs</h3><div class="kv">' +
      row("Reported", String(r.repairsNew)) + row("Fixed", String(r.repairsDone)) +
      row("Still open", r.repairsOpen ? '<a class="xlink" href="#/complaints">' + r.repairsOpen + "</a>" : "0") +
      "</div></div>"));

    // who still owes (this month and before)
    const owe = h('<div class="card"><h3>Still to collect (' + r.owers.length + ")</h3></div>");
    if (!r.owers.length) owe.appendChild(h('<div class="empty">✅ Nobody owes rent.</div>'));
    r.owers.forEach((o) => owe.appendChild(h('<div class="kvline">' + tenantLink(o.id) + '<span class="badtext"><b>' + fmtINR(o.amt) + "</b> " + esc(o.months.join(", ")) + "</span></div>")));
    wrap.appendChild(owe);

    // share
    const share = h('<div class="actions noprint" style="display:flex;gap:8px;flex-wrap:wrap;margin:4px 2px 20px"></div>');
    const wa = h('<a class="btn primary" target="_blank" rel="noopener">Send on WhatsApp</a>');
    wa.href = "https://wa.me/?text=" + encodeURIComponent(reportText(mk, scopeName, r));
    const pr = h('<button class="btn">Print / save as PDF</button>');
    pr.addEventListener("click", () => window.print());
    share.appendChild(wa); share.appendChild(pr);
    wrap.appendChild(share);

    function reportNumbers(m) {
      const rows = db.rent.filter((x) => x.month === m);
      const expected = rows.reduce((a, x) => a + rentDue(x), 0);
      const collected = rows.reduce((a, x) => a + (Number(x.paidAmount) || 0), 0);
      const pending = rows.reduce((a, x) => a + Math.max(0, rentBalance(x)), 0);
      const olderRows = db.rent.filter((x) => x.month < m && rentBalance(x) > 0);
      const older = olderRows.reduce((a, x) => a + rentBalance(x), 0);
      const discounts = rows.filter((x) => x.waiverStatus === "approved").reduce((a, x) => a + (Number(x.waiverAmount) || 0), 0);
      const beds = db.beds.length;
      const filled = db.beds.filter((b) => db.tenants.some((t) => t.status === "active" && t.bedId === b.id)).length;
      const reads = db.readings.filter((x) => x.month === m && x.status !== "rejected");
      const billed = reads.filter((x) => x.status === "charged" || x.status === "verified");
      const owersMap = {};
      db.rent.filter((x) => x.month <= m && rentBalance(x) > 0).forEach((x) => {
        const o = owersMap[x.tenantId] || (owersMap[x.tenantId] = { id: x.tenantId, amt: 0, months: [] });
        o.amt += rentBalance(x); o.months.push(monthShort(x.month));
      });
      return {
        expected, collected, pending, older, discounts,
        collectPct: expected ? Math.round((collected / expected) * 100) : 100,
        beds, filled, empty: beds - filled, occPct: beds ? Math.round((filled / beds) * 100) : 0,
        movedIn: db.tenants.filter((t) => inMonth(t.joinedOn)),
        movedOut: db.tenants.filter((t) => t.status === "checked_out" && inMonth(t.checkedOutOn)),
        leaving: db.tenants.filter((t) => t.status === "active" && t.leavingOn).sort((a, b) => a.leavingOn.localeCompare(b.leavingOn)),
        enquiries: db.bookings.filter((b) => inMonth(b.createdAt)).length,
        elecUnits: billed.reduce((a, x) => a + Math.max(0, x.curr - x.prev), 0),
        elecAmt: billed.reduce((a, x) => a + Math.max(0, x.curr - x.prev) * (Number(x.rate) || 0), 0),
        rooms: db.rooms.length, meterDone: new Set(reads.map((x) => x.roomId)).size,
        repairsNew: db.complaints.filter((c) => inMonth(c.openedOn)).length,
        repairsDone: db.complaints.filter((c) => inMonth(c.resolvedOn)).length,
        repairsOpen: db.complaints.filter((c) => c.status !== "resolved").length,
        owers: Object.values(owersMap).sort((a, b) => b.amt - a.amt),
      };
    }
  });
  root.appendChild(wrap);
};

/* Short plain text for WhatsApp */
function reportText(mk, scopeName, r) {
  const L = [
    "*" + fmtMonth(mk) + " report · " + scopeName + "*",
    "Rent collected: " + fmtINR(r.collected) + " of " + fmtINR(r.expected) + " (" + r.collectPct + "%)",
    "Not paid this month: " + fmtINR(r.pending) + (r.older ? " · owed from before: " + fmtINR(r.older) : ""),
    "Beds filled: " + r.filled + "/" + r.beds + " · empty: " + r.empty,
    "Moved in: " + (r.movedIn.map((t) => t.name).join(", ") || "none") + " · moved out: " + (r.movedOut.map((t) => t.name).join(", ") || "none"),
  ];
  if (r.leaving.length) L.push("Leaving: " + r.leaving.map((t) => t.name + " (" + fmtDate(t.leavingOn) + ")").join(", "));
  if (r.elecAmt) L.push("Electricity billed: " + fmtINR(r.elecAmt));
  L.push("Repairs: " + r.repairsNew + " reported, " + r.repairsDone + " fixed, " + r.repairsOpen + " open");
  if (r.owers.length) L.push("Still to collect: " + r.owers.map((o) => displayName("tenants", o.id) + " " + fmtINR(o.amt)).join(", "));
  return L.join("\n");
}
