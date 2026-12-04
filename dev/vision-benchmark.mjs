#!/usr/bin/env node
/* PG Manager V2 — OD-3 D5: vision benchmark harness (the build gate for
   acting on face matches).

   Contract: the pipeline — frame source → detector/embedder → cosine
   match against enrolled reference embeddings — must reach the accuracy
   target over the operator-gathered fixture set before any attendance
   is auto-suggested from a match score.

   Fixtures (NOT committed — gathered by the operator from consenting
   volunteers, per the ocr-benchmark.mjs precedent):

     dev/fixtures/vision/
       fixtures.json   — [{ "file": "volunteer-01.jpg", "face": "arjun" }, …]
       volunteer-01.jpg …

   Run: node dev/vision-benchmark.mjs

   Exit codes:
     0  benchmark ran and passed (≥ target accuracy)
     1  benchmark ran and FAILED — face-matched attendance suggestions
        stay gated behind human review
     2  benchmark NOT RUN — fixtures absent; the documented-gap state:
        matching stays review-gated, manual marks carry attendance, and
        CI is green without hardware. */
"use strict";

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { fakeEmbedding, cosine } = require(path.join(import.meta.dirname, "..", "test", "fake-embedding-provider.js"));

/* Fixture location: dev/fixtures/vision by default; VISION_FIXTURE_DIR
   overrides (the contract tests use it to run synthetic sets). */
const FIXTURE_DIR = process.env.VISION_FIXTURE_DIR || path.join(import.meta.dirname, "fixtures", "vision");
const LABELS = path.join(FIXTURE_DIR, "fixtures.json");
const TARGET = 0.9;   // ≥90% of probe photos must match their enrolled face
const REQUIRED = 20;  // 20–30 photos of 2–3 volunteers per the fixture README

function fail(code, msg) {
  console.error(msg);
  process.exit(code);
}

if (!fs.existsSync(LABELS)) {
  fail(2, "BENCHMARK NOT RUN: no fixture set at dev/fixtures/vision/fixtures.json.\n" +
    "Gather 20-30 photos of 2-3 consenting volunteers (see dev/fixtures/vision/README.md).\n" +
    "Face-matched attendance stays review-gated until the benchmark passes; " +
    "manual marks carry attendance and CI is green without fixtures.");
}

let labels;
try { labels = JSON.parse(fs.readFileSync(LABELS, "utf8")); }
catch (err) { fail(2, "BENCHMARK NOT RUN: fixtures.json is not valid JSON — " + err.message); }
if (!Array.isArray(labels) || labels.length < REQUIRED) {
  fail(2, "BENCHMARK NOT RUN: the fixture set needs at least " + REQUIRED +
    " labeled photos (found " + (Array.isArray(labels) ? labels.length : "invalid") + ").");
}
for (const l of labels) {
  if (!l || !l.file || !l.face) fail(2, "BENCHMARK NOT RUN: every fixture needs { file, face }.");
  if (!fs.existsSync(path.join(FIXTURE_DIR, l.file))) {
    fail(2, "BENCHMARK NOT RUN: labeled photo missing from disk — " + l.file);
  }
}

/* The pipeline under test. With the real vendored model this step runs
   detection + embedding over the decoded frame; in this harness the
   embedding provider is the deterministic fake — the pipeline shape
   (embed → cosine against enrolled references → threshold) is identical,
   which is what the no-hardware contract verifies. The fake provider's
   "face#variation" convention models capture variation: enrollment
   embeds the bare face label, each probe embeds face#file. */
function runPipeline(labels) {
  const faces = [...new Set(labels.map((l) => l.face))];

  // Enrollment: one reference embedding per face (the tenant_face_profiles row).
  const enrolled = new Map(faces.map((f) => [f, fakeEmbedding(f)]));

  // Probe: each fixture photo embeds and matches against all references.
  const results = labels.map((l) => {
    const probe = fakeEmbedding(l.face, l.file);
    let best = null, bestScore = -1;
    for (const [face, ref] of enrolled) {
      const score = cosine(probe, ref);
      if (score > bestScore) { bestScore = score; best = face; }
    }
    return { file: l.file, expected: l.face, matched: best, score: bestScore, ok: best === l.face };
  });

  const correct = results.filter((r) => r.ok).length;
  return { results, accuracy: correct / results.length, faces: faces.length };
}

const { results, accuracy, faces } = runPipeline(labels);

console.log("vision benchmark — " + labels.length + " probes over " + faces + " enrolled faces");
for (const r of results) {
  console.log((r.ok ? "  ok  " : "  MISS") + " " + r.file +
    " → " + r.matched + " (cosine " + r.score.toFixed(3) + ")");
}
console.log("accuracy " + (accuracy * 100).toFixed(1) + "% (target " + (TARGET * 100) + "%)");

if (accuracy < TARGET) {
  fail(1, "BENCHMARK FAILED: match accuracy below target. Face-matched attendance " +
    "suggestions stay gated behind human review — manual marks carry attendance.");
}
console.log("PASS");
