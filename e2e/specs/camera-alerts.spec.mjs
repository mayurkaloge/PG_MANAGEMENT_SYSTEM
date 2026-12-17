/* camera-alerts.spec — OD-5 owner settings card over the REAL twin stack:
   the card renders from the property's alert_rules row (seeded by the test
   itself — the twin seeder ships no rule row), the save PATCHes alert_rules
   through the app's own api helper, and the table's audit trigger records
   the change with the owner's identity. The twin keeps WhatsApp sends inert
   (WHATSAPP_ALERT_TEMPLATES_APPROVED=false ALWAYS) — this spec asserts the
   settings surface and the audited row, never a send. The manager persona
   must not see the card (the settings route is owner-only). */
"use strict";

import { test, expect } from "../harness/measure.mjs";
import { loginStaff } from "../harness/login.mjs";
import { goSection, sectionLabels } from "../harness/nav.mjs";

test.describe.configure({ mode: "serial" });

async function openSettings(page) {
  await goSection(page, "settings");
  await page.locator("#camAlertBody").waitFor();
}

test("owner sees the Camera alerts card with the rule row the test seeds", async ({ page, tw, api, flow }) => {
  flow.start("owner camera-alerts card renders seeded rule");
  await loginStaff(page, tw, "owner");

  /* the twin seeder ships no alert_rules row — create this test's own.
     The twin DB persists across the three viewport projects in one run
     (the attendance spec's precedent): drop any row from a previous
     project first so the precondition holds every time. */
  await api.del("alert_rules", { property_id: "eq." + tw.property.id });
  const rule = await api.insert("alert_rules", {
    property_id: tw.property.id,
    stranger_after_hours_enabled: false,
    quiet_start: "22:00",
    quiet_end: "06:00",
  });
  expect(rule.ok, "seed rule row: " + JSON.stringify(rule.data)).toBe(true);

  await openSettings(page);
  await expect(page.locator("#camAlertBody")).toContainText("quiet hours");
  await expect(page.locator("#camStranger")).not.toBeChecked();
  await expect(page.locator("#camQuietStart")).toHaveValue("22:00");
  await expect(page.locator("#camQuietEnd")).toHaveValue("06:00");
  flow.step("card renders toggle off + seeded quiet hours 22:00–06:00");
  await flow.finish();
});

test("owner toggles the alert, edits quiet hours, saves — the row and its audit entry land", async ({ page, tw, api, flow }) => {
  flow.start("owner camera-alerts save writes alert_rules + audit");
  await loginStaff(page, tw, "owner");
  await openSettings(page);

  await page.locator("#camStranger").check();
  await page.locator("#camQuietStart").fill("23:00");
  await page.locator("#camQuietEnd").fill("05:30");
  await page.locator("#camSave").click();
  await expect(page.locator("#toast")).toContainText("Camera alerts saved");
  flow.step("toggle on, quiet hours 23:00–05:30, saved");

  /* the row, through the twin gateway (service role = raw row state) */
  const rows = await api.select("alert_rules", { property_id: "eq." + tw.property.id });
  expect(rows.data.length, "exactly one rule row for the property").toBe(1);
  expect(rows.data[0].stranger_after_hours_enabled).toBe(true);
  expect(rows.data[0].quiet_start).toMatch(/^23:00/);
  expect(rows.data[0].quiet_end).toMatch(/^05:30/);

  /* the audit trigger (00010) recorded the change with the actor */
  const audit = await api.select("audit", { entity: "eq.alert_rules" });
  expect(audit.data.length, "an audit row exists for alert_rules").toBeGreaterThanOrEqual(1);
  const mine = audit.data.find((a) => a.actor === tw.personas.owner.userId);
  expect(mine, "the audit row names the owner as the actor").toBeTruthy();
  flow.step("alert_rules PATCHed; audit row carries the owner's identity");
  await flow.finish();
});

test("the manager never sees the Camera alerts card — settings is owner-only", async ({ page, tw, flow }) => {
  flow.start("manager has no camera-alerts surface");
  await loginStaff(page, tw, "manager");
  /* the nav itself must not offer settings to a manager */
  expect((await sectionLabels(page)).join(" ")).not.toMatch(/Settings/);
  /* and a deep link is refused by the UI guard */
  await page.goto("/#/settings");
  await expect(page.locator("#view")).toContainText(/not permitted|owner-only/i);
  flow.step("manager: no settings tab, deep link refused");
  await flow.finish();
});
