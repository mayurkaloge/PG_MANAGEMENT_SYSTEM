/* PG Manager V2 — OD-3 D5: fake embedding provider for tests.
   Deterministic 128-d vectors with zero model weights: the same face
   always maps to the same base vector, different faces land near-
   orthogonal (cosine ≈ 1/√128), and a per-photo variation term simulates
   capture conditions (lighting, angle) so same-face probes still match
   their enrollment. No test ever loads the real vendored bundle — the
   provider interface is the seam.

   embed(imageLike) understands "face#variation": the part before the #
   picks the face vector, the part after adds deterministic jitter of
   FAKE_EMBEDDING_JITTER magnitude (default 0.05 — small enough to stay
   well above any match threshold). A bare "face" embeds exactly. */
"use strict";

const DIM = 128;
const JITTER_DEFAULT = 0.05;

function hashFace(name) {
  let h = 2166136261;
  for (const ch of String(name)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* mulberry32 — a seeded PRNG, so vectors are reproducible across runs
   with no Math.random. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalize(v) {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

function fakeEmbedding(faceName, variation) {
  const rng = mulberry32(hashFace(faceName));
  // zero-mean values — all-positive uniforms would correlate every pair
  // of faces at cosine ≈ 0.75 by construction
  const base = normalize(Array.from({ length: DIM }, () => rng() * 2 - 1));
  const v = variation == null ? "" : String(variation);
  if (!v) return base;
  const jitter = Number(process.env.FAKE_EMBEDDING_JITTER) || JITTER_DEFAULT;
  const jr = mulberry32(hashFace(v));
  return normalize(base.map((x, i) => x + jitter * (jr() * 2 - 1)));
}

/* The provider shape the vision pipeline injects (ocr.js pattern):
   embed(imageLike) → Promise<number[128]>. */
function makeFakeEmbeddingProvider() {
  return {
    dim: DIM,
    async embed(imageLike) {
      const s = String(imageLike);
      const hash = s.indexOf("#");
      return hash === -1 ? fakeEmbedding(s) : fakeEmbedding(s.slice(0, hash), s.slice(hash + 1));
    },
  };
}

/* Exact cosine similarity — the same arithmetic the match RPC uses,
   so test expectations transfer to the database path. */
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

module.exports = { makeFakeEmbeddingProvider, fakeEmbedding, cosine, DIM, JITTER_DEFAULT };
