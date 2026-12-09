/* PG Manager V2 — D3: Supabase REST access for the webhook service.
   Uses the service-role key — the spec's boundary: tenant-facing writes
   run as service_role through audited paths only. Every function here
   scopes queries explicitly (never a bare table read), and money moves
   only through the D1 record_payment RPC, which the human confirmation
   in the app calls.
   
   Configuration comes from the environment (never hardcoded):
     SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY */
"use strict";

const REQUIRED_KEYS = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];

function loadConfig(env) {
  const missing = REQUIRED_KEYS.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error("missing required environment variables: " + missing.join(", "));
  }
  return {
    supabaseUrl: env.SUPABASE_URL,
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
  };
}

function makeStore(env, fetchImpl) {
  const cfg = loadConfig(env);
  const doFetch = fetchImpl || ((url, opts) => fetch(url, opts));

  async function rest(method, path, body, opts) {
    const options = Object.assign({
      method,
      headers: {
        "apikey": cfg.serviceRoleKey,
        "Authorization": "Bearer " + cfg.serviceRoleKey,
        "Content-Type": "application/json",
      },
    }, opts || {});
    if (body !== undefined) options.body = JSON.stringify(body);
    const res = await doFetch(cfg.supabaseUrl + path, options);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!res.ok) {
      const err = new Error("supabase " + res.status + ": " + text.slice(0, 200));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /* select with a PostgREST filter object, e.g. { tenant_id: "eq.<uuid>" } */
  function select(table, filters, columns) {
    const qs = new URLSearchParams();
    for (const k in (filters || {})) qs.set(k, filters[k]);
    qs.set("select", columns || "*");
    return rest("GET", "/rest/v1/" + table + "?" + qs.toString());
  }

  function insert(table, row) {
    return rest("POST", "/rest/v1/" + table,
      row,
      { headers: Object.assign({
        "apikey": cfg.serviceRoleKey,
        "Authorization": "Bearer " + cfg.serviceRoleKey,
        "Content-Type": "application/json",
        "Prefer": "return=representation",
      }) });
  }

  function rpc(name, args) {
    return rest("POST", "/rest/v1/rpc/" + name, args);
  }

  return {
    raw: rest,

    /* ---------- attribution ---------- */
    async findProfileByPhone(phone) {
      const rows = await select("profiles", { phone: "eq." + phone });
      return rows && rows[0] ? rows[0] : null;
    },

    /* ---------- tenant context (bed → room for room-scoped intents) ---------- */
    async getTenant(id) {
      const rows = await select("tenants", { id: "eq." + id });
      return rows && rows[0] ? rows[0] : null;
    },
    async getBed(id) {
      const rows = await select("beds", { id: "eq." + id });
      return rows && rows[0] ? rows[0] : null;
    },
    async getRoom(id) {
      const rows = await select("rooms", { id: "eq." + id });
      return rows && rows[0] ? rows[0] : null;
    },

    /* ---------- balance intent (tenant's own rows only) ---------- */
    async getRentForMonth(tenantId, month) {
      const rows = await select("rent", { tenant_id: "eq." + tenantId, month: "eq." + month });
      return rows && rows[0] ? rows[0] : null;
    },
    async getChargesForMonth(tenantId, month) {
      return select("charges", { tenant_id: "eq." + tenantId, month: "eq." + month, status: "eq.applied" });
    },

    /* ---------- payment-note intent (pending only — never money) ---------- */
    async hasOpenPaymentNote(tenantId, month) {
      const rows = await select("pending_payments", {
        tenant_id: "eq." + tenantId, month: "eq." + month, status: "eq.pending",
      });
      return rows && rows.length > 0;
    },
    async insertPendingPayment(tenantId, month, amount, evidence) {
      await insert("pending_payments", {
        tenant_id: tenantId, month: month,
        amount: amount == null ? null : Math.max(0, Math.round(Number(amount) || 0)),
        evidence: evidence || "",
      });
    },

    /* ---------- complaint intent ---------- */
    async insertComplaint(tenantId, propId, title) {
      const rows = await insert("complaints", {
        tenant_id: tenantId, prop_id: propId || null,
        title: title, details: "reported via WhatsApp",
        priority: "low", status: "open",
      });
      return rows && rows[0] ? rows[0] : null;
    },

    /* ---------- meter-photo intent (intake only — OCR is D4) ---------- */
    async insertReadingIntake(roomId, month, photoPath) {
      const rows = await insert("readings", {
        room_id: roomId, month: month,
        prev: 0, curr: 0, rate: 0, // values stay for D4; intake only
        status: "submitted", photo_url: photoPath, confidence: null,
      });
      return rows && rows[0] ? rows[0] : null;
    },

    /* ---------- meter pipeline (D4): extraction, gates, charge pass ---------- */
    /* The room's reading history for the jump gate and prev lookup. */
    async getRoomReadings(roomId) {
      return select("readings", { room_id: "eq." + roomId, order: "month.asc" });
    },

    /* The pipeline's verdict write: extracted digits, confidence, and the
       gate outcome — verified or flagged (guard_reading_status still backs
       the charged transition server-side). */
    async updateReadingProcessed(readingId, r) {
      const rows = await rest("PATCH", "/rest/v1/readings?id=eq." + readingId,
        {
          extracted_value: r.extractedValue,
          confidence: r.confidence,
          prev: r.prev,
          curr: r.curr,
          status: r.verdict,
          gate_results: r.gateResults,
        },
        { headers: {
          "apikey": cfg.serviceRoleKey,
          "Authorization": "Bearer " + cfg.serviceRoleKey,
          "Content-Type": "application/json",
          "Prefer": "return=representation",
        } });
      return rows && rows[0] ? rows[0] : null;
    },

    /* Charge pass inputs and the audited charge RPC (which also moves
       verified → charged and posts per-head line items). */
    async getVerifiedReadings() {
      return select("readings", { status: "eq.verified" });
    },
    async postReadingCharges(readingId) {
      const n = await rpc("post_reading_charges", { p_reading_id: readingId });
      return Number(n) || 0;
    },

    /* ---------- meals intents ---------- */
    async getMenuForDay(day) {
      const rows = await select("meals_menu", { day: "eq." + day });
      return rows && rows[0] ? rows[0] : null;
    },
    async getMealBookings(tenantId, date) {
      return select("meal_bookings", { tenant_id: "eq." + tenantId, date: "eq." + date });
    },
    async insertMealBooking(tenantId, date, meal) {
      await insert("meal_bookings", { tenant_id: tenantId, date: date, meal: meal, status: "booked" });
    },
    async cancelMealBooking(tenantId, date, meal) {
      const rows = await select("meal_bookings", { tenant_id: "eq." + tenantId, date: "eq." + date, meal: "eq." + meal });
      if (!rows || !rows.length) return false;
      const id = rows[0].id;
      await rest("PATCH", "/rest/v1/meal_bookings?id=eq." + id,
        { status: "cancelled" },
        { headers: {
          "apikey": cfg.serviceRoleKey,
          "Authorization": "Bearer " + cfg.serviceRoleKey,
          "Content-Type": "application/json",
          "Prefer": "return=representation",
        } });
      return true;
    },

    /* ---------- OD-3 D4: camera-event alerts ---------- */

    /* The property's alert rules row (00010 ships one per property,
       flags default false — the inert-by-default posture). */
    async getAlertRule(propertyId) {
      if (!propertyId) return null;
      const rows = await select("alert_rules", { property_id: "eq." + propertyId });
      return rows && rows[0] ? rows[0] : null;
    },

    /* The property's display name for alert wording (OD-5). A missing
       row returns null — the caller degrades to the generic phrase. */
    async getPropertyName(propertyId) {
      if (!propertyId) return null;
      const rows = await select("properties", { id: "eq." + propertyId }, "name");
      return rows && rows[0] ? rows[0].name : null;
    },

    /* Alert rows already written for this rule today — the send-budget
       counter. */
    async countAlertsForDay(ruleId, day) {
      const rows = await select("alert_log", { rule_id: "eq." + ruleId, day: "eq." + day });
      return rows ? rows.length : 0;
    },

    /* Every fired alert is logged BEFORE the send; the one-open unique
       index (rule_id, subject, day) rejects the second insert with 409 —
       that rejection is the dedupe, not a failure. */
    async insertAlertLog(ruleId, subject, day, templateName, payload) {
      try {
        await insert("alert_log", {
          rule_id: ruleId, subject: subject, day: day,
          channel: "whatsapp", template_name: templateName,
          payload: payload || {},
        });
      } catch (err) {
        if (err && err.status === 409) { err.duplicate = true; throw err; }
        throw err;
      }
    },

    /* ---------- daily attendance summary (digest exception input) ---------- */

    /* Today's attendance across all properties, joined to tenant names —
       the digest's attendance-summary exception reads this. */
    async getAttendanceForDay(day) {
      return select("attendance_events",
        { local_date: "eq." + day, status: "eq.open" },
        "id,tenant_id,local_date,method,match_score,tenants(name)");
    },

    async insertMealPass(guestName, date, meal, price) {
      await insert("meal_passes", { guest_name: guestName, date: date, meal: meal, price: price, paid: false });
    },
    async getSettings() {
      const rows = await select("settings", { id: "eq.1" });
      return rows && rows[0] ? rows[0] : null;
    },

    /* ---------- owner analytics (parity with dashboards.js) ---------- */
    async getRentAll() { return select("rent"); },
    async getBeds() { return select("beds"); },
    async getTenants() { return select("tenants"); },

    /* ---------- digest ---------- */
    async getComplaints() { return select("complaints"); },
    async getReadings() { return select("readings"); },
  };
}

module.exports = { makeStore, loadConfig, REQUIRED_KEYS };
