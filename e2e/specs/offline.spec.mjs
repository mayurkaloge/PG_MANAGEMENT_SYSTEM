/* offline.spec — the offline write-queue, the spec's most behavior-dense
   flow: go offline mid-session, write through the queue, see the optimistic
   UI state, reconnect, and watch the replay land the row and drain the
   queue (AC-2.3's exact chain). Second test: a queued write that lost a
   race on updated_at must be dropped with a visible conflict — never
   applied silently. The console-error budget is tagged with the app's own
   intentional offline-path logs (poll/save failures) so "zero unexpected
   errors" stays a real check instead of being switched off. */
"use strict";

import { test, expect } from "../harness/measure.mjs";
import { loginStaff } from "../harness/login.mjs";

test.describe.configure({ mode: "serial" });

/* one run drives the three viewport projects serially against the same
   twin DB — rows persist between projects, so every created row carries
   the project name */
const proj = () => test.info().project.name;
const offlineTitle = () => "Offline pipe burst (" + proj() + ")";

const OFFLINE_NOISE = "live sync poll failed|Save failed|Refresh failed";

test("a write made offline queues, shows optimistic state, then lands on reconnect", async ({ page, tw, api, flow }) => {
  flow.start("offline queue and replay");
  flow.expectedConsoleError(OFFLINE_NOISE);
  await loginStaff(page, tw, "manager");
  flow.step("manager sign-in (online)");

  /* baseline: the row does not exist yet */
  const before = await api.select("complaints", { title: "eq." + offlineTitle() });
  expect(before.data).toEqual([]);

  await page.context().setOffline(true);
  await page.locator('#tabs button[data-tab="complaints"]').click();
  await page.getByRole("button", { name: "Log complaint" }).click();
  await page.fill('input[name="title"]', offlineTitle());
  /* attach the complaint to tenant A: the live complaints_select policy only
     shows managers complaints tied to a managed tenant (manages_tenant), so
     an unattached one would land but stay invisible to the manager UI —
     recorded as a production RLS finding in the PR */
  await page.selectOption('select[name="tenantId"]', tw.personas.tenantA.tenantId);
  await page.selectOption('select[name="priority"]', "high");
  await page.fill('textarea[name="details"]', "Written while offline — must replay.");
  await page.getByRole("button", { name: "Save" }).click();
  flow.step("offline: complaint submitted through the write queue");

  /* optimistic UI state: offline banner + queued-write toast, and the
     write sitting in localStorage — while the twin DB still has nothing */
  await expect(page.locator("#toast")).toContainText(/offline|retry/i);
  /* the connbanner is driven by the 5s sync poll's first failure — up to
     ~10s after the context goes offline (measured: visible by t=12s) */
  await page.locator("#connbanner").waitFor({ state: "visible", timeout: 25000 });
  await expect(page.locator("#connbanner")).toContainText(/Connection trouble/i);
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem("pgm-write-queue-v1") || "[]"));
  expect(queued, "the write must sit in the queue").toHaveLength(1);
  expect(queued[0].collection).toBe("complaints");
  const landedEarly = await api.select("complaints", { title: "eq." + offlineTitle() });
  expect(landedEarly.data, "no row may reach the DB while offline").toEqual([]);
  flow.step("UI: offline banner + queue toast; DB provably has no row yet");

  /* reconnect: replay must land the row; the replay time is a budget */
  const t0 = Date.now();
  await page.context().setOffline(false);
  let landed = null;
  while (Date.now() - t0 < 8000) {
    const rows = await api.select("complaints", { title: "eq." + offlineTitle() });
    if (rows.data.length) { landed = rows.data; break; }
    await page.waitForTimeout(100);
  }
  const replayMs = Date.now() - t0;
  flow.perf.offlineReplayMs = replayMs;
  expect(landed, "queued write must land after reconnect").toHaveLength(1);
  expect(
    replayMs,
    `offline replay took ${replayMs}ms, over budget ${tw.budgets.offlineReplayMs}ms`
  ).toBeLessThanOrEqual(tw.budgets.offlineReplayMs);
  flow.step("reconnect → replay landed the row in " + replayMs + "ms");

  /* queue drained + user-visible confirmation + row on screen.
     Reload before asserting: the replay path writes db but does not
     re-render the open view, and the reconnect refresh's fetch may have
     snapshotted before the row landed — the card only reliably appears
     after a fresh load. A reload also proves the row is served from the
     server, not just resident in the queue's optimistic state. */
  await expect(page.getByText("Queued changes synced.")).toBeVisible({ timeout: 9000 });
  await page.reload();
  await page.locator("#view .card").first().waitFor();
  await page.locator('#tabs button[data-tab="complaints"]').click();
  await expect(page.locator("#view")).toContainText(offlineTitle());
  const drained = await page.evaluate(() => JSON.parse(localStorage.getItem("pgm-write-queue-v1") || "[]"));
  expect(drained, "queue must be empty after replay").toEqual([]);
  flow.step("queue drained; sync toast shown; complaint visible in UI");
  await flow.finish();
});

test("a queued write that lost a race is dropped with a visible conflict, not applied", async ({ page, tw, api, flow }) => {
  flow.start("queue conflict drops the write");
  flow.expectedConsoleError(OFFLINE_NOISE);
  await loginStaff(page, tw, "manager");

  await page.locator('#tabs button[data-tab="tenants"]').click();
  /* Edit the exact tenant the service patch below will race against — the
     list card order is not a stable contract across runs, so anchor on the
     tenant's phone, not `.first()` (a wrong card renames a different row
     and the replay never conflicts). */
  const tenantACard = page.locator(".card", { hasText: "9300000003" });
  await tenantACard.getByRole("button", { name: "Edit" }).click();
  await page.fill('input[name="name"]', "Twin Tenant A Offline Edit");
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "Save" }).click();
  flow.step("offline: queued an update to Twin Tenant A");
  /* the queue write is async — poll instead of a single read (mobile/tablet
     lost this race in run 10; desktop won it, which is why only they passed) */
  await expect
    .poll(
      () => page.evaluate(() => JSON.parse(localStorage.getItem("pgm-write-queue-v1") || "[]")),
      { timeout: 5000 }
    )
    .toHaveLength(1);

  /* the world moved on while we were offline: the same row changed under
     everyone, bumping updated_at (the optimistic-concurrency key) */
  const server = await api.patch(
    "tenants",
    { id: "eq." + tw.personas.tenantA.tenantId },
    { notes: "changed elsewhere during the outage" }
  );
  expect(server.ok).toBeTruthy();
  flow.step("server-side edit bumped updated_at while offline");

  await page.context().setOffline(false);
  await expect(page.getByText("Changed elsewhere")).toBeVisible({ timeout: 10000 });
  const drained = await page.evaluate(() => JSON.parse(localStorage.getItem("pgm-write-queue-v1") || "[]"));
  expect(drained, "the conflicting op must be dropped, not retried forever").toEqual([]);

  const row = await api.select("tenants", { id: "eq." + tw.personas.tenantA.tenantId });
  expect(row.data[0].name).toBe("Twin Tenant A"); // the queued rename was NOT applied
  flow.step("conflict modal shown; queued write dropped; server value stands");
  await flow.finish();
});
