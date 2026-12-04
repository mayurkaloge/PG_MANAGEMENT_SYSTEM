/* OD-4 D2 — Playwright configuration. Three viewports, headless Chromium,
   one worker (the specs share twin state deliberately and assert data the
   previous flow wrote), JSON + HTML reporters for the PR3 report generator.
   The base URL comes from e2e/twin/twin.env — the twin is the only thing
   these tests may ever talk to. Failure evidence: trace + screenshot +
   video are retained on failure (AC-3.3). */
"use strict";

import { defineConfig } from "@playwright/test";
import { loadTwin } from "./harness/env.mjs";

const tw = loadTwin();

export default defineConfig({
  testDir: "./specs",
  globalSetup: "./harness/global-setup.mjs",
  timeout: 45_000,
  expect: { timeout: 8_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [
    ["list"],
    ["json", { outputFile: "report/playwright.json" }],
    ["html", { outputFolder: "report/html", open: "never" }],
  ],
  use: {
    headless: true,
    baseURL: tw.pwaUrl,
    /* Playwright auto-collects these into test-results/ on failure —
       AC-3.3's readable evidence paths. */
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    { name: "mobile", use: { viewport: { width: 390, height: 844 } } },
    { name: "tablet", use: { viewport: { width: 820, height: 1180 } } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
});
