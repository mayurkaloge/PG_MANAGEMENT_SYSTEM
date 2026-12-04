/* PG Manager V2 — OD-3 Deliverable D2: client-side vision pipeline.
   Same discipline as the meter pipeline's whatsapp/ocr.js: one contract, an
   injectable provider, and tests that never touch the real model.

     * provider — detect(target) → [{ box, descriptor }] where descriptor is a
       128-d face embedding. The default provider is the vendored face-api.js
       bundle (vendor/vision/face-api.js + weights under vendor/vision/models/,
       same-origin, precached); tests and the benchmark inject a stub.
     * frame sources — one interface, three interchangeable implementations:
       cameraSource (live getUserMedia), videoFileSource (a picked file in a
       video element — the desktop preview path), fixtureSource (an ordered
       image set — the no-hardware test path). Detection, matching and logging
       downstream are identical for all three.
     * matching — pure cosine similarity against in-memory consented profiles.
       Embeddings are fetched for a session and held in memory only: never in
       the offline queue, localStorage, snapshots or exports (asserted in
       tests). Matching never writes attendance — commit is the human gate.

   Classic script (no build toolchain): the browser gets window.PGM_VISION,
   Node tests get module.exports. */
"use strict";

/* ---------- pure matching (no DOM, no model) ---------- */

/* Cosine similarity between two descriptors. Used here for same-face dedupe
   (two detections of one person) — tenant matching itself runs inside the
   match_face RPC (migration 00010), which owns the threshold and the
   profiles; embeddings never leave the database. */

function cosineSimilarity(a, b) {
  if (!a || !b || !a.length || a.length !== b.length) return 0;
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom ? dot / denom : 0;
}

/* ---------- frame sources: one interface, three implementations ---------- */

/* The vendored face-api bundle loads on first camera use, not at boot — the
   shell never pays for a 1.3 MB detector on ordinary pages. Same-origin path
   (the precache lists it), resolved against the document base. */
var FACE_API_SRC = "vendor/vision/face-api.js";
var _faceApiLoad = null;

function ensureFaceApi(doc) {
  if (typeof faceapi !== "undefined") return Promise.resolve();
  const d = doc || (typeof document !== "undefined" ? document : null);
  if (!d) return Promise.reject(new Error("no document to load the face model bundle into"));
  if (!_faceApiLoad) {
    _faceApiLoad = new Promise((resolve, reject) => {
      const s = d.createElement("script");
      s.src = FACE_API_SRC;
      s.onload = () => resolve();
      s.onerror = () => { _faceApiLoad = null; reject(new Error("could not load the face model bundle (" + FACE_API_SRC + ")")); };
      d.head.appendChild(s);
    });
  }
  return _faceApiLoad;
}

/* Each source exposes: label, open() → Promise<target>, target() → the
   drawable element (or null while not ready), close(), and — fixtures only —
   next(), which advances the ordered set and returns null when exhausted. */

function cameraSource(video, opts) {
  let stream = null;
  return {
    label: "camera",
    async open() {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: (opts && opts.facingMode) || "environment", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      return video;
    },
    target() { return video.readyState >= 2 ? video : null; },
    async close() {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
      video.srcObject = null;
    },
  };
}

function videoFileSource(video, file) {
  let url = null;
  return {
    label: "video-file",
    async open() {
      url = URL.createObjectURL(file);
      video.srcObject = null;
      video.src = url;
      video.loop = true;
      video.muted = true;
      await video.play();
      return video;
    },
    target() { return video.readyState >= 2 ? video : null; },
    async close() {
      video.pause();
      video.removeAttribute("src");
      if (url) URL.revokeObjectURL(url);
      video.load();
      url = null;
    },
  };
}

/* The no-hardware path: an ordered set of image URLs (data: or same-origin),
   one detection pass per image, null when the set is exhausted. Tests and the
   benchmark drive the identical pipeline through this source. */
function fixtureSource(urls, doc) {
  const d = doc || (typeof document !== "undefined" ? document : null);
  let index = -1;
  let img = null;
  return {
    label: "fixture",
    async open() { return this.next(); },
    target() { return img; },
    async next() {
      index++;
      if (!d || index >= urls.length) { img = null; return null; }
      img = await new Promise((resolve, reject) => {
        const el = d.createElement("img");
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("fixture failed to load: " + urls[index]));
        el.src = urls[index];
      });
      return img;
    },
    async close() { img = null; },
  };
}

/* ---------- default provider: the vendored face-api.js bundle ---------- */

const FACEAPI_SCRIPT = "vendor/vision/face-api.js";
const MODEL_URL = "vendor/vision/models/";

function defaultLoadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("could not load the vision bundle: " + src));
    document.head.appendChild(s);
  });
}

/* faceApiProvider({ loadScript, modelUrl }) — the only place the vendored
   bundle is named. Swapping models later is one adapter (ocr.js pattern). */
function faceApiProvider(opts) {
  const loadScript = (opts && opts.loadScript) || defaultLoadScript;
  const modelUrl = (opts && opts.modelUrl) || MODEL_URL;
  let ready = null;
  function ensure() {
    if (ready) return ready;
    ready = (async () => {
      if (typeof faceapi === "undefined") await loadScript(FACEAPI_SCRIPT);
      await faceapi.nets.tinyFaceDetector.loadFromUri(modelUrl);
      await faceapi.nets.faceLandmark68Net.loadFromUri(modelUrl);
      await faceapi.nets.faceRecognitionNet.loadFromUri(modelUrl);
    })();
    /* a failed load clears the memo — the next poll retries; without this,
       one flaky fetch kills the pipeline for the whole session */
    ready.catch(() => { ready = null; });
    return ready;
  }
  return {
    label: "face-api",
    /* pre-fetch the bundle + weights outside the detection loop so a cold
       first load cannot sit inside a poll tick */
    warm() { return ensure(); },
    async detect(target) {
      await ensure();
      const results = await faceapi
        .detectAllFaces(target, new faceapi.TinyFaceDetectorOptions({ inputSize: 608, scoreThreshold: 0.5 }))
        .withFaceLandmarks()
        .withFaceDescriptors();
      return results.map((r) => ({ box: r.detection.box, descriptor: Array.from(r.descriptor) }));
    },
  };
}

/* One face's descriptor — the enrollment path (reference embedding). */
async function describePrimary(provider, target) {
  const faces = await provider.detect(target);
  return faces.length ? faces[0].descriptor : null;
}

/* ---------- the pipeline: one loop, identical for every source ---------- */

/* createPipeline({ source, provider, onDetections, onExhausted, onError,
   pollMs }) — runs provider.detect over the source's frames on an interval.
   onDetections(faces) receives [{ box, descriptor }]; fixtures end with
   onExhausted() when the ordered set is used up. start()/stop() are
   idempotent; a slow detect never overlaps itself. */
function createPipeline(opts) {
  let timer = null;
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (opts.source.next) {
        const advanced = await opts.source.next();
        if (!advanced) {
          api2.stop();
          if (opts.onExhausted) opts.onExhausted();
          return;
        }
      }
      const target = opts.source.target();
      if (target) {
        const faces = await opts.provider.detect(target);
        if (opts.onDetections) opts.onDetections(faces);
      }
    } catch (err) {
      if (opts.onError) opts.onError(err);
    } finally {
      busy = false;
    }
  }
  const api2 = {
    start() {
      if (timer) return;
      tick(); // fixtures: open their first frame immediately
      timer = setInterval(tick, opts.pollMs || 900);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
      busy = false;
    },
  };
  return api2;
}

/* Single browser-global surface (classic scripts, no build toolchain) — the
   same object Node tests require. */
const PGM_VISION = {
  cosineSimilarity,
  ensureFaceApi,
  cameraSource, videoFileSource, fixtureSource,
  faceApiProvider, describePrimary, createPipeline,
};
if (typeof module !== "undefined" && module.exports) module.exports = PGM_VISION;
else window.PGM_VISION = PGM_VISION;
