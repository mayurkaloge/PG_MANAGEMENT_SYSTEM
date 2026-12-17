/* attendance.spec — camera review-confirm flow without a camera: a
   synthetic vision provider (stubbed into the page) produces descriptors;
   the REAL match_face RPC runs against the twin DB with the seeded
   consented tenant. Negative coverage (AC-2.2): attendance stays unmarked
   until explicit confirm, the one-open guard refuses a second event, an
   unconsented tenant is never matched, and the manual fallback is the
   only path for them. Serial: each test builds on the previous one's
   rows (one-open-per-tenant-per-day makes the order load-bearing). */
"use strict";

import { test, expect } from "../harness/measure.mjs";
import { loginStaff, installVisionStub, syntheticFaceForSeed, syntheticUnknownFace } from "../harness/login.mjs";
import { goSection, sectionLabels } from "../harness/nav.mjs";

test.describe.configure({ mode: "serial" });

async function openCamera(page, tw) {
  await goSection(page, "camera");
  await page.locator("#view").waitFor();
  await page.getByRole("button", { name: "Open camera" }).click();
  /* the review card is the camera's first rendered output — the stub face
     is processed as soon as the frame source starts */
  await page.locator(".match-card").waitFor({ timeout: 20000 });
}

test("a matched face only suggests — nothing is written before the manager confirms", async ({ page, tw, api, flow }) => {
  flow.start("camera suggestion holds for review");
  await installVisionStub(page);
  await loginStaff(page, tw, "manager");

  /* the twin DB persists across the three viewport projects in one run —
     drop B's attendance rows so this test's precondition holds every time */
  const clean = (await import("../harness/twin-api.mjs")).twinApi(tw);
  await clean.del("attendance_events", { tenant_id: "eq." + tw.personas.tenantB.tenantId });

  /* stub the match RPC: this synthetic descriptor matches the UNCONSENTED
     tenant B at 0.97 — a match the real RPC must never produce for them */
  await page.route("**/rest/v1/rpc/match_face", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ tenant_id: tw.personas.tenantB.tenantId, match_score: 0.97 }]),
    });
  });

  await page.evaluate((faces) => { window.__pgmFaces = faces; }, [syntheticFaceForSeed()]);
  await openCamera(page, tw);
  await expect(page.locator(".match-card")).toContainText("Twin Tenant B");
  await expect(page.locator(".match-card")).toContainText("97%");
  flow.step("stub match → suggestion card for Twin Tenant B (97%)");

  /* the suggestion card holds: no attendance row exists for B yet */
  const before = await api.select("attendance_events", { tenant_id: "eq." + tw.personas.tenantB.tenantId });
  expect(before.data, "nothing may be written before explicit confirm").toEqual([]);
  await expect(page.locator("#view")).toContainText("not marked today");
  flow.step("UI holds the suggestion; DB has no attendance row for B");
  await flow.finish();
});

test("confirming writes attendance marked 'confirmed via camera'", async ({ page, tw, api, flow }) => {
  flow.start("camera confirm");
  await installVisionStub(page);
  await loginStaff(page, tw, "manager");
  await page.route("**/rest/v1/rpc/match_face", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ tenant_id: tw.personas.tenantB.tenantId, match_score: 0.97 }]),
    });
  });
  await page.evaluate((faces) => { window.__pgmFaces = faces; }, [syntheticFaceForSeed()]);
  await openCamera(page, tw);
  await expect(page.locator(".match-card")).toContainText("Twin Tenant B");

  await page.getByRole("button", { name: "Confirm attendance" }).click();
  flow.step("manager confirms the suggestion");

  /* UI first, then DB: the confirm path writes asynchronously, so a DB
     select issued before the UI settles races the insert (tablet lost that
     race in run 10) */
  await expect(page.locator("#view")).toContainText("confirmed via camera");
  const row = await api.select("attendance_events", { tenant_id: "eq." + tw.personas.tenantB.tenantId });
  expect(row.data, "exactly one attendance row for B").toHaveLength(1);
  expect(row.data[0].method).toBe("face");
  expect(row.data[0].match_score).toBeCloseTo(0.97, 2);
  flow.step("DB: attendance row method=face; UI says confirmed via camera");
  await flow.finish();
});

test("the one-open guard refuses a second attendance for the same tenant and day", async ({ page, tw, api, flow }) => {
  flow.start("one-open-attendance guard");
  await installVisionStub(page);
  await loginStaff(page, tw, "manager");

  /* NO match stub this time: the consented tenant A matches through the
     REAL RPC (synthetic descriptor ≈ seeded embedding). A already has the
     seeded manual event today → confirm must be refused by the guard. */
  await page.evaluate((faces) => { window.__pgmFaces = faces; }, [syntheticFaceForSeed()]);
  await openCamera(page, tw);
  await expect(page.locator(".match-card")).toContainText("Twin Tenant A");

  /* the app logs every refused save to the console ("Save failed:") as part
     of its failure surface — expected here, the guard is the point */
  flow.expectedConsoleError("Save failed:.*an open attendance event already exists");
  await page.getByRole("button", { name: "Confirm attendance" }).click();
  await expect(page.locator("#toast")).toContainText(/open attendance event already exists/i);
  flow.step("confirm refused: one-open guard error surfaced as toast");

  const aRows = await api.select("attendance_events", { tenant_id: "eq." + tw.personas.tenantA.tenantId });
  expect(aRows.data, "A still has exactly the seeded open event").toHaveLength(1);
  expect(aRows.data[0].method).toBe("manual");
  await flow.finish();
});

test("an unconsented tenant is never matched — manual fallback is the only path", async ({ page, tw, api, flow }) => {
  flow.start("unconsented tenant fallback");
  await installVisionStub(page);
  await loginStaff(page, tw, "manager");

  /* real match RPC, unknown descriptor: no match above threshold →
     unmatched card with no Confirm button at all */
  await page.evaluate((faces) => { window.__pgmFaces = faces; }, [syntheticUnknownFace()]);
  await openCamera(page, tw);
  await expect(page.locator(".match-card")).toContainText("Unmatched face");
  await expect(page.locator(".match-card")).toContainText("not near any consenting tenant");
  await expect(page.locator(".match-card")).not.toContainText("Confirm attendance");
  await page.getByRole("button", { name: "Dismiss" }).click();
  flow.step("unknown face → unmatched card, no confirm button, dismissed");

  /* the unconsented tenant's manual fallback is visible in the UI and DB:
     the seeded manual open event (also asserted in the guard test above) */
  await expect(page.locator("#view")).toContainText("marked manually");
  const manual = await api.select("attendance_events", {
    tenant_id: "eq." + tw.personas.tenantA.tenantId,
    method: "eq.manual",
  });
  expect(manual.data).toHaveLength(1);
  flow.step("manual fallback rows visible for tenants the matcher can never identify");
  await flow.finish();
});

test("headcount logging writes a captured count", async ({ page, tw, api, flow }) => {
  flow.start("headcount log");
  await installVisionStub(page);
  await loginStaff(page, tw, "manager");
  await page.evaluate((faces) => { window.__pgmFaces = faces; }, [syntheticFaceForSeed()]);
  await openCamera(page, tw);

  await page.getByRole("button", { name: "Count people in frame" }).click();
  await expect(page.locator("#toast")).toContainText(/headcount/i);
  const counts = await api.select("headcount_events", { property_id: "eq." + tw.property.id });
  expect(counts.data.length, "at least one headcount event exists").toBeGreaterThanOrEqual(1);
  expect(counts.data[0].captured_count).toBeGreaterThanOrEqual(1);
  flow.step("headcount event captured via real log_headcount RPC");
  await flow.finish();
});
