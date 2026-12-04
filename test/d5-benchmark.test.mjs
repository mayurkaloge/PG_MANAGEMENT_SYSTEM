/* PG Manager V2 — OD-3 D5: no-hardware test kit tests.
   Covers the spec's D5 criteria:
     * the benchmark's exit-code contract: with no fixtures it exits 2
       with the documented-gap message — CI stays green without hardware
     * the fake embedding provider: deterministic, 128-d, different faces
       land far apart — no test ever loads real model weights
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const fake = require(path.join(ROOT, "test", "fake-embedding-provider.js"));

const BENCH = path.join(ROOT, "dev", "vision-benchmark.mjs");

/* A synthetic fixture set in a temp dir — real photos are never needed. */
function syntheticFixtures(labels) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-bench-"));
  fs.writeFileSync(path.join(dir, "fixtures.json"), JSON.stringify(labels));
  for (const l of labels) fs.writeFileSync(path.join(dir, l.file), "stub");
  return dir;
}

function runBenchmark(fixtureDir) {
  return spawnSync(process.execPath, [BENCH], {
    encoding: "utf8",
    env: Object.assign({}, process.env, { VISION_FIXTURE_DIR: fixtureDir }),
  });
}

test("benchmark contract: no fixtures → exit 2 with the documented-gap message", () => {
  const r = runBenchmark(path.join(ROOT, "dev", "fixtures", "vision"));
  assert.equal(r.status, 2, "exit code 2 is the documented-gap state (got " + r.status + ")");
  assert.match(r.stderr + r.stdout, /BENCHMARK NOT RUN/);
  assert.match(r.stderr + r.stdout, /dev\/fixtures\/vision/);
});

test("benchmark contract: exit 0 path passes over a synthetic fixture set", () => {
  const labels = [];
  for (let i = 1; i <= 10; i++) labels.push({ file: "v-a-" + String(i).padStart(2, "0") + ".jpg", face: "arjun" });
  for (let i = 1; i <= 10; i++) labels.push({ file: "v-b-" + String(i).padStart(2, "0") + ".jpg", face: "priya" });
  const dir = syntheticFixtures(labels);
  try {
    const r = runBenchmark(dir);
    assert.equal(r.status, 0, "synthetic fixtures pass: " + (r.stderr || r.stdout));
    assert.match(r.stdout, /PASS/);
    assert.match(r.stdout, /accuracy 100\.0%/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("benchmark contract: a below-target run exits 1 with the gate message", () => {
  // 20 labels that pass the count gate; FAKE_EMBEDDING_JITTER=4 makes
  // every probe's capture variation swamp its face vector — accuracy 0,
  // the real-world "model cannot recognize anyone" failure the gate exists for
  const labels = [];
  for (let i = 1; i <= 20; i++) labels.push({ file: "x-" + String(i).padStart(2, "0") + ".jpg", face: "stranger" + i });
  const dir = syntheticFixtures(labels);
  try {
    const r = spawnSync(process.execPath, [BENCH], {
      encoding: "utf8",
      env: Object.assign({}, process.env, { VISION_FIXTURE_DIR: dir, FAKE_EMBEDDING_JITTER: "4" }),
    });
    assert.equal(r.status, 1, "below-target accuracy exits 1");
    assert.match(r.stderr, /BENCHMARK FAILED/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- fake embedding provider ---------- */

test("fake provider: deterministic 128-d unit vectors", () => {
  const a1 = fake.fakeEmbedding("arjun");
  const a2 = fake.fakeEmbedding("arjun");
  assert.equal(a1.length, fake.DIM);
  assert.deepEqual(a1, a2, "same face, same vector");
  const norm = Math.sqrt(a1.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, "vector is unit length");
});

test("fake provider: different faces land far apart — cosine far below any match threshold", () => {
  const a = fake.fakeEmbedding("arjun");
  const b = fake.fakeEmbedding("priya");
  const c = fake.cosine(a, b);
  assert.ok(Math.abs(c) < 0.3, "cosine " + c + " must be far from 1 (random 128-d vectors sit near 1/√128 ≈ 0.09)");
  assert.ok(Math.abs(fake.cosine(a, a) - 1) < 1e-9);
});

test("fake provider: capture variation keeps the same face above any match threshold", () => {
  const ref = fake.fakeEmbedding("arjun");
  const probe = fake.fakeEmbedding("arjun", "volunteer-03.jpg");
  const c = fake.cosine(ref, probe);
  assert.ok(c > 0.9, "jittered probe stays a match (cosine " + c + ")");
  // and still beats the other face's reference
  const other = fake.fakeEmbedding("priya");
  assert.ok(c > fake.cosine(probe, other), "the match beats every other candidate");
});

test("fake provider: provider shape matches the injectable seam", async () => {
  const p = fake.makeFakeEmbeddingProvider();
  const v = await p.embed("volunteer-01.jpg");
  assert.equal(v.length, fake.DIM);
  assert.deepEqual(v, fake.fakeEmbedding("volunteer-01.jpg"));
  const j = await p.embed("arjun#volunteer-01.jpg");
  assert.deepEqual(j, fake.fakeEmbedding("arjun", "volunteer-01.jpg"));
});
