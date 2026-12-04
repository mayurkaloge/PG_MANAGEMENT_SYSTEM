/* OD-4 D3 — the measurement fixture wrapping D2's specs.
   Exports a Playwright `test` (and re-exported expect) extended with:
     tw             — the twin surface (worker-scoped)
     api            — twin REST helpers (worker-scoped)
     consoleErrors  — auto-captured console.error + pageerror texts
     flow           — the scenario recorder: flow.start(name), flow.step(),
                      flow.perf.<key> = ms, flow.ux(...results), and
                      await flow.finish(page) → completion screenshot +
                      hard UX checks + one NDJSON measurement line for the
                      PR3 report generator.
   Failure evidence (trace/screenshot/video) is attached by playwright.config
   (trace/screenshot/video retain-on-failure); this module owns the success
   path evidence and the numbers. */
"use strict";

import { test as base, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTwin } from "./env.mjs";
import { twinApi } from "./twin-api.mjs";
import * as ux from "./ux.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const reportDir = path.join(here, "..", "report");
const artifactsDir = path.join(reportDir, "artifacts");

export const test = base.extend({
  tw: [
    async ({}, use) => {
      await use(loadTwin());
    },
    { scope: "worker" },
  ],

  api: [
    async ({}, use) => {
      await use(twinApi(loadTwin()));
    },
    { scope: "worker" },
  ],

  consoleErrors: [
    async ({ page }, use) => {
      const errors = [];
      const onConsole = (msg) => {
        if (msg.type() !== "error") return;
        /* Chrome logs a network console entry for every non-2xx fetch. The
           suite deliberately triggers those (wrong password → 400, RLS →
           401/403, offline fetch failures) and the app handles them itself;
           script failures surface separately via pageerror and app
           console.error. Tagged "network" so finish() reports rather than
           fails on them. */
        const network = /^Failed to load resource/.test(msg.text());
        errors.push({ kind: network ? "network" : "console", text: msg.text() });
      };
      const onPageError = (err) => errors.push({ kind: "pageerror", text: String(err) });
      page.on("console", onConsole);
      page.on("pageerror", onPageError);
      await use(errors);
    },
    { auto: true },
  ],

  flow: async ({ page, consoleErrors }, use, testInfo) => {
    const tw = loadTwin();
    const state = {
      name: null,
      steps: [],
      perf: {},
      findings: [],
      expectedConsoleErrors: [],
      startedAt: null,
    };

    const flow = {
      start(name) {
        state.name = name;
        state.startedAt = Date.now();
      },
      step(label) {
        state.steps.push(label);
      },
      /* specs write measured numbers here, e.g. flow.perf.shellLoadMs = 412 */
      perf: state.perf,
      /* record a probe result (from harness/ux.mjs) as a non-fatal finding */
      finding(kind, detail) {
        state.findings.push({ kind, detail });
      },
      /* the offline spec tags its own intentional offline-path errors so the
         zero-error budget stays honest instead of disabled */
      expectedConsoleError(pattern) {
        state.expectedConsoleErrors.push(pattern);
      },
      async finish(pageArg) {
        const p = pageArg || page;

        /* hard check: no horizontal scroll at this viewport, on whatever
           main view the flow ended on */
        const scroll = await ux.horizontalScroll(p);
        if (!scroll.ok) {
          throw new Error(
            `UX budget: horizontal scroll at ${testInfo.project.name} (${scroll.scrollWidth}px > ${scroll.clientWidth}px viewport)`
          );
        }

        /* finding (not fatal): 44px tap targets on the primary nav. The
           app's current nav renders ~34px-high buttons on touch viewports
           — a real usability gap, but one the E2E suite reports rather
           than blocks on (same treatment as contrast; fixing it is an app
           change outside this PR's scope). */
        if (p.viewportSize().width <= 500) {
          const taps = await ux.navTapTargets(p, tw.budgets.minTapTargetPx);
          if (!taps.ok) {
            const bad = taps.buttons.filter((b) => !b.ok).map((b) => `${b.label} ${b.width}x${b.height}`);
            flow.finding(
              "nav-tap-targets",
              `nav tap targets below ${taps.minPx}px on mobile: ${bad.join(", ")}`
            );
          }
        }

        /* hard check: zero unexpected console/page errors. Network log
           entries (browser non-2xx fetch notices) are reported as findings
           — they are expected side effects of negative scenarios, not
           script failures. */
        const unexpected = consoleErrors.filter(
          (e) => e.kind !== "network" && !state.expectedConsoleErrors.some((re) => new RegExp(re).test(e.text))
        );
        const networkCount = consoleErrors.filter((e) => e.kind === "network").length;
        if (networkCount) state.findings.push({ kind: "network-4xx", detail: networkCount + " browser network log entr(ies) from intentional non-2xx responses" });
        if (unexpected.length > 0) {
          throw new Error(
            `error budget: ${unexpected.length} unexpected console/page error(s): ` +
              unexpected.map((e) => `${e.kind}: ${e.text.slice(0, 200)}`).join(" | ")
          );
        }

        /* a11y probes → findings, never fatal (see ux.mjs header) */
        const a11y = await ux.a11yFindings(p);
        for (const f of a11y) flow.finding(f.kind, f.detail);

        /* success evidence: one completion screenshot per flow */
        fs.mkdirSync(artifactsDir, { recursive: true });
        const slug = (testInfo.project.name + "-" + testInfo.title)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");
        const shot = path.join(artifactsDir, slug + ".png");
        try {
          await p.screenshot({ path: shot, fullPage: true });
        } catch (err) {
          flow.finding("screenshot", "completion screenshot failed: " + err.message);
        }

        /* one NDJSON line per finished flow — the report generator's input */
        const record = {
          project: testInfo.project.name,
          spec: path.basename(testInfo.file),
          title: testInfo.title,
          flow: state.name || testInfo.title,
          durationMs: state.startedAt ? Date.now() - state.startedAt : null,
          steps: state.steps,
          perf: state.perf,
          budgets: tw.budgets,
          consoleErrorCount: consoleErrors.length,
          unexpectedConsoleErrorCount: unexpected.length,
          ux: { horizontalScroll: scroll },
          a11yFindings: state.findings,
          screenshot: path.relative(reportDir, shot),
        };
        fs.appendFileSync(path.join(reportDir, "measurements.ndjson"), JSON.stringify(record) + "\n");
        return record;
      },
    };

    await use(flow);
  },
});

export { expect };
