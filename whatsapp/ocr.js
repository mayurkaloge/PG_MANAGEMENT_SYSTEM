/* PG Manager V2 — D4: OCR client for the meter pipeline.
   One function, one contract: photo bytes in, { value, confidence } out.
   The provider is injectable so tests and the benchmark harness never touch
   the network; the default provider is a managed vision API called over
   HTTPS with the key from the environment (never in source).

   Configuration (environment):
     OCR_PROVIDER_URL — the vision endpoint that accepts { image_base64 }
                        and returns { text, confidence }
     OCR_API_KEY      — its key, sent as a bearer token

   A missing key is a loud startup failure (loadConfig throws); the pipeline
   degrades to the D3 behavior — photos stored, readings held at submitted
   for manual entry — never a guessed value. */
"use strict";

const REQUIRED_KEYS = ["OCR_PROVIDER_URL", "OCR_API_KEY"];

function loadConfig(env) {
  const missing = REQUIRED_KEYS.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error("missing required environment variables: " + missing.join(", "));
  }
  return { providerUrl: env.OCR_PROVIDER_URL, apiKey: env.OCR_API_KEY };
}

/* The default managed-vision provider. Returns { text, confidence }.
   Kept tiny and honest: whatever the API returns as text and confidence is
   what the pipeline sees — no local guessing. */
function defaultProvider(env, fetchImpl) {
  const cfg = loadConfig(env);
  const doFetch = fetchImpl || ((url, opts) => fetch(url, opts));
  return {
    async read(bytes, mimeType) {
      const res = await doFetch(cfg.providerUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "authorization": "Bearer " + cfg.apiKey,
        },
        body: JSON.stringify({
          image_base64: Buffer.from(bytes).toString("base64"),
          mime_type: mimeType || "image/jpeg",
        }),
      });
      if (!res.ok) throw new Error("ocr provider failed: " + res.status);
      const data = await res.json();
      return { text: String(data.text || ""), confidence: Number(data.confidence) || 0 };
    },
  };
}

/* extractReading(bytes, mimeType, provider) → { value, confidence, reason }
   Pulls digit runs (meter registers read 4+ digits) from the provider's
   text and takes the last (rightmost) run — the register position. A photo
   with no readable digit run yields value null with a reason; the pipeline
   flags it, never guesses. */
async function extractReading(bytes, mimeType, provider) {
  const result = await provider.read(bytes, mimeType);
  const runs = (result.text.match(/\d{4,}/g) || []).map((s) => parseInt(s, 10));
  if (!runs.length) {
    return { value: null, confidence: result.confidence, reason: "no digit run found in OCR text" };
  }
  return { value: runs[runs.length - 1], confidence: result.confidence };
}

module.exports = { REQUIRED_KEYS, loadConfig, defaultProvider, extractReading };
