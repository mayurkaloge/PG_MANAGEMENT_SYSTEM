#!/usr/bin/env node
/* OD-4 D4 — the per-run markdown report generator.
   Inputs (both produced by one `bash e2e/run.sh`, see run.sh step 3):
     e2e/report/playwright.json    — Playwright's JSON reporter output
     e2e/report/measurements.ndjson— one line per finished flow, written by
                                     e2e/harness/measure.mjs flow.finish()
   Output:
     e2e/report/report.md — pass/fail per scenario grouped by quality
     dimension, perf metrics vs the twin's budgets, usability/UX and a11y
     findings, failure evidence links, and a summary verdict line (AC-3.2).
   Dependency-free on purpose; runs even on a red run. Exit code 0 when the
   run it describes was green, 1 when not — run.sh propagates Playwright's
   own exit code and this only backstops a missed failure. */
"use strict";

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)); // e2e/report/
const e2eRoot = path.join(here, "..");
const reportDir = here;

/* ---------------------------------------------------------------- inputs */

function readJson(file) {
  const p = path.join(reportDir, file);
  if (!fs.existsSync(p)) {
    console.error(`generate.mjs: ${file} not found — run "bash e2e/run.sh" first (it produces both inputs)`);
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function readNdjson(file) {
  const p = path.join(reportDir, file);
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

const pw = readJson("playwright.json");
const measurements = readNdjson("measurements.ndjson");

/* ------------------------------------------------------- collect + derive */

function* walkSuites(suites) {
  for (const s of suites || []) {
    if (s.specs?.length) yield s;
    yield* walkSuites(s.suites);
  }
}

/** Flatten to {specFile, specTitle, project, status, durationMs, result, error}. */
function collectScenarios() {
  const out = [];
  for (const suite of walkSuites(pw.suites)) {
    for (const spec of suite.specs) {
      for (const t of spec.tests) {
        const result = t.results[t.results.length - 1] || {};
        out.push({
          specFile: suite.file || spec.file || "?",
          specTitle: spec.title,
          project: t.projectName,
          status: t.status, // expected | unexpected | flaky | skipped
          durationMs: result.duration || 0,
          result,
          error: result.error || (result.errors || [])[0] || null,
        });
      }
    }
  }
  return out;
}

/** Which quality dimension a spec's scenarios report under. */
function dimensionOf(specFile) {
  if (path.basename(specFile) === "offline.spec.mjs") return "User experience (resilience)";
  return "Functional quality";
}

/* Measurement records are keyed by project + test title, exactly what
   measure.mjs writes (project: testInfo.project.name, title: testInfo.title). */
const measureByKey = new Map(measurements.map((m) => [`${m.project}::${m.title}`, m]));

/** perf metric key → budget key in twin/config.json. Unknown metrics have
    no budget and are reported as measured-only. */
const BUDGET_FOR = {
  shellLoadMs: "shellLoadMs",
  swRepeatLoadMs: "repeatLoadMs",
  offlineReplayMs: "offlineReplayMs",
  meterPipelineMs: null,
};

function perfRows() {
  const rows = [];
  for (const m of measurements) {
    for (const [key, value] of Object.entries(m.perf || {})) {
      const budgetKey = BUDGET_FOR[key] ?? null;
      const budget = budgetKey && m.budgets ? m.budgets[budgetKey] : null;
      rows.push({
        flow: m.flow,
        project: m.project,
        key,
        value,
        budget,
        ok: budget == null ? null : value <= budget,
      });
    }
  }
  return rows;
}

const STATUS_ICON = {
  expected: "✅ pass",
  unexpected: "❌ FAIL",
  flaky: "⚠️ flaky",
  skipped: "⏭ skipped",
};

function relFromReport(p) {
  return p ? path.relative(reportDir, p) : null;
}

/* ------------------------------------------------------------- rendering */

const stats = pw.stats || {};
const scenarios = collectScenarios();
const failed = scenarios.filter((s) => s.status === "unexpected" || s.status === "flaky");
const perf = perfRows();
const budgetBreaches = perf.filter((r) => r.ok === false);
const green =
  (stats.unexpected || 0) === 0 &&
  (stats.flaky || 0) === 0 &&
  budgetBreaches.length === 0 &&
  measurements.every((m) => (m.unexpectedConsoleErrorCount || 0) === 0) &&
  (stats.skipped || 0) === 0;

const lines = [];
const push = (s = "") => lines.push(s);

const runStart = stats.startTime ? new Date(stats.startTime).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "unknown";
const projects = (pw.config?.projects || []).map((p) => p.name).join(", ");
const totalMs = stats.duration || scenarios.reduce((s, x) => s + x.durationMs, 0);

push(`# OD-4 E2E run report`);
push("");
push(`**Verdict: ${green ? "✅ ALL GREEN" : "❌ FAILED"}** — ` +
  `${stats.expected || 0}/${scenarios.length} scenarios passed across [${projects}]` +
  `${failed.length ? `; ${failed.length} failed` : ""}` +
  `${budgetBreaches.length ? `; ${budgetBreaches.length} perf budget breach(es)` : "; all perf budgets met"}` +
  `${(stats.skipped || 0) ? `; ${stats.skipped} skipped (skipped-by-design must be zero)` : ", none skipped"}.`);
push("");
push(`Run started ${runStart} · suite wall time ${(totalMs / 1000).toFixed(1)}s · ` +
  `generated by \`e2e/report/generate.mjs\` from \`playwright.json\` + \`measurements.ndjson\`.`);
push("");

/* 1 — pass/fail per scenario, grouped by quality dimension */
push(`## Scenarios by quality dimension`);
push("");
for (const dim of [...new Set(scenarios.map((s) => dimensionOf(s.specFile)))].sort()) {
  push(`### ${dim}`);
  push("");
  push(`| Spec | Scenario | ${projects.split(", ").join(" | ")} | time |`);
  push(`|---|---|${projects.split(",").map(() => "---").join("|")}|---|`);
  /* one row per scenario (specFile + title), with a status cell per project */
  const seen = new Set();
  for (const s of scenarios.filter((x) => dimensionOf(x.specFile) === dim)) {
    const key = s.specFile + "::" + s.specTitle;
    if (seen.has(key)) continue;
    seen.add(key);
    const row = projects
      .split(", ")
      .map((p) => {
        const sc = scenarios.find((x) => x.specFile === s.specFile && x.specTitle === s.specTitle && x.project === p);
        return sc ? STATUS_ICON[sc.status] || sc.status : "—";
      })
      .join(" | ");
    push(`| \`${path.basename(s.specFile)}\` | ${s.specTitle} | ${row} | ${(s.durationMs / 1000).toFixed(2)}s |`);
  }
  push("");
}

/* 2 — performance vs the twin's budgets (config.json is the source of truth) */
push(`## Performance vs budgets`);
push("");
if (perf.length === 0) {
  push(`_No perf measurements recorded (suite did not reach a \`flow.finish()\`)._`);
} else {
  push(`| Flow (viewport) | Metric | Measured | Budget | Status |`);
  push(`|---|---|---|---|---|`);
  for (const r of perf) {
    push(
      `| ${r.flow} (${r.project}) | \`${r.key}\` | ${r.value}ms | ${r.budget == null ? "—" : r.budget + "ms"} | ` +
        (r.ok == null ? "measured" : r.ok ? "✅" : "❌ breach") +
        " |"
    );
  }
}
push("");

/* 3 — usability / UX probes recorded per flow */
push(`## Usability & UX`);
push("");
if (measurements.length === 0) {
  push(`_No flow measurements recorded._`);
} else {
  push(`| Flow (viewport) | Steps | Flow time | No horizontal scroll | Unexpected console/page errors | Findings |`);
  push(`|---|---|---|---|---|---|`);
  for (const m of measurements) {
    const scroll = m.ux?.horizontalScroll;
    const scrollCell = scroll ? (scroll.ok ? `✅ (${scroll.scrollWidth}px ≤ ${scroll.clientWidth}px)` : `❌ ${scroll.scrollWidth}px > ${scroll.clientWidth}px`) : "—";
    const findingKinds = [...new Set((m.a11yFindings || []).map((f) => f.kind))];
    push(
      `| ${m.flow} (${m.project}) | ${m.steps?.length || 0} | ` +
        `${m.durationMs == null ? "—" : (m.durationMs / 1000).toFixed(2) + "s"} | ${scrollCell} | ` +
        `${m.unexpectedConsoleErrorCount || 0} | ${findingKinds.length ? findingKinds.join(", ") : "—"} |`
    );
  }
}
push("");

/* 4 — a11y findings: recorded, never fatal (ux.mjs header documents the split) */
const a11yAll = measurements.flatMap((m) => (m.a11yFindings || []).map((f) => ({ ...f, project: m.project, flow: m.flow })));
push(`## Accessibility findings (non-fatal)`);
push("");
if (a11yAll.length === 0) {
  push(`None recorded this run.`);
} else {
  const byKind = {};
  for (const f of a11yAll) (byKind[f.kind] ||= []).push(f);
  for (const kind of Object.keys(byKind).sort()) {
    const group = byKind[kind];
    push(`- **${kind}** — ${group.length} occurrence(s)`);
    for (const d of [...new Set(group.map((f) => f.detail))].slice(0, 8)) push(`  - ${d}`);
  }
}
push("");

/* 5 — failures with evidence links (AC-3.3) */
push(`## Failures & evidence`);
push("");
if (failed.length === 0) {
  push(`None. One completion screenshot per flow is kept under \`artifacts/\` (linked in the HTML report).`);
} else {
  for (const f of failed) {
    const m = measureByKey.get(`${f.project}::${f.specTitle}`);
    push(`### ❌ ${f.specTitle} — ${f.project}`);
    if (f.error?.message) {
      push("");
      push("```");
      push(f.error.message.split("\n").slice(0, 12).join("\n"));
      push("```");
    }
    const atts = (f.result?.attachments || []).filter((a) => a.path);
    if (atts.length || m?.screenshot) {
      push("");
      push(`Evidence:`);
      if (m?.screenshot) push(`- last completed-flow screenshot: \`${m.screenshot}\``);
      for (const a of atts) {
        const rel = relFromReport(a.path);
        push(`- ${a.name}: \`${rel}\``);
      }
    }
    push("");
  }
}

push(`---`);
push(`_HTML report with traces: \`e2e/report/html/index.html\` · raw inputs: \`playwright.json\`, \`measurements.ndjson\`._`);

fs.writeFileSync(path.join(reportDir, "report.md"), lines.join("\n") + "\n");
console.log(`[generate] wrote e2e/report/report.md — verdict: ${green ? "ALL GREEN" : "FAILED"}`);

/* Backstop exit code: run.sh already propagates Playwright's own code; this
   catches a red run the JSON somehow doesn't reflect (defense in depth). */
process.exit(green ? 0 : 1);
