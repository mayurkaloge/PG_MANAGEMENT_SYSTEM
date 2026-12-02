/* PG Manager V2 — D4: pure gate evaluation for the meter pipeline.
   The four validation gates the platform spec names, in one testable module:
     * reversed      — curr < prev (also a DB check constraint; this gate
                       catches it before the write is attempted)
     * duplicate     — unique (room_id, month); enforced by the database, the
                       pipeline handles the refusal (see server.js)
     * jump          — units > 3 × trailing average of the room's verified
                       readings
     * confidence    — OCR confidence below the floor (or missing)
   Verdict is "verified" only when every gate passes; any failure is
   "flagged" with the failing gates and their numbers in gateResults.
   There is no third verdict — the pipeline never silently accepts.

   No network, no I/O: readings in, verdict out. The webhook service and the
   tests both call this. */
"use strict";

/* The OCR confidence floor. Named in one place; the benchmark data decides
   where it should sit, one edit changes it. */
const CONFIDENCE_FLOOR = 0.90;

/* Jump sanity bound: a month's units above 3× the trailing average of the
   room's verified readings is suspicious (the platform spec's number). */
const JUMP_FACTOR = 3;

/* Trailing average of a room's verified readings, oldest excluded.
   history: [{ month, curr, prev, status }] — verified rows only are used.
   Returns null when there is no history (nothing to compare against). */
function trailingAverage(history) {
  const verified = (history || []).filter((r) => r.status === "verified" || r.status === "charged");
  if (!verified.length) return null;
  const units = verified.map((r) => Math.max(0, (Number(r.curr) || 0) - (Number(r.prev) || 0)));
  return units.reduce((s, u) => s + u, 0) / units.length;
}

/* evaluate(prev, curr, confidence, history) → { verdict, gateResults }
   prev/curr: integers; confidence: 0..1 or null (manual entry);
   history: the room's prior readings for the jump gate. */
function evaluateGates(prev, curr, confidence, history) {
  const gates = {};
  gates.reversed = (Number(curr) || 0) < (Number(prev) || 0);
  const units = Math.max(0, (Number(curr) || 0) - (Number(prev) || 0));
  const avg = trailingAverage(history);
  gates.jump = avg != null && units > JUMP_FACTOR * avg;
  gates.confidence = confidence == null || Number(confidence) < CONFIDENCE_FLOOR;

  const failed = Object.keys(gates).filter((k) => gates[k]);
  return {
    verdict: failed.length ? "flagged" : "verified",
    gateResults: failed.length
      ? { failed, units, trailingAverage: avg, confidence, floor: CONFIDENCE_FLOOR }
      : null,
  };
}

module.exports = { CONFIDENCE_FLOOR, JUMP_FACTOR, trailingAverage, evaluateGates };
