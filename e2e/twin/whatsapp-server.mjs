/* OD-4 D1 — twin WhatsApp service launcher (port 8892).
   Boots the REAL service (whatsapp/server.js) against the twin gateway:

     SUPABASE_URL            = gateway :8890 (NOT production Supabase)
     SUPABASE_SERVICE_ROLE_KEY = twin service key (BYPASSRLS via the gateway)
     OCR_PROVIDER_URL unset  → the meter pipeline degrades to intake-only
                               (spec: "OCR provider omitted → intake-only
                               degradation")
     WHATSAPP_ALERT_TEMPLATES_APPROVED
                             = "false" ALWAYS — the alerts-inert invariant;
                               camera events are accepted, evaluated, logged
                               as inert-reason, never sent.
     WHATSAPP_ACCESS_TOKEN / PHONE_NUMBER_ID
                             = twin placeholders — enough for makeMeta to
                             construct, never dialed (no outbound call happens
                             without an inbound webhook that carries a real
                             message).

   Run: node whatsapp-server.mjs [port] */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse((await import("node:fs")).readFileSync(path.join(here, "config.json"), "utf8"));

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(here, "..", "..");
const { startServer } = require(path.join(repoRoot, "whatsapp", "server.js"));

const PORT = Number(process.argv[2] || process.env.TWIN_WHATSAPP_PORT || cfg.ports.whatsapp);

const env = {
  SUPABASE_URL: "http://localhost:" + cfg.ports.gateway,
  SUPABASE_SERVICE_ROLE_KEY: cfg.keys.serviceRoleKey,
  WHATSAPP_ACCESS_TOKEN: cfg.whatsapp.accessToken,
  WHATSAPP_PHONE_NUMBER_ID: cfg.whatsapp.phoneNumberId,
  WHATSAPP_APP_SECRET: cfg.whatsapp.appSecret,
  WHATSAPP_VERIFY_TOKEN: cfg.whatsapp.verifyToken,
  WHATSAPP_OWNER_PHONE: cfg.whatsapp.ownerPhone,
  /* The inert-by-default invariant: never true in any test env. */
  WHATSAPP_ALERT_TEMPLATES_APPROVED: "false",
  WHATSAPP_ALERT_DAILY_BUDGET: "5",
  /* OCR provider intentionally ABSENT — intake-only degradation. */
};

const { server } = startServer(env, PORT);
server.listen ? null : null; // startServer already listens when port is given
console.log("twin whatsapp service on :" + PORT);
export { server };
