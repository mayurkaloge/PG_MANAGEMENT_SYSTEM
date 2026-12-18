/* OD-4 D3 — usability/UX and a11y probes. Dependency-free on purpose (the
   app's runtime stays clean, and the measurement layer adds nothing the
   report can't render as text). Two severities, and the line between them
   is deliberate:
     * HARD checks — fail the run: performance budgets, zero unexpected
       console/page errors, no horizontal scroll on the main dashboards,
       44px tap targets on the primary nav (the config's minTapTargetPx).
     * FINDINGS — recorded per run and surfaced in the report, but never
       fatal: input-label association, focus landing in the first sign-in
       field, img alt text, and (unprobed) contrast. The spec asks the run
       report to carry "a11y findings sections" (AC-3.2); a probe that
       hard-fails the suite can't be a finding, and contrast is explicitly
       non-fatal. If one of these findings becomes a requirement later it
       moves up a severity — one line here. */
"use strict";

export async function horizontalScroll(page) {
  return page.evaluate(() => {
    const el = document.scrollingElement;
    return {
      ok: el.scrollWidth <= el.clientWidth + 1,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    };
  });
}

export async function navTapTargets(page, minPx) {
  const buttons = await page.evaluate((min) => {
    return [...document.querySelectorAll("#tabs button")].filter((b) => b.offsetParent !== null).map((b) => {
      const r = b.getBoundingClientRect();
      return {
        label: b.textContent.trim(),
        width: Math.round(r.width),
        height: Math.round(r.height),
        ok: r.height >= min && r.width >= min,
      };
    });
  }, minPx);
  return { minPx, buttons, ok: buttons.every((b) => b.ok) };
}

/* One a11y sweep → findings[]. Runs in the page, no external engine. */
export async function a11yFindings(page) {
  return page.evaluate(() => {
    const findings = [];
    for (const img of document.querySelectorAll("img")) {
      if (!img.hasAttribute("alt") || img.getAttribute("alt").trim() === "") {
        findings.push({ kind: "img-alt", detail: "img without alt text: " + (img.getAttribute("src") || "").slice(-60) });
      }
    }
    for (const el of document.querySelectorAll("input:not([type=hidden]), select, textarea")) {
      const id = el.id;
      const labelled =
        (id && document.querySelector('label[for="' + id + '"]')) ||
        el.closest("label") ||
        el.getAttribute("aria-label") ||
        el.getAttribute("aria-labelledby");
      if (!labelled) {
        findings.push({
          kind: "input-label",
          detail: "<" + el.tagName.toLowerCase() + "> " + (el.name || el.type || "") + " has no associated label",
        });
      }
    }
    return findings;
  });
}

/* Does focus land in the first field of the sign-in screen? */
export async function focusOnFirstField(page) {
  return page.evaluate(() => {
    const first = document.querySelector('.login-pane input[name="email"]');
    return { ok: document.activeElement === first, active: document.activeElement ? document.activeElement.tagName + ":" + (document.activeElement.name || "") : "none" };
  });
}
