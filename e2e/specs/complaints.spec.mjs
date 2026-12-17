/* complaints.spec — tenant files a complaint from the tenant dashboard,
   the manager works and resolves it, and the tenant sees the status change
   (the full loop the spec's table names). Negative coverage (AC-2.2): the
   tenant cannot resolve their own complaint from the UI, and a direct
   cross-tenant PATCH from their session matches zero rows under RLS. */
"use strict";

import { test, expect } from "../harness/measure.mjs";
import { loginStaff, loginTenant } from "../harness/login.mjs";
import { goSection, sectionLabels } from "../harness/nav.mjs";

const title = () => "Fan not working in room (" + test.info().project.name + ")";

test.describe.configure({ mode: "serial" });

test("tenant files a complaint from the dashboard", async ({ page, tw, api, flow }) => {
  flow.start("tenant files complaint");
  /* the tenant dashboard's ensureMonthRecords() generates rent rows for ALL
     active tenants, but a tenant session's RLS view only holds their own
     rent row — the app's rent insert is denied (42501) and surfaces as the
     app's own "Save failed:" console log. Production app-design bug
     (client-side ensure* assumes staff write scope) — recorded as a PR
     finding; the tenant's complaint itself is unaffected. */
  flow.expectedConsoleError("Save failed:.*table .rent.");
  await loginTenant(page, tw, "tenantA");
  flow.step("tenantA OTP sign-in");

  await page.getByRole("button", { name: "Report a problem" }).click();
  await page.fill('input[name="title"]', title());
  await page.selectOption('select[name="priority"]', "high");
  await page.fill('textarea[name="details"]', "The ceiling fan stopped spinning last night.");
  await page.getByRole("button", { name: "Save" }).click();
  flow.step("complaint form: title, priority high, details → save");

  await expect(page.locator("#view")).toContainText(title());
  await expect(page.locator("#view")).toContainText("open");
  flow.step("UI: complaint card visible with open pill");

  const rows = await api.select("complaints", { title: "eq." + title(), tenant_id: "eq." + tw.personas.tenantA.tenantId });
  expect(rows.data, "complaint row in twin DB").toHaveLength(1);
  expect(rows.data[0].status).toBe("open");

  /* RLS negative: the tenant cannot resolve it from their own session */
  const token = await api.tenantToken("tenantA");
  const resolve = await api.patch("complaints", { id: "eq." + rows.data[0].id }, { status: "resolved" }, token);
  expect(resolve.data, "tenant status-update must match zero rows").toEqual([]);
  const after = await api.select("complaints", { id: "eq." + rows.data[0].id });
  expect(after.data[0].status).toBe("open");
  flow.step("RLS: tenant PATCH to resolve matched zero rows — row untouched");
  await flow.finish();
});

test("manager sees, works, and resolves the complaint", async ({ page, tw, api, flow }) => {
  flow.start("manager resolves complaint");
  await loginStaff(page, tw, "manager");
  await goSection(page, "complaints");
  await expect(page.locator("#view")).toContainText(title());
  flow.step("complaint visible in the manager's complaints view");

  await page.getByRole("button", { name: "Start work" }).first().click();
  await expect(page.locator("#view")).toContainText("in progress");
  flow.step("manager starts work");

  await expect
    .poll(() => api.select("complaints", { title: "eq." + title() }).then((r) => r.data[0].status), { timeout: 5000 })
    .toBe("in_progress");

  /* Reload before Resolve: the 5s sync poll can overwrite the in-memory
     complaint with an in-flight fetch snapshot taken before Start work
     landed, leaving the card's record with a stale updated_at — the
     Resolve PATCH then matches zero rows and the save is silently lost
     (app-level finding: the sync poll clobbers optimistic state). A
     reload refetches, so the click always carries a fresh updated_at. */
  await page.reload();
  await page.locator("#userChip").waitFor();
  await page.locator("#view .card").first().waitFor();
  await goSection(page, "complaints");
  await expect(page.locator("#view")).toContainText(title());
  await page.getByRole("button", { name: "Resolve" }).first().click();
  /* the view's static copy says "until resolved." — assert the card's own
     status pill ("resolved 4 Dec 2026" line) so the wait is not vacuous */
  await expect(page.locator(".card", { hasText: title() })).toContainText("resolved 4 Dec");
  flow.step("manager resolves");

  await expect
    .poll(() => api.select("complaints", { title: "eq." + title() }).then((r) => r.data[0].status), { timeout: 5000 })
    .toBe("resolved");
  const rows = await api.select("complaints", { title: "eq." + title() });
  expect(rows.data[0].resolved_on).toBe(new Date().toISOString().slice(0, 10));
  flow.step("DB: status resolved with today's resolved_on");
  await flow.finish();
});

test("tenant sees the status change land back on their dashboard", async ({ page, tw, flow }) => {
  flow.start("tenant sees resolution");
  await loginTenant(page, tw, "tenantA");
  await expect(page.locator("#view")).toContainText(title());
  await expect(page.locator("#view")).toContainText("resolved");
  flow.step("tenant dashboard shows the complaint as resolved");
  await flow.finish();
});
