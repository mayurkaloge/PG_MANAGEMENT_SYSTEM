/* OD-4 D1 — programmatic seeder for the digital twin (the gap findings §8
   names). Runs against the local twin Postgres directly (as postgres, like
   the SQL harness's fixture.sql) and creates:

     - persona auth users (owner, manager, two tenants) — the on_auth_user_created
       trigger in 00003_rls.sql writes each profile row from raw_user_meta_data,
       the same path production signups take;
     - one property, two rooms, four beds, two tenants on beds, bookings;
     - one consented tenant (face consent via set_face_consent — the only
       consent path; no embedding is committed anywhere: a synthetic 128-float
       vector is generated here, at seed time, in memory only);
     - one unconsented tenant (manual-fallback coverage);
     - sample readings, a complaint, and an OPEN attendance event for the
       camera flows to close (one-open-attendance guard respected).

   Deterministic: fixed UUIDs from config.json; teardown+setup yields
   identical row counts (AC-1.3).

   Usage: node seed.mjs [--db-url=postgresql://host:port/db] */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(path.join(here, "config.json"), "utf8"));

const dbArg = process.argv.find((a) => a.startsWith("--db-url="));
const DB = dbArg ? dbArg.slice("--db-url=".length)
  : `postgresql://127.0.0.1:${cfg.ports.postgres}/${cfg.db.name}`;

const client = new pg.Client({ connectionString: DB });

/* Fixture pattern (tests/fixture.sql): insert into auth.users with the role
   in raw_user_meta_data; the trigger writes the profile row. */
async function seedUser({ userId, email, phone, role, tenantId }) {
  const md = { role };
  if (phone) md.phone = phone;
  await client.query(
    "insert into auth.users (id, email, phone, raw_user_meta_data) values ($1, $2, $3, $4)",
    [userId, email || null, phone || null, JSON.stringify(md)]
  );
  if (tenantId) {
    await client.query("update public.profiles set tenant_id = $1 where user_id = $2", [tenantId, userId]);
  }
}

/* Consent through the RPC — never a direct tenant_face_profiles insert.
   The synthetic embedding is generated HERE, never read from a committed
   fixture (the no-committed-fixture invariant). Runs as the manager (a
   valid grantor: owner or assigned manager). */
async function grantConsent(tenantId, embedding) {
  await client.query("begin");
  await client.query("select set_config('request.jwt.claim.sub', $1, true)", [cfg.personas.manager.userId]);
  await client.query("set local role authenticated");
  /* p_embedding is a native double precision[] — node-pg serializes a JS
     array to the Postgres array literal. */
  const r = await client.query(
    "select * from public.set_face_consent($1, true, 'twin-seed', $2, '')",
    [tenantId, embedding]
  );
  await client.query("commit");
  return r.rows[0];
}

async function main() {
  await client.connect();
  const P = cfg.personas, PR = cfg.property;

  try {
    /* ---------- staff personas (trigger writes profiles) ---------- */
    await seedUser({ userId: P.owner.userId, email: P.owner.email, phone: P.owner.phone, role: "owner" });
    await seedUser({ userId: P.manager.userId, email: P.manager.email, phone: P.manager.phone, role: "manager" });

    /* manager → property assignment (RLS reach for rooms/beds/tenants ops) */
    await client.query("update public.profiles set property_ids = $1 where user_id = $2",
      [[PR.id], P.manager.userId]);

    /* ---------- property / rooms / beds ---------- */
    await client.query(
      "insert into public.properties (id, name, address) values ($1, $2, $3)",
      [PR.id, PR.name, "1 Twin Lane (synthetic)"]
    );
    await client.query(
      "insert into public.rooms (id, prop_id, name, rent) values ($1, $2, 'Room 101', 7500), ($3, $4, 'Room 102', 7000)",
      [PR.rooms.r101, PR.id, PR.rooms.r102, PR.id]
    );
    await client.query(
      `insert into public.beds (id, room_id, label, status) values
         ($1, $2, '1A', 'occupied'), ($3, $4, '1B', 'occupied'),
         ($5, $6, '2A', 'vacant'),   ($7, $8, '2B', 'vacant')`,
      [PR.beds.bed1A, PR.rooms.r101, PR.beds.bed1B, PR.rooms.r101,
       PR.beds.bed2A, PR.rooms.r102, PR.beds.bed2B, PR.rooms.r102]
    );

    /* ---------- tenants on beds (one-active-per-bed respected: one tenant
       per occupied bed; beds 2A/2B stay vacant for move-in specs) ---------- */
    await client.query(
      `insert into public.tenants (id, name, phone, bed_id, joined_on, status) values
         ($1, 'Twin Tenant A', $2, $3, current_date - 30, 'active'),
         ($4, 'Twin Tenant B', $5, $6, current_date - 20, 'active')`,
      [P.tenantA.tenantId, P.tenantA.phone, PR.beds.bed1A,
       P.tenantB.tenantId, P.tenantB.phone, PR.beds.bed1B]
    );

    /* tenant personas AFTER the tenant rows exist: profiles.tenant_id is an
       FK to public.tenants, so the link can only be written now. */
    await seedUser({ userId: P.tenantA.userId, phone: P.tenantA.phone, role: "tenant", tenantId: P.tenantA.tenantId });
    await seedUser({ userId: P.tenantB.userId, phone: P.tenantB.phone, role: "tenant", tenantId: P.tenantB.tenantId });

    /* sync bed occupancy with reality (the UI reads beds.status) */
    await client.query("update public.beds set status = 'occupied' where id = any($1)",
      [[PR.beds.bed1A, PR.beds.bed1B]]);

    /* ---------- bookings: an enquiry + a confirmed booking ---------- */
    await client.query(
      `insert into public.bookings (type, name, phone, prop_id, start_date, rent, status, notes)
       values ('enquiry', 'Twin Enquiry', '9500000001', $1, current_date + 7, 7000, 'new', 'seeded enquiry')`,
      [PR.id]
    );

    /* ---------- settings singleton ---------- */
    await client.query(
      "insert into public.settings (id, pg_name, owner_name, owner_vpa, elec_rate, meal_price) values (1, $1, 'Twin Owner', 'twinowner@upi', 10, 60)",
      [PR.name]
    );

    /* ---------- consent: tenantA consents, tenantB never does ---------- */
    if (P.tenantA.consented) {
      /* Deterministic synthetic vector — not a real biometric, not from any
         committed fixture. Cosine match against itself scores 1.0. */
      const embedding = new Array(128).fill(0).map((_, i) => Math.sin(i + 1) * 0.08838834764831845);
      const norm = Math.sqrt(embedding.reduce((s, x) => s + x * x, 0));
      const unit = embedding.map((x) => x / norm);
      await grantConsent(P.tenantA.tenantId, unit);
    }

    /* ---------- readings: a verified history row + a flagged review row
       (unique (room_id, month) respected; values twin-only) ---------- */
    const thisMonth = new Date().toISOString().slice(0, 7);
    const prevMonth = (() => { const d = new Date(); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })();
    await client.query(
      `insert into public.readings (room_id, month, prev, curr, rate, status, confidence)
       values ($1, $2, 4210, 4438, 10, 'verified', 0.99), ($3, $4, 4438, 4550, 10, 'flagged', 0.82)`,
      [PR.rooms.r101, prevMonth, PR.rooms.r101, thisMonth]
    );

    /* ---------- one open complaint ---------- */
    await client.query(
      `insert into public.complaints (tenant_id, prop_id, title, details, priority, status)
       values ($1, $2, 'Seeded: tap leaking', 'reported via twin seed', 'low', 'open')`,
      [P.tenantA.tenantId, PR.id]
    );

    /* ---------- OPEN attendance event for tenantA (the camera flow's
       "close it" side); tenantB has none (the manual-fallback side).
       one-open-attendance guard: only one open row per tenant. ---------- */
    await client.query(
      `insert into public.attendance_events (tenant_id, local_date, method, status, captured_by)
       values ($1, current_date, 'manual', 'open', $2)`,
      [P.tenantA.tenantId, P.manager.userId]
    );
  } finally {
    await client.end();
  }

  const counts = await rowCounts();
  console.log(JSON.stringify({ seeded: true, counts }, null, 2));
  return counts;
}

/* Row counts of every seeded table — selftest AC-1.3 compares two runs. */
export async function rowCounts(dbUrl) {
  const c = new pg.Client({ connectionString: dbUrl || DB });
  await c.connect();
  try {
    const tables = [
      "auth.users", "public.profiles", "public.properties", "public.rooms", "public.beds",
      "public.tenants", "public.bookings", "public.settings", "public.readings",
      "public.complaints", "public.attendance_events", "public.tenant_face_profiles",
      "public.staff", "public.rent", "public.audit",
    ];
    const out = {};
    for (const t of tables) {
      const [schema, name] = t.split(".");
      const r = await c.query(`select count(*)::int as n from ${schema === "auth" ? "auth.users" : ident(name)}`);
      out[t] = r.rows[0].n;
    }
    return out;
  } finally {
    await c.end();
  }
}

function ident(n) { return '"' + String(n).replace(/"/g, "") + '"'; }

/* Run directly: seed, print counts, exit non-zero on any failure. */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then(
    () => process.exit(0),
    (err) => { console.error("seed failed:", err.message); process.exit(1); }
  );
}
