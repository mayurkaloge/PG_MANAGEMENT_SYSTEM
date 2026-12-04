/* Fails fast with the one-line fix when the twin isn't up, instead of
   letting six spec files time out with connection noise. */
"use strict";

import { loadTwin } from "./env.mjs";

export default async function globalSetup() {
  const tw = loadTwin();
  const checks = [
    ["gateway", tw.gatewayUrl + "/healthz"],
    ["PWA", tw.pwaUrl + "/health"],
    ["whatsapp service", tw.whatsappUrl + "/healthz"],
  ];
  const down = [];
  for (const [name, url] of checks) {
    try {
      const res = await fetch(url);
      if (!res.ok) down.push(name + " (" + url + " → " + res.status + ")");
    } catch (err) {
      down.push(name + " (" + url + " → " + err.message + ")");
    }
  }
  if (down.length) {
    throw new Error('twin is not healthy: ' + down.join("; ") + ' — run "bash e2e/twin/reset.sh"');
  }
}
