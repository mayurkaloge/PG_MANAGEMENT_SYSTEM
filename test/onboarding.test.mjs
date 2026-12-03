/* PG Manager V2 — OD-2 Deliverable C tests: first-run onboarding (no browser).
   Covers the spec criteria that are testable without a browser:
     * the guided checklist renders for a zero-data owner and vanishes once
       a property exists (zero-data state only)
     * every checklist step links to a route that exists in routes.js
     * every empty state carries a working CTA (or is a documented read-only
       status line), and no empty-state copy references removed features
   The real rendering is verified visually on the hosted app (agent-browser).
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* browser shims so the classic-script modules load under Node */
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const dashMod = (await import(path.join(ROOT, "dashboards.js"))).default;
assert.ok(dashMod && dashMod.onboardingChecklistHTML, "dashboards.js must export onboardingChecklistHTML");
const { onboardingChecklistHTML } = dashMod;
const routesMod = (await import(path.join(ROOT, "routes.js"))).default;

test("checklist: renders for a zero-data owner with four steps", () => {
  const html = onboardingChecklistHTML({ properties: [] });
  assert.ok(html, "zero-data owner must get a checklist");
  const steps = html.match(/onboarding-step/g) || [];
  assert.equal(steps.length, 4, "checklist has four steps");
  assert.match(html, /Add your first property/);
  assert.match(html, /Move in your tenants/);
  assert.match(html, /rent (&amp;|&) UPI/); // the escaper renders & as &amp;
});

test("checklist: hidden once the account has a property (zero-data only)", () => {
  assert.equal(onboardingChecklistHTML({ properties: [{ id: "p1" }] }), null);
  assert.equal(onboardingChecklistHTML(null), null);
  assert.equal(onboardingChecklistHTML({}), null);
});

test("checklist: every step links to an existing, accessible owner route", () => {
  const html = onboardingChecklistHTML({ properties: [] });
  const routes = [...html.matchAll(/data-route="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(routes.length >= 4);
  for (const r of routes) {
    assert.ok(routesMod.ROUTE_ROLES[r], "checklist links to unknown route: " + r);
    assert.equal(routesMod.canAccess("owner", r), true, "owner cannot access " + r);
  }
});

/* Empty-state CTA wiring. app.js renders empty states into string HTML; the
   browser test below asserts the wiring statically: each empty-state block
   either contains a <button CTA or belongs to a read-only surface that has
   no add-modal by design (audit history, tenant's own receipts). */
const READ_ONLY_EMPTY = ["No history yet for this record.", "Nothing logged yet."];

test("empty states: every block offers a working CTA or is a read-only status line", () => {
  const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const blocks = [...src.matchAll(/class=\\?"empty[^>]*>([^<]*)/g)].map((m) => m[1].trim());
  assert.ok(blocks.length >= 10, "expected the full set of empty states, found " + blocks.length);
  for (const text of blocks) {
    const isReadOnly = READ_ONLY_EMPTY.some((ro) => text.startsWith(ro));
    if (!isReadOnly) {
      // the block (or its wiring within the same if-block) must add a button
      const idx = src.indexOf(text);
      const window = src.slice(idx, idx + 400);
      assert.ok(window.includes("<button"), "empty state has no CTA: " + text);
    }
  }
});

test("empty states: CTA buttons forward to ids that exist in app.js", () => {
  const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const ctas = [...src.matchAll(/querySelector\("#(emptyAdd\w+)"\)\.addEventListener\("click", \(\) => (?:wrap|body|mb|pb|eb|passCard|expCard)\.querySelector\("#(\w+)"\)/g)];
  assert.ok(ctas.length >= 8, "expected the CTA wiring set, found " + ctas.length);
  for (const [, emptyId, targetId] of ctas) {
    assert.ok(src.includes('id="' + targetId + '"'), emptyId + " forwards to missing #" + targetId);
  }
});

test("empty states: no rendered copy references the removed demo-data loader", () => {
  const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const blocks = [...src.matchAll(/class=\\?"empty[^>]*>([^<]*)/g)].map((m) => m[1].trim());
  for (const text of blocks) {
    assert.ok(!/demo/i.test(text), "empty-state copy references a removed feature: " + text);
  }
});

test("settings: the import section is wired into the view", () => {
  const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  assert.match(src, /Import from V1 backup/);
  assert.match(src, /wireV1ImportSection\(wrap\)/);
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.ok(/<script src="import\.js"><\/script>/.test(html), "index.html must load import.js before app.js");
  const pos = [html.indexOf('import.js'), html.indexOf('app.js')];
  assert.ok(pos[0] < pos[1], "import.js must load before app.js");
});
