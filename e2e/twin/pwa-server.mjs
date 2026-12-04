/* OD-4 D1 — twin PWA static server (port 8891).
   Serves the repo's app files (index.html, api.js, …) exactly as the dev
   stub does, with ONE difference: /config.js is served origin-relative to
   the TWIN gateway (port 8890), so the PWA's localStorage override chain
   (pgm-supabase-url / pgm-supabase-anon-key) points at the twin with zero
   code changes. Service worker registration works because the SW requires
   localhost or HTTPS — localhost:8891 qualifies.

   TWIN-ONLY: static files are read from the repo checkout; no production
   configuration is ever served.
   Run: node pwa-server.mjs [port] [repoRoot] */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(here, "config.json"), "utf8"));

const PORT = Number(process.argv[2] || process.env.TWIN_PWA_PORT || cfg.ports.pwa);
const ROOT = path.resolve(process.argv[3] || process.env.TWIN_REPO_ROOT || path.join(here, "..", ".."));

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml",
  ".webmanifest": "application/json", ".jpg": "image/jpeg", ".woff2": "font/woff2",
};

/* Twin config: the PWA's pgmConfig() reads window.PGM_CONFIG; the gateway is
   same-machine, so localhost:8890 works from the headless browser. */
const TWIN_CONFIG_JS =
  "window.PGM_CONFIG = { supabaseUrl: 'http://localhost:" + cfg.ports.gateway +
  "', supabaseAnonKey: '" + cfg.keys.anonKey + "' };\n";

function serveStatic(res, rel) {
  const abs = path.join(ROOT, rel);
  if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    res.writeHead(404); res.end("not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(abs)] || "application/octet-stream" });
  res.end(fs.readFileSync(abs));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/config.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(TWIN_CONFIG_JS);
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, twin: true }));
    }
    if (url.pathname === "/" || url.pathname === "/index.html") return serveStatic(res, "index.html");
    return serveStatic(res, url.pathname.slice(1));
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(err.message);
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log("twin PWA on :" + PORT + " (root " + ROOT + ")"));
}

export { server };
