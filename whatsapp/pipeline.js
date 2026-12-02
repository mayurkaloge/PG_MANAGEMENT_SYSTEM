/* PG Manager V2 — D4: meter pipeline processing.
   Extends the D3 webhook's meter-photo case: after the photo is stored and
   the intake row filed (status submitted), this module
     1. reads the photo through the OCR provider (extract),
     2. evaluates the validation gates (gates.js),
     3. writes the outcome: verified readings proceed to the charge pass;
        anything else is flagged with the bot's guess and the gate numbers.
   The duplicate gate is the database's unique (room_id, month) constraint —
   a duplicate insert is refused upstream; this module handles the refusal
   by reporting it, never by writing a twin row.

   Every write here runs as service_role through the store's audited paths;
   the audit trigger carries the actor. */
"use strict";

const gates = require("./gates");
const ocr = require("./ocr");

/* processReading(deps, reading, photoBytes, mimeType) → outcome
   deps: { store, ocrProvider, now }
   reading: the submitted intake row ({ id, room_id, month, photo_url }).
   Returns { status: "verified"|"flagged", value, confidence, gateResults }.
   Throws on store failures — the caller surfaces them (5xx → Meta retry). */
async function processReading(deps, reading, photoBytes, mimeType) {
  const { store, ocrProvider } = deps;

  // previous readings for this room — the jump gate's trailing average
  const history = await store.getRoomReadings(reading.room_id, reading.month);

  // extraction; a provider failure or unreadable photo is a flag, not a crash
  let extracted = { value: null, confidence: 0, reason: "extraction failed" };
  try {
    extracted = await ocr.extractReading(photoBytes, mimeType, ocrProvider);
  } catch (err) {
    extracted.reason = "ocr provider error: " + err.message;
  }

  // prev: the room's most recent reading before this month (0 when none)
  const prev = previousReading(history, reading.month);

  const verdict = gates.evaluateGates(prev, extracted.value, extracted.confidence, history);

  await store.updateReadingProcessed(reading.id, {
    extractedValue: extracted.value,
    confidence: extracted.confidence,
    verdict: verdict.verdict,
    gateResults: verdict.gateResults,
    prev,
    curr: extracted.value,
  });

  return {
    status: verdict.verdict,
    value: extracted.value,
    confidence: extracted.confidence,
    reason: extracted.reason || null,
    gateResults: verdict.gateResults,
  };
}

/* The room's most recent reading value strictly before p_month — the "prev"
   the new reading is monotonic against. Months are YYYY-MM strings, so
   lexicographic comparison is month order. */
function previousReading(history, pMonth) {
  const prior = (history || [])
    .filter((r) => r.month < pMonth && (r.status === "verified" || r.status === "charged"))
    .sort((a, b) => (a.month < b.month ? 1 : -1));
  return prior.length ? Number(prior[0].curr) || 0 : 0;
}

/* chargePass(deps) → posted count. The scheduled pass: every verified
   reading becomes the room's per-head electricity line item through the
   audited post_reading_charges RPC (which also moves verified → charged).
   Idempotent: the charges table's unique (tenant_id, month, kind) makes a
   re-run post nothing new. */
async function chargePass(deps) {
  const { store } = deps;
  const verified = await store.getVerifiedReadings();
  let posted = 0;
  for (const reading of verified) {
    posted += await store.postReadingCharges(reading.id);
  }
  return posted;
}

module.exports = { processReading, previousReading, chargePass };
