/* PG Manager V2 — D3: WhatsApp webhook service.
   One Node service (no npm dependencies) exposing:
     GET  /webhook  — Meta subscription handshake (hub.verify_token)
     POST /webhook  — message intake: signature gate → attribution →
                      intent → audited DB effect → reply
     GET  /healthz  — liveness for the host
   plus the 9am digest scheduler (template message to the owner).

   Order of operations IS the security model:
     1. raw-body HMAC signature check (401 before any parsing)
     2. phone → profiles attribution (unknown → safe reply, no data)
     3. only then the intent's database effect.

   Secrets come from the environment only — never from source:
     WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN,
     plus the store's and meta client's keys.

   Run: node whatsapp/server.js [port]   (default 8787) */
"use strict";

const http = require("http");
const crypto = require("crypto");

const intents = require("./intents");
const charts = require("./charts");
const pipeline = require("./pipeline");
const ocr = require("./ocr");
const alerts = require("./alerts");
const { makeStore } = require("./store");
const { makeMeta } = require("./meta");

const REQUIRED_KEYS = ["WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"];

function loadServerConfig(env) {
  const missing = REQUIRED_KEYS.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error("missing required environment variables: " + missing.join(", "));
  }
  return {
    appSecret: env.WHATSAPP_APP_SECRET,
    verifyToken: env.WHATSAPP_VERIFY_TOKEN,
    /* OD-5: the edge box's own shared secret, read once at boot (the
       alertCfg pattern). Falls back to the webhook's verify token when
       unset so a deployed service keeps working before its env is
       updated — the edge runbook makes setting it a required step. */
    edgeToken: env.EDGE_EVENT_TOKEN || env.WHATSAPP_VERIFY_TOKEN,
  };
}

/* Exact-byte HMAC over the raw body — the signature covers bytes, not
   the re-serialized JSON, so the body is buffered before any parsing. */
function signatureOk(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > (limit || 5 * 1024 * 1024)) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const NO_ROOM_REPLY = "We couldn't find your room on file — please contact the manager.";

/* The full message pipeline, separated from the HTTP surface so tests
   can drive it without a socket. Returns { reply, dbCalls } where
   dbCalls names the store operations attempted (tests assert them). */
async function handleMessage(parsed, deps) {
  const { store, meta, now } = deps;
  const msg = intents.extractMessage(parsed);
  if (!msg) return { reply: null, dbCalls: [] };            // statuses etc.
  const phone = intents.normalizePhone(msg.from);
  if (!phone) return { reply: intents.UNKNOWN_REPLY, dbCalls: [] };

  const profile = await store.findProfileByPhone(phone);
  if (!profile) return { reply: intents.UNKNOWN_REPLY, dbCalls: [] };   // leak nothing

  const route = intents.routeIntent(msg, profile);
  const dbCalls = [];

  switch (route.intent) {
    case "unknown-sender":
      return { reply: intents.UNKNOWN_REPLY, dbCalls };

    case "balance": {
      dbCalls.push("getTenant", "getRentForMonth", "getChargesForMonth");
      const month = intents.thisMonth();
      const tenant = await store.getTenant(profile.tenant_id);
      const rent = await store.getRentForMonth(profile.tenant_id, month);
      const charges = await store.getChargesForMonth(profile.tenant_id, month);
      return { reply: intents.balanceReply(rent, charges || [], month, tenant ? tenant.name : "there"), dbCalls };
    }

    case "payment-note": {
      dbCalls.push("hasOpenPaymentNote", "insertPendingPayment");
      const month = intents.thisMonth();
      const already = await store.hasOpenPaymentNote(profile.tenant_id, month);
      if (!already) {
        await store.insertPendingPayment(profile.tenant_id, month, null,
          msg.imageId ? "media:" + msg.imageId : "");
      }
      return { reply: intents.paymentNoteReply(month, already), dbCalls };
    }

    case "complaint": {
      dbCalls.push("getTenant", "getBed", "insertComplaint");
      const tenant = await store.getTenant(profile.tenant_id);
      if (!tenant || !tenant.bed_id) return { reply: NO_ROOM_REPLY, dbCalls };
      const bed = await store.getBed(tenant.bed_id);
      const complaint = await store.insertComplaint(profile.tenant_id, bed ? bed.prop_id : null, route.title);
      return { reply: intents.complaintReply(complaint ? complaint.id : "pending"), dbCalls };
    }

    case "meter-photo": {
      dbCalls.push("getTenant", "getBed", "downloadMedia", "uploadPhoto", "insertReadingIntake");
      const tenant = await store.getTenant(profile.tenant_id);
      if (!tenant || !tenant.bed_id) return { reply: NO_ROOM_REPLY, dbCalls };
      const bed = await store.getBed(tenant.bed_id);
      if (!bed) return { reply: NO_ROOM_REPLY, dbCalls };
      const mediaId = msg.imageId || msg.documentId;
      if (!mediaId) return { reply: intents.meterPhotoReply(), dbCalls };
      const month = intents.thisMonth();
      const photoPath = bed.room_id + "/" + month + "/" + mediaId;
      const downloaded = await meta.downloadMedia(mediaId);
      await store.uploadPhoto(photoPath, downloaded.bytes, downloaded.mimeType);
      const intake = await store.insertReadingIntake(bed.room_id, month, photoPath);
      /* D4 pipeline: OCR extraction + validation gates. Runs inline in the
         webhook (a photo is small; the provider call is the latency), and a
         failure degrades to the intake state — the reading stays submitted,
         the tenant's reply is honest either way. */
      let outcome = null;
      if (deps.ocrProvider) {
        dbCalls.push("getRoomReadings", "updateReadingProcessed");
        outcome = await pipeline.processReading(deps, intake, downloaded.bytes, downloaded.mimeType);
      }
      return { reply: intents.meterPhotoReply(outcome), dbCalls };
    }

    case "menu": {
      dbCalls.push("getMenuForDay");
      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const menu = await store.getMenuForDay(dayNames[now().getDay()]);
      return { reply: intents.menuReply(menu), dbCalls };
    }

    case "book-meal": {
      dbCalls.push("insertMealBooking");
      const date = intents.todayISO();
      try {
        await store.insertMealBooking(profile.tenant_id, date, route.meal);
        return { reply: intents.bookMealReply(route.meal, date, true), dbCalls };
      } catch (err) {
        if (err && err.status === 409) return { reply: intents.bookMealReply(route.meal, date, false), dbCalls };
        throw err;
      }
    }

    case "cancel-meal": {
      dbCalls.push("cancelMealBooking");
      const date = intents.todayISO();
      const ok = await store.cancelMealBooking(profile.tenant_id, date, route.meal);
      return { reply: intents.cancelMealReply(route.meal, date, ok), dbCalls };
    }

    case "meal-pass": {
      dbCalls.push("getSettings", "insertMealPass");
      const settings = await store.getSettings();
      const price = settings ? Number(settings.meal_price) || 0 : 0;
      await store.insertMealPass(route.guest || "guest", intents.todayISO(), "lunch", price);
      return { reply: intents.mealPassReply(price, route.guest || "guest"), dbCalls };
    }

    /* ---------- owner analytics (only the owner profile reaches here) ---------- */

    case "collections": {
      dbCalls.push("getRentAll");
      const month = intents.thisMonth();
      const rows = await store.getRentAll();
      const total = intents.collectedFor(rows || [], month);
      return { reply: "Collected " + intents.fmtINR(total) + " in " + month + ".", dbCalls };
    }

    case "who-unpaid": {
      dbCalls.push("getRentAll", "getTenants");
      const month = intents.thisMonth();
      const [rows, tenants] = await Promise.all([store.getRentAll(), store.getTenants()]);
      const list = intents.unpaidList(rows || [], tenants || [], month);
      if (!list.length) return { reply: "Everyone has paid for " + month + " so far.", dbCalls };
      return {
        reply: "Pending in " + month + ":\n" +
          list.map((u) => "• " + u.name + " — " + intents.fmtINR(u.amount)).join("\n") +
          "\nTotal: " + intents.fmtINR(list.reduce((s, u) => s + u.amount, 0)),
        dbCalls,
      };
    }

    case "occupancy": {
      dbCalls.push("getBeds", "getTenants");
      const [beds, tenants] = await Promise.all([store.getBeds(), store.getTenants()]);
      const occ = intents.occupancy(beds || [], tenants || []);
      return { reply: "Occupancy " + occ.pct + "% — " + occ.used + " of " + occ.total + " beds.", dbCalls };
    }

    /* Trend: numbers plus a small chart image. The chart is an SVG
       document — if WhatsApp declines the type, the text reply still
       carries the numbers, so the answer never depends on the image. */
    case "trend": {
      dbCalls.push("getRentAll", "sendDocument");
      const months = [];
      for (let i = -5; i <= 0; i++) {
        const d = new Date();
        d.setMonth(d.getMonth() + i);
        months.push(intents.monthKey(d));
      }
      const rows = await store.getRentAll();
      const series = intents.trendSeries(rows || [], months);
      const last = series[series.length - 1];
      const prev = series[series.length - 2];
      const delta = prev && prev.collected
        ? Math.round(((last.collected - prev.collected) / prev.collected) * 100)
        : null;
      const svg = charts.trendChartSvg(series);
      await meta.sendDocument(msg.from, "collected-trend.svg",
        Buffer.from(svg, "utf8"), "image/svg+xml");
      return {
        reply: "Collected by month — " + last.month + ": " + intents.fmtINR(last.collected) +
          (delta == null ? "" : " (" + (delta >= 0 ? "+" : "") + delta + "% vs " + prev.month + ")") +
          ". Chart attached.",
        dbCalls,
      };
    }

    case "digest-preview": {
      dbCalls.push("digestData");
      const text = await buildAndSendDigest(deps, null, true);
      return { reply: text, dbCalls };
    }

    default:
      return { reply: intents.HELP_TEXT, dbCalls };
  }
}

/* Camera-event ingestion (OD-3 D4, extended OD-5): the manager view and
   the edge box post compact descriptors — an unmatched face, a headcount,
   or a person detection — never frames, never identities. Gated by the
   edge shared secret (EDGE_EVENT_TOKEN, falling back to the webhook's
   verify token). Evaluation is inline here (the meter-photo case
   precedent) plus the digest tick for time-based rules; single-process,
   no locks — acceptable at one property, a documented limitation. Every
   outcome is a 200 with a reason: a camera event can never 500 the
   service. */

/* ISO 8601 timestamp as sent by the edge box (Frigate event time). */
function isIsoTimestamp(v) {
  return typeof v === "string" && !Number.isNaN(new Date(v).getTime());
}

async function handleCameraEvent(body, deps) {
  const event = body && typeof body === "object" ? body : {};

  /* The OD-5 person event (Frigate entrance-zone detection). The widened
     schema is validated here; snapshotPath is the path on the edge box —
     accepted and dropped, never fetched, never sent. */
  let personEvent = null;
  if (event.type === "person") {
    if (!event.propertyId || event.zone !== "entrance") {
      return { ok: true, alerted: false, reason: "bad-event" };
    }
    if (event.timestamp != null && !isIsoTimestamp(event.timestamp)) {
      return { ok: true, alerted: false, reason: "bad-event" };
    }
    /* The alert wording names the property; a failed lookup degrades to
       the generic phrase rather than failing the event. */
    let propertyName = null;
    if (deps.store.getPropertyName) {
      try { propertyName = await deps.store.getPropertyName(event.propertyId); }
      catch (_) { propertyName = null; }
    }
    personEvent = {
      type: "person",
      propertyId: event.propertyId,
      zone: event.zone,
      timestamp: event.timestamp || null,
      count: event.count,
      propertyName: propertyName || null,
    };
  }

  const result = await alerts.ingestCameraEvent(deps, personEvent || {
    type: event.type,
    propertyId: event.propertyId,
    count: event.count,
  });
  return { ok: true, alerted: result.alerted, reason: result.reason || null };
}

/* Digest: the buildDigest exception list over live data, sent as a
   template message (bot-initiated). With preview=true it returns the
   text instead of sending (the owner's in-window "digest" question). */
async function buildAndSendDigest(deps, ownerPhone, preview) {
  const { store, meta, now } = deps;
  const month = intents.thisMonth();
  const at = now();
  const [rentRows, complaints, readings, tenants, attendance] = await Promise.all([
    store.getRentAll(), store.getComplaints(), store.getReadings(), store.getTenants(),
    store.getAttendanceForDay ? store.getAttendanceForDay(at.toISOString().slice(0, 10)) : Promise.resolve([]),
  ]);
  const exceptions = intents.buildDigestExceptions({
    rentRows: rentRows || [], complaints: complaints || [],
    readings: readings || [], tenants: tenants || [],
    attendance: attendance || [],
  }, at.toISOString());
  const text = intents.digestText(exceptions, month);
  if (!preview && ownerPhone) {
    await meta.sendTemplate(ownerPhone, "daily_digest", "en", [text]);
  }
  return text;
}

/* 09:00 scheduler; one process = one scheduler, no locks. Ticks every
   minute and fires once per 9am hour in the server's local time. */
function startDigestSchedule(deps, ownerPhone, log) {
  let lastRun = "";
  const timer = setInterval(() => {
    const d = new Date();
    if (d.getHours() !== 9) return;
    const key = d.toISOString().slice(0, 13);
    if (lastRun === key) return;
    lastRun = key;
    buildAndSendDigest(deps, ownerPhone, false)
      .catch((err) => (log || console.error)("digest failed:", err.message));
  }, 60 * 1000);
  return timer;
}

function makeApp(env, overrides) {
  const o = overrides || {};
  const serverCfg = loadServerConfig(env);
  const doFetch = o.fetchImpl || ((url, opts) => fetch(url, opts));
  const store = o.store || makeStore(env, o.fetchImpl);
  const meta = o.meta || makeMeta(env, o.fetchImpl);
  const now = o.now || (() => new Date());

  /* D4 OCR provider: wired only when its environment is present. Without
     it the pipeline degrades to D3 intake (photo stored, reading stays
     submitted for manual entry) — never a guessed value. */
  let ocrProvider = null;
  if (env.OCR_PROVIDER_URL && env.OCR_API_KEY) {
    ocrProvider = o.ocrProvider || ocr.defaultProvider(env, o.fetchImpl);
  }

  /* Storage upload for meter photos (the private meter-photos bucket
     from D1). Uses the service-role key — the photo is evidence read
     back later by reviewers, never by tenants directly. */
  if (!store.uploadPhoto) {
    store.uploadPhoto = async (path, bytes, mimeType) => {
      const res = await doFetch(env.SUPABASE_URL + "/storage/v1/object/meter-photos/" + path, {
        method: "POST",
        headers: {
          "apikey": env.SUPABASE_SERVICE_ROLE_KEY,
          "Authorization": "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
          "Content-Type": mimeType || "application/octet-stream",
          "x-upsert": "true",
        },
        body: bytes,
      });
      if (!res.ok) throw new Error("storage upload failed: " + res.status);
    };
  }

  /* OD-3 D4 alert config: inert unless the operator flips both the
     template-approval flag (after Meta approves) and the recipient.
     Budget is the daily send cap per rule. */
  const alertCfg = {
    templatesApproved: env.WHATSAPP_ALERT_TEMPLATES_APPROVED === "true",
    ownerPhone: env.WHATSAPP_OWNER_PHONE || null,
    budget: Number(env.WHATSAPP_ALERT_DAILY_BUDGET) > 0
      ? Number(env.WHATSAPP_ALERT_DAILY_BUDGET)
      : alerts.DEFAULT_DAILY_BUDGET,
  };

  const deps = { store, meta, now, ocrProvider, alerts: alertCfg };

  async function handler(req, res) {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const pathname = req.url.split("?")[0];
    if (pathname !== "/webhook" && pathname !== "/camera-event") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }

    if (req.method === "GET") {
      const u = new URL(req.url, "http://x");
      if (u.searchParams.get("hub.verify_token") === serverCfg.verifyToken) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(u.searchParams.get("hub.challenge") || "");
      } else {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
      }
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }

    let raw;
    try { raw = await readBody(req); }
    catch (_) { res.writeHead(400, { "content-type": "text/plain" }); res.end("bad body"); return; }

    if (pathname === "/camera-event") {
      /* The edge box's shared secret (EDGE_EVENT_TOKEN, falling back to
         the verify token when unset) — not Meta's HMAC (this call does
         not come from Meta). A wrong token is a flat 401 before parsing. */
      if (req.headers["x-camera-token"] !== serverCfg.edgeToken) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      let evt;
      try { evt = JSON.parse(raw.toString("utf8")); }
      catch (_) { res.writeHead(400, { "content-type": "text/plain" }); res.end("bad json"); return; }
      /* A thrown evaluation error (e.g. a Meta 401 during a failed send)
         must not escape and terminate the process: answer 502 — the edge
         box treats that as "retry later" — and keep serving. */
      try {
        const out = await handleCameraEvent(evt, deps);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (err) {
        (o.log || console.error)("handler error (route camera-event):", err.message);
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("camera-event failed");
      }
      return;
    }

    if (!signatureOk(raw, req.headers["x-hub-signature-256"], serverCfg.appSecret)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("invalid signature");
      return;
    }

    let parsed;
    try { parsed = JSON.parse(raw.toString("utf8")); }
    catch (_) { res.writeHead(400, { "content-type": "text/plain" }); res.end("bad json"); return; }

    try {
      const out = await handleMessage(parsed, deps);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, reply: out.reply }));
    } catch (err) {
      (o.log || console.error)("handler error:", err.message);
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("error");   // Meta redelivers on 5xx — the retry is theirs
    }
  }

  return { handler, deps, handleMessage, buildAndSendDigest, startDigestSchedule, handleCameraEvent };
}

function startServer(env, port, overrides) {
  const app = makeApp(env, overrides);
  const server = http.createServer(app.handler);
  if (port !== 0 && port !== null && port !== undefined) {
    server.listen(port, () => console.log("whatsapp webhook service on :" + port));
  }
  return { server, app };
}

module.exports = { makeApp, startServer, signatureOk, readBody, loadServerConfig, REQUIRED_KEYS };
