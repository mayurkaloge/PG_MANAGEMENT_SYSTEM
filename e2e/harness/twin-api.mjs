/* OD-4 D2/D3 — twin REST surface for specs.
   Every DB assertion and cross-role API call goes through the twin gateway
   (Supabase wire protocol over local Postgres with real RLS). Two identity
   modes:
     * service role — BYPASSRLS, what the WhatsApp store uses; for asserting
       raw row state ("via twin DB query" in the spec's ACs).
     * a persona session — real access tokens from the gateway's auth, for
       asserting RLS as the enforcement point from the caller's side.
   No direct psql here on purpose: the gateway IS the app's only door to the
   database, so asserting through it asserts what the app can actually do. */
"use strict";

export function twinApi(tw) {
  function headers(token) {
    /* supabase-js wire shape: apikey is always the ANON key; a persona
       session rides the Authorization header. Sending the service key as
       apikey here would make the gateway treat every call as service-role
       (BYPASSRLS) and silently defeat the RLS assertions. */
    const h = {
      "apikey": token ? tw.anonKey : tw.serviceKey,
      "Authorization": "Bearer " + (token || tw.serviceKey),
      "Content-Type": "application/json",
    };
    return h;
  }

  async function rest(method, path, body, token) {
    const res = await fetch(tw.gatewayUrl + path, {
      method,
      headers: headers(token),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { status: res.status, ok: res.ok, data };
  }

  function qs(filters) {
    const p = new URLSearchParams();
    for (const k in (filters || {})) p.set(k, filters[k]);
    return p.toString();
  }

  return {
    rest,
    async select(table, filters, columns) {
      const p = new URLSearchParams();
      for (const k in (filters || {})) p.set(k, filters[k]);
      p.set("select", columns || "*");
      return rest("GET", "/rest/v1/" + table + "?" + p.toString());
    },

    async insert(table, row, token) {
      return rest("POST", "/rest/v1/" + table, row, token);
    },
    async patch(table, filters, row, token) {
      return rest("PATCH", "/rest/v1/" + table + "?" + qs(filters), row, token);
    },
    async del(table, filters, token) {
      return rest("DELETE", "/rest/v1/" + table + "?" + qs(filters), undefined, token);
    },
    async rpc(fn, args, token) {
      return rest("POST", "/rest/v1/rpc/" + fn, args || {}, token);
    },

    /* staff session: password grant → access token (the same call
       supabase-js makes from the browser) */
    async staffToken(role) {
      const p = tw.personas[role];
      const res = await rest("POST", "/auth/v1/token?grant_type=password",
        { email: p.email, password: p.password }, tw.anonKey);
      if (!res.ok) throw new Error("staff sign-in failed for " + role + ": " + JSON.stringify(res.data));
      return res.data.access_token;
    },

    /* tenant session: OTP request → the twin's OTP probe (the twin's
       "SMS carrier": the code is read back directly, spec risk note) → verify */
    async tenantToken(personaKey) {
      const p = tw.personas[personaKey];
      const sent = await rest("POST", "/auth/v1/otp", { phone: p.phone }, tw.anonKey);
      if (!sent.ok) throw new Error("otp request failed: " + JSON.stringify(sent.data));
      const probe = await rest("GET", "/auth/v1/twin-otp?phone=" + p.phone, undefined, tw.anonKey);
      if (!probe.ok) throw new Error("no OTP issued for " + p.phone + ": " + JSON.stringify(probe.data));
      const verified = await rest("POST", "/auth/v1/verify",
        { phone: p.phone, token: probe.data.code }, tw.anonKey);
      if (!verified.ok) throw new Error("otp verify failed: " + JSON.stringify(verified.data));
      return verified.data.access_token;
    },
  };
}
