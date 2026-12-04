#!/usr/bin/env node
/* Dependency-free lint: syntax-check every script and fail on obvious hazards.
   The repo keeps a no-build-toolchain PWA, so this is deliberately small. */
"use strict";
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const files = ["index.html", "manifest.json", "sw.js", "app.css"].concat(
  fs.readdirSync(ROOT).filter((f) => f.endsWith(".js")),
  ["dev/stub-server.js", "dev/update-precache.js", "test/d2.test.mjs", "test/d3.test.mjs", "test/d4.test.mjs", "test/reliability.test.mjs", "test/import.test.mjs", "test/onboarding.test.mjs", "test/offline.test.mjs", "test/d5-alerts.test.mjs", "test/d5-benchmark.test.mjs", "test/lint.js", "test/vision.test.mjs", "vision/vision.js", "vision/camera-view.js"].concat(
    (function () {
      try { return fs.readdirSync(path.join(ROOT, "whatsapp")).filter((f) => f.endsWith(".js")).map((f) => "whatsapp/" + f); }
      catch (_) { return []; }
    })(),
    fs.readdirSync(path.join(ROOT, "supabase", "migrations")).map((f) => "supabase/migrations/" + f),
  ),
);

let failed = 0;
for (const f of files) {
  const abs = path.join(ROOT, f);
  if (!fs.existsSync(abs)) continue;
  if (f.endsWith(".js")) {
    try { execFileSync(process.execPath, ["--check", abs], { stdio: "pipe" }); console.log("ok  " + f); }
    catch (err) { failed++; console.error("FAIL " + f + "\n" + err.stderr); }
  } else if (f.endsWith(".html")) {
    const html = fs.readFileSync(abs, "utf8");
    // every script src must exist locally (no CDN dependency — the PWA must run offline)
    const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    for (const s of srcs) {
      if (!fs.existsSync(path.join(ROOT, s))) { failed++; console.error("FAIL " + f + ": missing script " + s); }
    }
    console.log("ok  " + f + " (" + srcs.length + " local scripts)");
  } else if (f.endsWith(".json")) {
    try { JSON.parse(fs.readFileSync(abs, "utf8")); console.log("ok  " + f); }
    catch (err) { failed++; console.error("FAIL " + f + ": " + err.message); }
  } else {
    console.log("ok  " + f + " (present)");
  }
}
process.exit(failed ? 1 : 0);
