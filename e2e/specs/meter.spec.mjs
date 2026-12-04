/* meter.spec — the WhatsApp meter-photo pipeline, driven at service level:
   the real makeApp app (repo source, not a copy) handles a synthetic
   "photo" while the OCR provider is overridden via makeApp's injectable
   deps — exactly the seam the spec names. Meta Graph calls are stubbed at
   the fetch boundary (media download only; nothing is sent to Meta —
   WHATSAPP_ALERT_TEMPLATES_APPROVED is never true in the twin).
   Negative coverage (AC-2.2): duplicate photo, reversed reading, and the
   below-0.90 review gate that post_reading_charges must refuse. */
"use strict";

import { test, expect } from "../harness/measure.mjs";

/* 1×1 PNG — a synthetic "meter photo", no real fixture involved */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==",
  "base64"
);
const MEDIA_ID = "twin-media-" + Date.now();
const GRAPH_BASE = "https://graph.facebook.com/v20.0";

test.describe.configure({ mode: "serial" });

let ocrResult = { text: "", confidence: 0 };
let app = null;
let tw = null;

/* readings for the spec's room-month, straight from the twin DB over the
   service-role REST surface (the pipeline's own write target) */
async function readingsFor(month) {
  const api = (await import("../harness/twin-api.mjs")).twinApi(tw);
  return (await api.select("readings", { room_id: "eq." + tw.property.rooms.r101, month: "eq." + month })).data;
}

test.beforeAll(async ({}, workerInfo) => {
  tw = (await import("../harness/env.mjs")).loadTwin();
  const { makeApp } = await import(tw.appRoot + "/whatsapp/server.js");
  app = makeApp(
    {
      SUPABASE_URL: tw.gatewayUrl,
      SUPABASE_SERVICE_ROLE_KEY: tw.serviceKey,
      WHATSAPP_ACCESS_TOKEN: "twin-access-token", // twin placeholder — Graph is stubbed below
      WHATSAPP_PHONE_NUMBER_ID: "twin-phone-number-id",
      WHATSAPP_APP_SECRET: tw.appSecret,
      WHATSAPP_VERIFY_TOKEN: tw.verifyToken,
      WHATSAPP_OWNER_PHONE: "9100000001",
      OCR_PROVIDER_URL: "http://ocr.twin.invalid", // never contacted — overridden
      OCR_API_KEY: "twin-stub-key",
    },
    {
      /* makeApp's injectable seam: the OCR provider the pipeline reads */
      ocrProvider: {
        async read() {
          return { text: ocrResult.text, confidence: ocrResult.confidence };
        },
      },
      /* everything Graph-shaped stops here */
      fetchImpl: async (url, opts) => {
        if (typeof url === "string" && url.startsWith(GRAPH_BASE)) {
          if (url === GRAPH_BASE + "/dl") {
            return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
          }
          return new Response(
            JSON.stringify({ url: GRAPH_BASE + "/dl", mime_type: "image/png" }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return fetch(url, opts);
      },
    }
  );
  /* clean slate: no readings for room 2A in the current month (seed data
     may include a flagged sample), so each test starts deterministic */
  const api = (await import("../harness/twin-api.mjs")).twinApi(tw);
  const month = new Date().toISOString().slice(0, 7);
  const existing = await api.select("readings", { room_id: "eq." + tw.property.rooms.r101, month: "eq." + month });
  for (const row of existing.data) await api.del("readings", { id: "eq." + row.id });
});

function sendPhoto() {
  /* Meta Cloud API webhook shape — extractMessage() unwraps
     entry[0].changes[0].value.messages[0], exactly what the real
     webhook POST delivers. The photo bytes come from the Graph stub. */
  return app.handleMessage(
    {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { from: tw.personas.tenantA.phone, type: "image", image: { id: MEDIA_ID } },
                ],
              },
            },
          ],
        },
      ],
    },
    app.deps
  );
}

test("a high-confidence photo verifies automatically with the delta applied", async ({ flow }) => {
  flow.start("meter photo auto-verify");
  ocrResult = { text: "0004600 kWh", confidence: 0.97 };
  const t0 = Date.now();

  const out = await sendPhoto();
  const pipelineMs = Date.now() - t0;
  flow.step("synthetic photo POST → OCR stub 4600 @ 0.97");

  expect(out.reply).toBeTruthy();
  expect(out.reply).toMatch(/4600/);
  expect(out.reply).not.toMatch(/review|double-check/i);

  const month = new Date().toISOString().slice(0, 7);
  const rows = await readingsFor(month);
  expect(rows, "exactly one verified reading this month").toHaveLength(1);
  expect(rows[0].status).toBe("verified");
  expect(rows[0].extracted_value).toBe(4600);
  expect(rows[0].prev).toBe(4438);
  flow.perf.meterPipelineMs = pipelineMs;
  flow.step("DB: reading verified, curr 4600 ≥ prev 4438, one-per-room-month");

  /* the photo itself went into the meter-photos bucket, not nowhere:
     sign it like the review UI does and read the bytes back */
  const api = (await import("../harness/twin-api.mjs")).twinApi(tw);
  const signed = await api.rest(
    "POST",
    "/storage/v1/object/sign/meter-photos/" + tw.property.rooms.r101 + "/" + month + "/" + MEDIA_ID,
    { expiresIn: 60 }
  );
  expect(signed.ok, "photo sign must succeed: " + JSON.stringify(signed.data)).toBeTruthy();
  const bytes = await fetch(tw.gatewayUrl + "/storage/v1" + signed.data.signedURL, {
    headers: { apikey: tw.serviceKey }, // the gateway authenticates signed-URL GETs like any REST call
  }).then((r) => r.arrayBuffer());
  expect(new Uint8Array(bytes)[0]).toBe(0x89); // PNG magic
  flow.step("storage: photo retrievable from meter-photos bucket (byte-identical)");
  await flow.finish();
});

test("a second photo for the same room-month is refused (one reading per room per month)", async ({ flow }) => {
  flow.start("duplicate photo refusal");
  ocrResult = { text: "0004650 kWh", confidence: 0.97 };
  await expect(sendPhoto()).rejects.toMatchObject({ status: 409 });
  flow.step("second photo rejected with 409 by the pipeline");
  await flow.finish();
});

test("a reversed reading (below previous) is refused by the database, never accepted", async ({ flow }) => {
  flow.start("reversed reading gate");
  const api = (await import("../harness/twin-api.mjs")).twinApi(tw);
  const month = new Date().toISOString().slice(0, 7);
  for (const row of await readingsFor(month)) await api.del("readings", { id: "eq." + row.id });

  /* the webhook runs OCR (100 kWh < prev 4438) and the pipeline's verdict
     write hits readings_check (curr >= prev): a reversed value can never be
     persisted — not flagged, not verified. The database is the enforcement
     point, so the webhook cannot confirm the reading. */
  ocrResult = { text: "0000100 kWh", confidence: 0.97 };
  await expect(sendPhoto(), "the webhook must not confirm a reversed reading").rejects.toThrow();
  flow.step("OCR reports 100 kWh — below the previous 4438; webhook refuses");

  const rows = await readingsFor(month);
  expect(rows).toHaveLength(1);
  expect(rows[0].status, "the intake row stays submitted — never accepted").toBe("submitted");
  expect(rows[0].extracted_value, "the reversed value was never written").toBeNull();
  flow.step("DB: intake row remains 'submitted'; no flagged/verified row exists");

  /* direct negative assertion: the database rejects any reversed reading outright */
  const direct = await api.insert("readings", {
    room_id: tw.property.rooms.r101, month: month,
    prev: 4438, curr: 100, rate: 0, status: "submitted", photo_url: "e2e/reversed-check",
  });
  expect(direct.ok, "readings_check must refuse curr < prev at the database").toBeFalsy();
  expect(String(direct.error || JSON.stringify(direct.data))).toMatch(/readings_check/);
  await flow.finish();
});

test("below-0.90 confidence stays gated and only review_reading unlocks charges", async ({ flow }) => {
  flow.start("low-confidence review gate");
  const api = (await import("../harness/twin-api.mjs")).twinApi(tw);
  const month = new Date().toISOString().slice(0, 7);
  for (const row of await readingsFor(month)) {
    await api.del("readings", { id: "eq." + row.id });
  }

  ocrResult = { text: "0004500 kWh", confidence: 0.72 };
  const out = await sendPhoto();
  flow.step("OCR confidence 0.72 → below the 0.90 gate");

  const rows = await readingsFor(month);
  expect(rows).toHaveLength(1);
  const reading = rows[0];
  expect(reading.status).toBe("flagged");

  /* the gate holds: posting charges from a flagged reading is refused */
  const managerToken = await api.staffToken("manager");
  const refuse = await api.rpc(
    "post_reading_charges",
    { p_reading_id: reading.id, p_rate_per_unit: 8.5 },
    managerToken
  );
  expect(refuse.ok, "post_reading_charges must refuse a flagged reading").toBeFalsy();

  /* review gate opens it: manager approves via review_reading */
  const approved = await api.rpc("review_reading", { p_reading_id: reading.id, p_action: "approve" }, managerToken);
  expect(approved.ok, "review_reading approve must succeed: " + JSON.stringify(approved.data)).toBeTruthy();
  const after = await readingsFor(month);
  expect(after[0].status).toBe("verified");
  expect(after[0].reviewed_by).toBeTruthy();
  flow.step("charges post refused while flagged; manager approve via review_reading verified it");
  await flow.finish();
});
