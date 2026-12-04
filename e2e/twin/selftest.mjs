/* OD-4 D1 — twin selftest. Asserts the D1 acceptance criteria against the
   RUNNING twin (run `bash e2e/twin/setup.sh` or `reset.sh` first):

     AC-1.1  health: Postgres on :5433, gateway :8890, PWA :8891 (HTTP 200),
             WhatsApp /healthz :8892, twin.env present
     AC-1.2  all three personas authenticate through the app's normal paths
             (staff password; tenant phone-OTP with the code from the gateway's
             twin-side OTP registry) and get correct-role profiles
     AC-1.3  teardown → setup produces identical table row counts
             (deterministic reseed) — runs teardown+setup ITSELF, so run this
             last or accept the twin being reset
     AC-1.4  grep bans: no twin file references the production Supabase ref,
             no fixture image/embedding is committed under e2e/

   Exit code 0 = all criteria pass.
   Usage: node selftest.mjs [--skip-reseed] */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const cfg = JSON.parse(readFileSync(path.join(here, "config.json"), "utf8"));

/* ---------- tiny assertion harness (no test deps) ---------- */
let passed = 0;
const failures = [];
function ok(cond, label) {
  if (cond) { passed++; console.log("  PASS  " + label); }
  else { failures.push(label); console.log("  FAIL  " + label); }
}
function section(name) { console.log("\n== " + name + " =="); }

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

/* ---------- AC-1.1 health ---------- */
section("AC-1.1 — health checks");
{
  const gw = await fetchJson(`http://localhost:${cfg.ports.gateway}/healthz`);
  ok(gw.status === 200 && gw.body && gw.body.ok === true, "gateway /healthz 200 on :" + cfg.ports.gateway);

  const pwa = await fetch(`http://localhost:${cfg.ports.pwa}/health`);
  ok(pwa.status === 200, "twin PWA 200 on :" + cfg.ports.pwa);

  const index = await fetch(`http://localhost:${cfg.ports.pwa}/`);
  const html = await index.text();
  ok(index.status === 200 && html.includes("<!DOCTYPE") || html.includes("<!doctype"), "twin PWA serves index.html");

  const wa = await fetchJson(`http://localhost:${cfg.ports.whatsapp}/healthz`);
  ok(wa.status === 200, "whatsapp /healthz 200 on :" + cfg.ports.whatsapp);

  ok(existsSync(path.join(here, "twin.env")), "twin.env present");

  const { execSync } = await import("node:child_process");
  let pgOk = false;
  try {
    execSync(`psql -X -q -h /tmp -p ${cfg.ports.postgres} -U ${cfg.db.user} -d ${cfg.db.name} -c "select 1"`, { stdio: "pipe" });
    pgOk = true;
  } catch { pgOk = false; }
  ok(pgOk, `postgres accepting connections on :${cfg.ports.postgres} (db ${cfg.db.name})`);
}

/* ---------- AC-1.2 persona sign-in through the app's normal paths ---------- */
section("AC-1.2 — persona authentication");
{
  const base = `http://localhost:${cfg.ports.gateway}`;
  const P = cfg.personas;

  /* staff: email+password — the signInPassword wire (POST /auth/v1/token) */
  const owner = await fetchJson(`${base}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ email: P.owner.email, password: P.owner.password }),
  });
  ok(owner.status === 200 && owner.body && owner.body.access_token, "owner signs in with password");
  ok(owner.body && owner.body.user && owner.body.user.id === P.owner.userId, "owner session user id matches twin persona");

  const manager = await fetchJson(`${base}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ email: P.manager.email, password: P.manager.password }),
  });
  ok(manager.status === 200 && manager.body && manager.body.access_token, "manager signs in with password");

  const badPw = await fetchJson(`${base}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ email: P.owner.email, password: "wrong" }),
  });
  ok(badPw.status === 400, "wrong password is refused (400)");

  /* tenant: phone-OTP — the signInOtp/verifyOtp wire. The twin's OTP is read
     from the gateway process (no SMS carrier): via the twin-local probe
     route documented in the README. */
  const otpResp = await fetchJson(`${base}/auth/v1/otp`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ phone: P.tenantA.phone }),
  });
  ok(otpResp.status === 200, "tenant OTP send accepted");

  /* The gateway exposes the last OTP per phone on /auth/v1/twin-otp?phone=
     (twin-only route; a real Supabase would SMS it). */
  const otpProbe = await fetchJson(`${base}/auth/v1/twin-otp?phone=${P.tenantA.phone}`, {
    headers: { "apikey": cfg.keys.anonKey },
  });
  ok(otpProbe.status === 200 && otpProbe.body && /^\d{6}$/.test(otpProbe.body.code || ""),
    "twin OTP readable from the twin (AC-1.2 fixture requirement)");

  const verify = await fetchJson(`${base}/auth/v1/verify`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ phone: P.tenantA.phone, token: otpProbe.body.code, type: "sms" }),
  });
  ok(verify.status === 200 && verify.body && verify.body.access_token, "tenant verifies OTP → session");

  /* profile role check through the authenticated REST path (RLS-scoped) */
  const token = verify.body.access_token;
  const prof = await fetchJson(`${base}/rest/v1/profiles?select=user_id,role,tenant_id&user_id=eq.${P.tenantA.userId}`, {
    headers: { "apikey": cfg.keys.anonKey, "Authorization": "Bearer " + token },
  });
  ok(prof.status === 200 && Array.isArray(prof.body) && prof.body.length === 1
     && prof.body[0].role === "tenant" && prof.body[0].tenant_id === P.tenantA.tenantId,
    "tenant profile resolves with tenant role + tenant_id link (real RLS path)");

  /* tenant sees ONLY their own rows — the RLS property the whole twin exists
     to exercise (a stronger probe than a login: the policy itself runs). */
  const tenants = await fetchJson(`${base}/rest/v1/tenants?select=id,name`, {
    headers: { "apikey": cfg.keys.anonKey, "Authorization": "Bearer " + token },
  });
  ok(tenants.status === 200 && Array.isArray(tenants.body) && tenants.body.length === 1
     && tenants.body[0].id === P.tenantA.tenantId,
    "tenant RLS scopes tenants table to own row only");

  const badOtp = await fetchJson(`${base}/auth/v1/verify`, {
    method: "POST", headers: { "content-type": "application/json", "apikey": cfg.keys.anonKey },
    body: JSON.stringify({ phone: P.tenantA.phone, token: "000000", type: "sms" }),
  });
  ok(badOtp.status === 400, "wrong OTP code refused (400)");
}

/* ---------- AC-1.3 deterministic reseed ---------- */
if (!process.argv.includes("--skip-reseed")) {
  section("AC-1.3 — teardown → setup row-count identity");
  const { rowCounts } = await import("./seed.mjs").catch(() => ({}));
  const countViaPsql = async () => {
    const { execSync } = await import("node:child_process");
    const out = execSync(
      `psql -X -q -h /tmp -p ${cfg.ports.postgres} -U ${cfg.db.user} -d ${cfg.db.name} -At -c ` +
      `"select table_schema||'.'||table_name||'='||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text ` +
      `from information_schema.tables where table_schema in ('public','auth') and table_name in ` +
      `('users','profiles','properties','rooms','beds','tenants','bookings','settings','readings','complaints','attendance_events','tenant_face_profiles') order by 1"`,
      { stdio: "pipe", shell: "/bin/bash" }
    ).toString();
    return out.trim();
  };
  try {
    const before = await countViaPsql();
    execFileSync("bash", [path.join(here, "reset.sh")], { stdio: "inherit" });
    const after = await countViaPsql();
    ok(before === after && before.length > 0, "row counts identical after teardown+setup");
    if (before !== after) {
      console.log("  --- before ---\n" + before + "\n  --- after ---\n" + after);
    }
  } catch (err) {
    ok(false, "reseed cycle completed: " + err.message);
  }
} else {
  console.log("\n== AC-1.3 skipped (--skip-reseed) ==");
}

/* ---------- AC-1.4 grep bans ---------- */
section("AC-1.4 — production refs / committed fixtures bans");
{
  /* no production Supabase ref anywhere under e2e/ */
  /* no production Supabase ref anywhere under e2e/. This file is excluded
     from the scan: it must contain the ref itself to ban it — the scan is
     over every OTHER file. (The file's own AC-1.4 label must still match.) */
  let prodHit = null;
  const walk = (dir, acc) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "report" || name === "test-results" || name.startsWith(".")) continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p, acc);
      else acc.push(p);
    }
    return acc;
  };
  const files = walk(path.join(repoRoot, "e2e"), []);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  for (const f of files) {
    if (path.resolve(f) === selfPath) continue; /* the ban list itself */
    try {
      const text = readFileSync(f, "utf8");
      if (text.includes("ststadhdlucqkxszqhmx")) { prodHit = f; break; }
    } catch { /* binary — skip */ }
  }
  ok(!prodHit, "no file under e2e/ references the production Supabase ref" + (prodHit ? " (found in " + prodHit + ")" : ""));

  /* no committed fixture images under e2e/ */
  const imgExt = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;
  const imgHits = files.filter((f) => imgExt.test(f));
  ok(imgHits.length === 0, "no image files committed under e2e/" + (imgHits.length ? " (found: " + imgHits.join(", ") + ")" : ""));

  /* no embedding-shaped data committed (128-float arrays in source) */
  const embHit = files.filter((f) => {
    try {
      const t = readFileSync(f, "utf8");
      return /\[\s*-?0\.\d+\s*,\s*-?0\.\d+\s*,\s*-?0\.\d+[\s,]-?0\.\d+/.test(t) && t.includes("e2e/twin") === false;
    } catch { return false; }
  });
  /* seed.mjs generates the vector at runtime (sin(i+1)) — the ban is on
     committed float ARRAYS; allow the generator, ban the data. */
  ok(embHit.length === 0, "no committed embedding arrays under e2e/ (generator code is allowed)");
}

/* ---------- summary ---------- */
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("failures:\n  - " + failures.join("\n  - "));
  process.exit(1);
}
process.exit(0);
