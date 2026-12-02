#!/usr/bin/env node
/* PG Manager V2 — D4: OCR benchmark harness (the build gate for billing on
   OCR output).

   Contract: ≥95% exact digit reads on a 20-photo sample of Indian
   electricity meters, human-labeled, before OCR output may drive billing.

   Sample layout (NOT committed — labeled real photos are gathered by the
   operator; node modules are banned so images are read from disk):

     test/benchmark/
       labels.json        — [{ "file": "meter-01.jpg", "expected": "012456" }, …]
       meter-01.jpg …     — the photos

   Run: node test/ocr-benchmark.mjs        (env: OCR_PROVIDER_URL, OCR_API_KEY)

   Exit codes:
     0  benchmark ran and passed (≥95%)
     1  benchmark ran and FAILED — billing on OCR output must stay disabled
     2  benchmark NOT RUN — sample or credentials absent; the documented-gap
        state: billing on OCR output stays disabled, readings flag for
        human review, and the pipeline is otherwise unaffected. */
"use strict";

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ocr = require(path.join(import.meta.dirname, "..", "whatsapp", "ocr.js"));

const BENCH_DIR = path.join(import.meta.dirname, "benchmark");
const LABELS = path.join(BENCH_DIR, "labels.json");
const TARGET = 0.95;
const REQUIRED = 20;

function fail(code, msg) {
  console.error(msg);
  process.exit(code);
}

if (!process.env.OCR_PROVIDER_URL || !process.env.OCR_API_KEY) {
  fail(2, "BENCHMARK NOT RUN: OCR_PROVIDER_URL / OCR_API_KEY not set.\n" +
    "Billing on OCR output stays disabled until the benchmark passes.");
}
if (!fs.existsSync(LABELS)) {
  fail(2, "BENCHMARK NOT RUN: no labeled sample at test/benchmark/labels.json.\n" +
    "Gather 20 photos of Indian electricity meters with their true readings.\n" +
    "Billing on OCR output stays disabled until the benchmark passes.");
}

const labels = JSON.parse(fs.readFileSync(LABELS, "utf8"));
if (!Array.isArray(labels) || labels.length < REQUIRED) {
  fail(2, "BENCHMARK NOT RUN: the sample needs at least " + REQUIRED +
    " labeled photos (found " + (Array.isArray(labels) ? labels.length : "invalid") + ").");
}

const provider = ocr.defaultProvider(process.env);

(async () => {
  let pass = 0;
  const results = [];
  for (const item of labels) {
    const file = path.join(BENCH_DIR, item.file);
    if (!fs.existsSync(file)) {
      results.push({ file: item.file, ok: false, reason: "file missing" });
      continue;
    }
    try {
      const out = await ocr.extractReading(fs.readFileSync(file), "image/jpeg", provider);
      // exact digit match against the human label, leading zeros normalized
      const ok = out.value != null && String(out.value) === String(parseInt(item.expected, 10));
      if (ok) pass++;
      results.push({ file: item.file, ok, read: out.value, expected: item.expected, confidence: out.confidence });
    } catch (err) {
      results.push({ file: item.file, ok: false, reason: err.message });
    }
  }
  const rate = pass / labels.length;
  console.log("OCR benchmark: " + pass + "/" + labels.length + " exact reads (" +
    (rate * 100).toFixed(1) + "%), target " + (TARGET * 100) + "%");
  results.filter((r) => !r.ok).forEach((r) => console.log("  MISS " + r.file +
    (r.read != null ? " read " + r.read : "") + (r.reason ? " — " + r.reason : "") +
    (r.expected != null ? " expected " + r.expected : "")));
  if (rate >= TARGET) {
    console.log("PASS — billing on OCR output may be enabled.");
    process.exit(0);
  }
  fail(1, "FAIL — billing on OCR output stays disabled until this passes.");
})();
