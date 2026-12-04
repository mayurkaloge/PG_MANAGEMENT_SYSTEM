/* auth.spec — all three personas: sign in through the app's own UI, the
   correct role dashboard renders, a foreign-role deep link is refused by
   the UI guard, and a cross-role write is denied at the database (RLS is
   the enforcement point — asserted from the persona's own session).
   Negative coverage (AC-2.2): wrong password, deep-link refusal, RLS
   write denial, owner-only RPC denial. */
"use strict";

import { test, expect } from "../harness/measure.mjs";
import { loginStaff, loginTenant } from "../harness/login.mjs";
import * as ux from "../harness/ux.mjs";

test.describe.configure({ mode: "serial" });

test("shell load meets the budget and the login screen renders", async ({ page, tw, flow }) => {
  flow.start("login shell load");
  const t0 = Date.now();
  await page.goto("/");
  await page.locator('input[name="email"]').waitFor();
  const shellMs = Date.now() - t0;
  flow.perf.shellLoadMs = shellMs;
  flow.step("open PWA shell → login form");
  expect(
    shellMs,
    `shell load ${shellMs}ms exceeds budget ${tw.budgets.shellLoadMs}ms`
  ).toBeLessThanOrEqual(tw.budgets.shellLoadMs);
  await expect(page.locator(".login-pane h2, .login-pane h1, .login-title, .login-pane").first()).toBeVisible();

  /* a11y probe (finding): does focus land in the first field? */
  const focus = await ux.focusOnFirstField(page);
  if (!focus.ok) flow.finding("focus-first-field", "focus is on: " + focus.active);

  /* SW-activated repeat load must meet the tighter budget */
  await page.evaluate(() => navigator.serviceWorker.ready);
  const t1 = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('input[name="email"]').waitFor();
  const repeatMs = Date.now() - t1;
  flow.perf.swRepeatLoadMs = repeatMs;
  flow.step("repeat load with service worker active");
  expect(
    repeatMs,
    `SW repeat load ${repeatMs}ms exceeds budget ${tw.budgets.repeatLoadMs}ms`
  ).toBeLessThanOrEqual(tw.budgets.repeatLoadMs);

  await flow.finish();
});

test("a wrong password is refused without leaking whether the account exists", async ({ page, tw, flow }) => {
  flow.start("bad-password refusal");
  await page.goto("/");
  await page.fill('input[name="email"]', tw.personas.manager.email);
  await page.fill('input[name="password"]', "definitely-not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".form-err")).toContainText(/invalid/i);
  await expect(page).not.toHaveURL(/#\/dash/);
  flow.step("wrong password → inline error, no navigation");
  await flow.finish();
});

test("owner signs in to the money-first dashboard", async ({ page, tw, flow }) => {
  flow.start("owner sign-in and dashboard");
  await loginStaff(page, tw, "owner");
  flow.step("owner email/password sign-in");
  await expect(page.locator("#userChip")).toContainText(/owner/i);
  await expect(page.locator("#view")).toContainText("Needs attention");
  await expect(page.locator("#view")).toContainText("collected");
  const navLabels = await page.locator("#tabs button").allInnerTexts();
  flow.step("role nav: " + navLabels.join(", "));
  expect(navLabels.join(" ")).toMatch(/P & L|Money|Settings/i);
  expect(navLabels.join(" ")).not.toMatch(/Camera/i); // owner nav carries no camera tab
  await flow.finish();
});

test("manager signs in; a foreign-role deep link is refused by the UI guard", async ({ page, tw, flow }) => {
  flow.start("manager sign-in and deep-link guard");
  await loginStaff(page, tw, "manager");
  flow.step("manager email/password sign-in");
  await expect(page.locator("#userChip")).toContainText(/manager/i);
  await expect(page.locator("#view")).toContainText("Today ·");
  const navLabels = await page.locator("#tabs button").allInnerTexts();
  expect(navLabels.join(" ")).toMatch(/Camera/i);
  expect(navLabels.join(" ")).not.toMatch(/P & L/i);

  /* the UI guard, not the router, is the first wall: deep-linking to an
     owner-only route must render the refusal card */
  await page.goto(tw.pwaUrl + "/#/settings");
  await expect(page.locator("#view")).toContainText("Not permitted");
  await page.goto(tw.pwaUrl + "/#/money");
  await expect(page.locator("#view")).toContainText("Not permitted");
  flow.step("deep links to owner-only routes render 'Not permitted'");
  await flow.finish();
});

test("tenant signs in with phone OTP to the tenant dashboard", async ({ page, tw, flow }) => {
  flow.start("tenant OTP sign-in and dashboard");
  /* The tenant bootstrap's ensureMonthRecords tries to CREATE the rent row
     for the tenant's own month; the database (correctly) refuses
     tenant-authored rent writes, and the app's standard failure surface
     logs "Save failed: ..." to the console. That refusal is the RLS design
     working — expected console noise, recorded as a finding, not a budget
     failure. (The wasted write on every fresh tenant sign-in is an app
     finding; fixing it is app work outside this PR.) */
  flow.expectedConsoleError('Save failed:.*row-level security policy for table "rent"');
  await loginTenant(page, tw, "tenantA");
  flow.step("phone + OTP sign-in (code read from twin auth probe)");
  await expect(page.locator("#userChip")).toContainText(/tenant/i);
  /* the greeting renders the tenant's first name only — seed name "Twin Tenant A" */
  await expect(page.getByRole("heading", { name: "Hi, Twin", exact: true })).toBeVisible();
  const navLabels = await page.locator("#tabs button").allInnerTexts();
  flow.step("tenant nav: " + navLabels.join(", "));
  expect(navLabels.join(" ")).not.toMatch(/Camera|P & L|Settings|Tenants|Complaints/i);
  await page.goto(tw.pwaUrl + "/#/rent");
  await expect(page.locator("#view")).toContainText("Not permitted");
  flow.step("deep link to staff-only rent view refused");
  await flow.finish();
});

test("cross-role writes are denied at the database (RLS enforcement)", async ({ api, tw, flow }) => {
  flow.start("cross-role RLS denial");
  const tenantToken = await api.tenantToken("tenantA");
  flow.step("tenantA authenticated against twin gateway");

  /* tenant → properties: the gateway's PostgREST-compatible layer refuses
     the INSERT with 403 (RLS with-check violation surfaced as the standard
     PostgREST permission error) — the twin's answer to a with-check
     failure; Supabase may answer 400/403 on the same policy. Assert the
     denial either way, never the specific code. */
  const insertProperty = await api.insert(
    "properties",
    { name: "Rogue Property", address: "should never exist" },
    tenantToken
  );
  expect(
    insertProperty.ok,
    "tenant INSERT into properties must be denied (got " + insertProperty.status + ")"
  ).toBeFalsy();

  /* tenant → another tenant's row: the UPDATE matches zero rows under
     RLS (200 with an empty array — the row is simply not theirs) */
  const crossPatch = await api.patch(
    "tenants",
    { id: "eq." + tw.personas.tenantB.tenantId },
    { status: "checked_out" },
    tenantToken
  );
  expect(crossPatch.status).toBe(200);
  expect(crossPatch.data).toEqual([]);
  const tenantB = await api.select("tenants", { id: "eq." + tw.personas.tenantB.tenantId });
  expect(tenantB.data[0].status).toBe("active"); // untouched

  /* manager → owner-only RPC: the function itself refuses (the owner check
     fires before any row lookup, so a placeholder uuid is safe) */
  const managerToken = await api.staffToken("manager");
  const waive = await api.rpc("approve_waiver", { p_rent_id: "00000000-0000-0000-0000-000000000000", p_approve: true, p_note: "e2e" }, managerToken);
  expect(waive.ok, "manager approve_waiver must fail").toBeFalsy();
  expect(JSON.stringify(waive.data)).toMatch(/owner role/i);

  /* and the rogue row really does not exist (service-role read) */
  const rogue = await api.select("properties", { name: "eq.Rogue Property" });
  expect(rogue.data).toEqual([]);
  flow.step("RLS denied tenant INSERT, scoped tenant UPDATE, owner-only RPC");
  await flow.finish();
});
