/* OD-4 D1 — Supabase-compatible HTTP gateway for the digital twin.
   Speaks the three wire protocols the PWA and the WhatsApp service use:
     /auth/v1/*    — supabase-js GoTrue: token?grant_type=password, otp,
                     verify, user, logout (flat session body — see note below)
     /rest/v1/*    — PostgREST: table CRUD with eq/neq/gt/gte/lt/lte/is/like
                     filters, order, /rpc/<fn>, Prefer return=representation
     /storage/v1/* — object upload (x-upsert) and object/sign signed URLs
   over the LOCAL twin Postgres (pgm_twin on :5433).

   NOT a mock: every /rest/v1 request runs inside a transaction as the real
   `authenticated` role with request.jwt.claim.sub pinned, so the migrations'
   actual RLS policies (supabase/migrations/00003_rls.sql) are the
   enforcement point — exactly the property OD-4's specs assert against.
   service-role-key requests run as `service_role` (BYPASSRLS), matching the
   WhatsApp store's contract.

   The supabase-js session xform only recognises a FLAT body carrying
   access_token + refresh_token + expires_in (verified against the vendored
   bundle; nested {session} is ignored) — mirrors dev/stub-server.js.

   TWIN-ONLY: holds no production data and accepts no production keys.
   Run: node gateway.mjs [port]   (default from config.json) */
"use strict";

import http from "node:http";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";

/* PostgREST wire format for date/time/numeric columns. node-pg's default
   parsers hand back JS Date objects and strings; JSON-serializing those
   gives time-qualified ISO stamps the app's date-string handling
   (e.g. joinedOn + "T00:00:00") can't parse — production Supabase sends
   plain column strings and JSON numbers, so the twin mirrors that. */
pg.types.setTypeParser(1082, (v) => v);                            // date
pg.types.setTypeParser(1083, (v) => v);                            // time
pg.types.setTypeParser(1114, (v) => v && v.replace(" ", "T"));     // timestamp
pg.types.setTypeParser(1184, (v) => v && v.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")); // timestamptz
pg.types.setTypeParser(1700, Number);                              // numeric
pg.types.setTypeParser(20, Number);                                // int8

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(path.join(here, "config.json"), "utf8"));

/* Persona credentials live in config.json (spec D1: "ports, DB name, persona
   credentials, and the perf budgets"). Twin-only identities — never any
   production account. userId → { email, phone, password }. */
const PASSWORDS = {};
for (const key of Object.keys(cfg.personas)) {
  const p = cfg.personas[key];
  PASSWORDS[p.userId] = { email: p.email || null, phone: p.phone || null, password: p.password };
}

const PORT = Number(process.argv[2] || process.env.TWIN_GATEWAY_PORT || cfg.ports.gateway);
const DB = `postgresql://127.0.0.1:${cfg.ports.postgres}/${cfg.db.name}`;
/* The anon key gates nothing in the twin; it exists because supabase-js
   requires one to construct a client. */
const VALID_KEYS = new Set([cfg.keys.anonKey, cfg.keys.serviceRoleKey]);
const SESSION_TTL_S = 3600;

/* ---------- state ---------- */
const sessions = new Map();      // access token → { userId, exp }
const refreshTokens = new Map(); // refresh token → userId
const otpCodes = new Map();      // phone → code (the twin's "SMS carrier")
const signedUrls = new Map();    // token → { bucket, path }
const objectBytes = new Map();   // bucket/path → { bytes, mime }

/* ---------- pg ---------- */
/* A pool, not a shared client: every /rest/v1 request runs inside a
   transaction on its own checked-out connection (begin / set_config /
   set local role). A single shared client lets concurrent requests
   interleave on one connection — another request's commit or rollback
   drops this transaction's role and jwt-claim context mid-flight, so
   writes randomly run with auth.uid() = null (RLS 42501) or without RLS
   at all (null-actor rows). The app's reconnect burst and 5s sync poll
   make concurrency the normal case, not the exception. */
let pgPool = null;
async function pg_() {
  if (!pgPool) pgPool = new pg.Pool({ connectionString: DB, max: 8 });
  return pgPool;
}

async function withTx_(pool, setup, fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    for (const s of setup) await c.query(s.q, s.params);
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (err) {
    try { await c.query("rollback"); } catch (_) { /* connection already gone */ }
    throw err;
  } finally {
    c.release();
  }
}

/* ---------- wire helpers ---------- */
function send(res, status, body, headers) {
  const h = Object.assign({ "content-type": "application/json" }, headers || {});
  if (body === undefined || body === null) {
    res.writeHead(status, h);
    res.end();
    return;
  }
  res.writeHead(status, h);
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
/* 204 without a body: supabase-js parses an empty 200 as a session-less ok. */
function noBody(res, status) {
  res.writeHead(status, h_(res));
  res.end();
}
function h_(_res) { return { "content-type": "application/json" }; }
function restError(res, status, message, code) {
  send(res, status, { message, code: code || String(status), details: null, hint: null });
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > (limit || 5 * 1024 * 1024)) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function apiKeyOf(req) {
  const h = req.headers["apikey"] || "";
  const auth = req.headers["authorization"] || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return h || bearer;
}

/* ---------- auth ---------- */
function userSync(id) { return PASSWORDS[id] || null; }

function newSession(userId) {
  const access = "twin-" + crypto.randomUUID();
  const refresh = "twin-r-" + crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  sessions.set(access, { userId, exp });
  refreshTokens.set(refresh, userId);
  const meta = userSync(userId) || {};
  return {
    access_token: access, refresh_token: refresh, token_type: "bearer",
    expires_in: SESSION_TTL_S, expires_at: exp,
    user: {
      id: userId, aud: "authenticated", role: "authenticated",
      email: meta.email || null, phone: meta.phone || null,
    },
  };
}

function passwordFor(userId) {
  const rec = userSync(userId);
  return rec ? rec.password : null;
}

async function uidFromReq(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  const tok = auth.slice(7);
  const s = sessions.get(tok);
  if (!s || s.exp < Math.floor(Date.now() / 1000)) return null;
  return s.userId;
}

async function handleAuth(req, res, url, body) {
  const p = url.pathname;

  /* password grant — staff sign-in */
  if (req.method === "POST" && p === "/auth/v1/token") {
    const grant = url.searchParams.get("grant_type");
    if (grant === "refresh_token") {
      const uid = refreshTokens.get(body.refresh_token);
      if (!uid) return restError(res, 400, "Invalid refresh token", "refresh_token_not_found");
      return send(res, 200, newSession(uid));
    }
    if (grant !== "password") return restError(res, 400, "grant not supported");
    const c = await pg_();
    const r = await c.query("select id, email, phone from auth.users where email = $1", [body.email || ""]);
    const u = r.rows[0];
    /* Twin persona passwords are checked in application space (auth.users
       carries no secret column in the twin). */
    if (!u || body.password !== passwordFor(u.id)) {
      return restError(res, 400, "Invalid login credentials", "invalid_credentials");
    }
    return send(res, 200, newSession(u.id));
  }

  /* phone OTP — tenant sign-in, two steps */
  if (req.method === "POST" && p === "/auth/v1/otp") {
    const phone = String(body.phone || "").replace(/\D/g, "");
    const c = await pg_();
    const r = await c.query("select id from auth.users where phone = $1", [phone]);
    if (!r.rows[0]) return restError(res, 400, "This number is not on the PG's file.", "user_not_found");
    const code = String(Math.floor(100000 + Math.random() * 900000));
    otpCodes.set(phone, code);
    /* supabase-js treats any 200 as send-ok; no SMS carrier exists here. */
    return send(res, 200, {});
  }

  if (req.method === "POST" && p === "/auth/v1/verify") {
    const phone = String(body.phone || "").replace(/\D/g, "");
    const code = String(body.token || "").replace(/\D/g, "");
    const expected = otpCodes.get(phone);
    if (!expected || code !== expected) {
      return restError(res, 400, "That code did not match.", "otp_expired");
    }
    otpCodes.delete(phone);
    const c = await pg_();
    const r = await c.query("select id from auth.users where phone = $1", [phone]);
    if (!r.rows[0]) return restError(res, 400, "This number is not on the PG's file.", "user_not_found");
    return send(res, 200, newSession(r.rows[0].id));
  }

  /* TWIN-ONLY probe: the last OTP issued per phone. A real Supabase would
     SMS this code; the twin hands it to the test fixture directly (spec:
     "the twin reads OTPs directly from the twin DB"). Never present in
     production — the route exists nowhere else. */
  if (req.method === "GET" && p === "/auth/v1/twin-otp") {
    const phone = String(url.searchParams.get("phone") || "").replace(/\D/g, "");
    const code = otpCodes.get(phone);
    if (!code) return restError(res, 404, "no OTP issued for this phone", "no_otp");
    return send(res, 200, { code });
  }

  if (req.method === "GET" && p === "/auth/v1/user") {
    const uid = await uidFromReq(req);
    if (!uid) return restError(res, 401, "no session", "bad_jwt");
    const meta = userSync(uid) || {};
    return send(res, 200, { id: uid, email: meta.email || null, phone: meta.phone || null, aud: "authenticated", role: "authenticated" });
  }

  if (req.method === "POST" && p === "/auth/v1/logout") {
    const tok = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    sessions.delete(tok);
    return noBody(res, 204);
  }

  return restError(res, 404, "auth route not twin-implemented: " + p);
}

/* ---------- PostgREST ---------- */
function parseFilters(searchParams) {
  const filters = [];
  for (const [k, v] of searchParams) {
    if (k === "select" || k === "order" || k === "limit" || k === "offset") continue;
    const m = v.match(/^(eq|neq|gt|gte|lt|lte|is|like|ilike)\.(.*)$/s);
    if (m) filters.push({ col: k, op: m[1], val: m[2] });
  }
  return filters;
}

function quoteLiteral(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return "array[" + v.map((x) => "'" + String(x).replace(/'/g, "''") + "'").join(",") + "]::text[]";
  if (typeof v === "object") {
    /* jsonb payloads (e.g. gate_results) go in as explicit json */
    return "$$json$$" + JSON.stringify(v).replace(/\$\$json\$\$/g, "") + "$$json$$::jsonb";
  }
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function ident(name) { return '"' + String(name).replace(/"/g, "") + '"'; }

/* RPC arguments have no column type to consult, so a JSON number array is
   ambiguous: PostgREST resolves it from the function signature (e.g.
   match_face's p_embedding double precision[]). Cast to the parameter's
   actual array type by looking up the function signature; text[] stays the
   fallback for anything we can't resolve. */
const rpcArgTypes = new Map(); // fn → { arg → udt_name }
async function rpcArgTypesOf(c, fn) {
  if (!rpcArgTypes.has(fn)) {
    /* specific_name is proname suffixed with the OID (match_face_29006),
       so resolve it through routines where routine_name is the bare name */
    const r = await c.query(
      "select p.parameter_name, p.data_type, p.udt_name from information_schema.parameters p" +
      " join information_schema.routines r on r.specific_name = p.specific_name and r.specific_schema = p.specific_schema" +
      " where r.routine_name = $1 and r.routine_schema = 'public' and p.parameter_name is not null",
      [fn]
    );
    rpcArgTypes.set(fn, Object.fromEntries(r.rows.map((x) => [x.parameter_name, { data_type: x.data_type, udt_name: x.udt_name }])));
  }
  return rpcArgTypes.get(fn);
}

async function quoteRpcArg(c, fn, k, v) {
  if (Array.isArray(v) && v.length && typeof v[0] === "number") {
    const types = await rpcArgTypesOf(c, fn);
    const t = types[k];
    /* information_schema reports arrays as data_type ARRAY with udt_name
       _float8 (the array type); the cast target is the ELEMENT type. */
    const cast = t && t.data_type === "ARRAY" ? t.udt_name.slice(1) + "[]" : t || "text";
    return "array[" + v.map((x) => "'" + String(x).replace(/'/g, "''") + "'").join(",") + "]::" + cast;
  }
  return quoteLiteral(v);
}

function buildWhere(filters) {
  if (!filters.length) return "true";
  return filters.map((f) => {
    const col = ident(f.col);
    if (f.op === "is") return `${col} is ${f.val}`;   // is.null / is.true
    const lit = quoteLiteral(f.val);
    switch (f.op) {
      case "eq": return `${col} = ${lit}`;
      case "neq": return `${col} <> ${lit}`;
      case "gt": return `${col} > ${lit}`;
      case "gte": return `${col} >= ${lit}`;
      case "lt": return `${col} < ${lit}`;
      case "lte": return `${col} <= ${lit}`;
      case "like": return `${col} like ${lit}`;
      case "ilike": return `${col} ilike ${lit}`;
      default: throw new Error("unsupported operator: " + f.op);
    }
  }).join(" and ");
}

/* Every request runs in its own transaction:
     set local request.jwt.claim.sub = <uid>  — auth.uid() reads this
     set local role authenticated             — the real RLS subject
   so policies in 00003_rls.sql evaluate exactly as they would on Supabase.
   (The wallet of a connection is reset by the transaction end: `set local`
   and set_config(..., true) are both transaction-scoped.) */
async function withAuthedTx(uid, fn) {
  const pool = await pg_();
  return withTx_(pool, [
    { q: "select set_config('request.jwt.claim.sub', $1, true)", params: [uid || ""] },
    { q: "set local role authenticated" },
  ], fn);
}

/* service-role requests (the WhatsApp store) run as service_role: BYPASSRLS,
   matching the Supabase contract the store documents. */
async function withServiceTx(fn) {
  const pool = await pg_();
  return withTx_(pool, [{ q: "set local role service_role" }], fn);
}

function camelToSnake(s) { return s.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase()); }
function toSnakeRow(rec) {
  const o = {};
  for (const k in rec) o[camelToSnake(k)] = rec[k];
  return o;
}

/* PostgREST casts every JSON body value to the target column's type.
   node-pg's literal path turns JS arrays into Postgres array literals —
   right for true array columns (_uuid, _float8) but wrong for jsonb
   columns like complaints.notes. So the serializers below take the
   column's udt into account, resolved (and cached) from the schema. */
const colTypeCache = new Map();
async function jsonbColsOf(c, table) {
  if (!colTypeCache.has(table)) {
    const r = await c.query(
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 and udt_name in ('jsonb','json')",
      [table]
    );
    colTypeCache.set(table, new Set(r.rows.map((x) => x.column_name)));
  }
  return colTypeCache.get(table);
}

async function quoteFor(c, table, col, v) {
  /* jsonb columns accept arrays AND plain objects as jsonb literals — a
     nested object (e.g. meter gate_results {failed:[…], units, …}) would
     otherwise hit quoteLiteral and reach Postgres as a bare {…} string,
     which is a SQL syntax error. */
  const isJsonb = (Array.isArray(v) || (v && typeof v === "object")) && (await jsonbColsOf(c, table)).has(col);
  if (isJsonb) {
    /* jsonb column: emit a jsonb literal, not a Postgres array literal */
    return "$json$" + JSON.stringify(v).replace(/\$\$json\$\$/g, "") + "$json$::jsonb";
  }
  return quoteLiteral(v);
}

async function buildInsert(c, table, row) {
  const keys = Object.keys(row);
  if (!keys.length) throw new Error("empty insert");
  const cols = keys.map(ident).join(", ");
  const lits = await Promise.all(keys.map((k) => quoteFor(c, table, k, row[k])));
  const vals = lits.join(", ");
  return `insert into ${ident(table)} (${cols}) values (${vals})`;
}

function mapPgError(err) {
  /* 42501 = insufficient_privilege (RLS denial) — exactly what the app's
     classifyError() looks for; 23505 = unique violation (one-active-per-bed,
     one-open-attendance); P0001 = plpgsql raise (guard messages). */
  if (err && err.code === "42501") return 403;
  if (err && err.code === "23505") return 409;
  if (err && err.code === "23514") return 422;
  if (err && err.code === "23503") return 409;
  if (err && err.code === "22P02") return 400;
  if (err && err.code === "P0001") return 400;
  if (err && err.code === "P0002") return 404;
  return 400;
}

async function handleRest(req, res, url, body) {
  const key = apiKeyOf(req);
  if (!VALID_KEYS.has(key)) {
    return restError(res, 401, "Invalid API key", "invalid_api_key");
  }
  const isService = key === cfg.keys.serviceRoleKey;
  const uid = isService ? null : await uidFromReq(req);
  if (!isService && !uid) {
    /* The app never calls unauthenticated; refuse clearly. */
    return restError(res, 401, "sign in first", "anonymous_access_disabled");
  }
  const runner = isService ? withServiceTx : (cb) => withAuthedTx(uid, cb);

  /* ---------- RPC ---------- */
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    const fn = url.pathname.replace("/rest/v1/rpc/", "").split("/")[0];
    try {
      const out = await runner(async (c) => {
        const keys = Object.keys(body || {});
        const args = await Promise.all(keys.map((k) => quoteRpcArg(c, fn, k, body[k])));
        const q = `select * from ${ident(fn)}(${args.join(", ")})`;
        const r = await c.query(q);
        /* PostgREST returns a scalar function's value as the JSON body
           directly — the app's rpc() helper hands data straight through. */
        if (r.rows.length === 1 && r.fields.length === 1 && r.rows[0][r.fields[0].name] !== null
            && typeof r.rows[0][r.fields[0].name] !== "object") {
          return r.rows[0][r.fields[0].name];
        }
        /* setof composite (match_face, set_face_consent) → row array. */
        return r.rows;
      });
      return send(res, 200, out === undefined ? null : out);
    } catch (err) {
      return restError(res, mapPgError(err), (err && err.message) || "rpc error", err.code || "PGRST000");
    }
  }

  const table = url.pathname.replace("/rest/v1/", "").split("/")[0];
  const filters = parseFilters(url.searchParams);
  const where = buildWhere(filters);
  const selectCols = url.searchParams.get("select");
  const order = url.searchParams.get("order");
  const limit = url.searchParams.get("limit");

  let orderBy = "";
  if (order) {
    const [col, opts] = order.split(".");
    const dir = opts && opts.includes("desc") ? " desc" : " asc";
    orderBy = ` order by ${ident(col)}${dir}`;
  }
  const limitSql = limit ? ` limit ${parseInt(limit, 10) || 0}` : "";
  const colsSql = selectCols && selectCols !== "*"
    ? selectCols.split(",").map((c) => ident(c.trim())).join(", ")
    : "*";

  try {
    if (req.method === "GET") {
      const rows = await runner(async (c) => {
        const r = await c.query(`select ${colsSql} from ${ident(table)} where ${where}${orderBy}${limitSql}`);
        return r.rows;
      });
      return send(res, 200, rows);
    }

    if (req.method === "POST") {
      if (!body || !Object.keys(body).length) return restError(res, 400, "empty insert body");
      const rows = await runner(async (c) => {
        const r = await c.query((await buildInsert(c, table, toSnakeRow(body))) + " returning " + colsSql);
        return r.rows;
      });
      return send(res, 201, rows);
    }

    if (req.method === "PATCH") {
      const patch = toSnakeRow(body || {});
      const keys = Object.keys(patch);
      if (!keys.length) return restError(res, 400, "empty patch body");
      const rows = await runner(async (c) => {
        const lits = await Promise.all(keys.map((k) => quoteFor(c, table, k, patch[k])));
        const sets = keys.map((k, i) => `${ident(k)} = ${lits[i]}`).join(", ");
        const r = await c.query(`update ${ident(table)} set ${sets} where ${where} returning ${colsSql}`);
        return r.rows;
      });
      return send(res, 200, rows);
    }

    if (req.method === "DELETE") {
      await runner(async (c) => {
        await c.query(`delete from ${ident(table)} where ${where}`);
        return [];
      });
      return noBody(res, 204);
    }

    return restError(res, 405, "method not supported");
  } catch (err) {
    return restError(res, mapPgError(err), (err && err.message) || "database error", err.code || "PGRST000");
  }
}

/* ---------- storage ---------- */
async function handleStorage(req, res, url, body, raw) {
  const key = apiKeyOf(req);
  if (!VALID_KEYS.has(key)) return restError(res, 401, "Invalid API key", "invalid_api_key");
  const isService = key === cfg.keys.serviceRoleKey;
  const uid = isService ? null : await uidFromReq(req);
  const runner = isService ? withServiceTx : (cb) => withAuthedTx(uid, cb);

  /* POST /storage/v1/object/<bucket>/<path> — upload (x-upsert true) */
  const up = url.pathname.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/);
  if (req.method === "POST" && up && up[1] !== "sign") {
    const bucket = decodeURIComponent(up[1]);
    const objPath = decodeURIComponent(up[2]);
    const mime = req.headers["content-type"] || "application/octet-stream";
    const meta = JSON.stringify({ mimetype: mime, size: raw.length });
    await runner(async (c) => {
      if (req.headers["x-upsert"] === "true") {
        await c.query("delete from storage.objects where bucket_id = $1 and name = $2", [bucket, objPath]);
      }
      await c.query(
        "insert into storage.objects (bucket_id, name, owner, metadata) values ($1, $2, $3, $4)",
        [bucket, objPath, uid || null, meta]
      );
    });
    objectBytes.set(bucket + "/" + objPath, { bytes: raw, mime });
    return send(res, 200, { Key: objPath });
  }

  /* POST /storage/v1/object/sign/<bucket>/<path> — create a signed URL */
  const sign = url.pathname.match(/^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/);
  if (req.method === "POST" && sign) {
    const bucket = decodeURIComponent(sign[1]);
    const objPath = decodeURIComponent(sign[2]);
    const token = crypto.randomUUID();
    signedUrls.set(token, { bucket, path: objPath });
    /* The vendored client prepends `<url>/storage/v1` to the returned
       signedURL — mirror the dev stub's relative shape. */
    return send(res, 200, {
      signedURL: `/object/sign/${bucket}/${objPath.split("/").map(encodeURIComponent).join("/")}?token=${token}`,
    });
  }

  /* GET /storage/v1/object/sign/<bucket>/<path>?token= — fetch via signed URL */
  if (req.method === "GET" && sign) {
    const token = url.searchParams.get("token") || "";
    const rec = signedUrls.get(token);
    const bucket = decodeURIComponent(sign[1]);
    const objPath = decodeURIComponent(sign[2]);
    if (!rec || rec.bucket !== bucket || rec.path !== objPath) {
      return send(res, 403, { message: "expired or unknown signed URL" });
    }
    const obj = objectBytes.get(bucket + "/" + objPath);
    if (!obj) return send(res, 404, { message: "Object not found" });
    res.writeHead(200, { "content-type": obj.mime });
    return res.end(obj.bytes);
  }

  return restError(res, 404, "storage route not twin-implemented");
}

/* ---------- dispatcher ---------- */
const server = http.createServer(async (req, res) => {
  /* CORS: the twin PWA (:8891) and the gateway are different origins, and
     supabase-js fetches cross-origin with apikey/authorization headers —
     every response carries permissive CORS and preflights are answered,
     mirroring how a public Supabase project behaves for the browser. */
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
      "access-control-allow-headers":
        req.headers["access-control-request-headers"] ||
        "apikey,authorization,content-type,prefer,x-client-info",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/healthz") {
      const c = await pg_();
      await c.query("select 1");
      return send(res, 200, { ok: true });
    }
    let body = {};
    let raw = Buffer.alloc(0);
    if (req.method === "POST" || req.method === "PATCH" || req.method === "PUT") {
      raw = await readBody(req);
      const ct = req.headers["content-type"] || "";
      if (raw.length && (ct.includes("application/json") || ct.includes("text/json"))) {
        try { body = JSON.parse(raw.toString("utf8")); }
        catch (_) { return restError(res, 400, "bad json"); }
      }
    }
    if (url.pathname.startsWith("/auth/")) return await handleAuth(req, res, url, body);
    if (url.pathname.startsWith("/rest/")) return await handleRest(req, res, url, body);
    if (url.pathname.startsWith("/storage/")) return await handleStorage(req, res, url, body, raw);
    return restError(res, 404, "not found");
  } catch (err) {
    console.error("gateway error:", err && err.message);
    return restError(res, 500, (err && err.message) || "internal error");
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log("twin gateway on :" + PORT));
}

export { server, sessions, otpCodes, signedUrls, objectBytes, withAuthedTx, withServiceTx, pg_ as pg };
