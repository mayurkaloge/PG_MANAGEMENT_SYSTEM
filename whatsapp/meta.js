/* PG Manager V2 — D3: WhatsApp Cloud API client.
   Thin wrapper over the Messages and Media endpoints. All config from
   the environment (never hardcoded). Works identically against the
   Meta test sandbox and the real Business number — only the injected
   token and phone-number-id differ. */
"use strict";

const GRAPH_BASE = "https://graph.facebook.com/v20.0";

const REQUIRED_KEYS = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"];

function loadMetaConfig(env) {
  const missing = REQUIRED_KEYS.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error("missing required environment variables: " + missing.join(", "));
  }
  return {
    accessToken: env.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
  };
}

function makeMeta(env, fetchImpl) {
  const cfg = loadMetaConfig(env);
  const doFetch = fetchImpl || ((url, opts) => fetch(url, opts));

  async function call(path, options) {
    const res = await doFetch(GRAPH_BASE + path, Object.assign({
      headers: {
        "Authorization": "Bearer " + cfg.accessToken,
        "Content-Type": "application/json",
      },
    }, options || {}));
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!res.ok) {
      const err = new Error("whatsapp api " + res.status + ": " + text.slice(0, 200));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  return {
    async sendText(to, body) {
      return call("/" + cfg.phoneNumberId + "/messages", {
        method: "POST",
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: to,
          type: "text",
          text: { body: body },
        }),
      });
    },

    /* Template message — the only bot-initiated shape Meta allows
       (digests, receipts, reminders). Free-form replies are for the
       24h window after a tenant's own message. */
    async sendTemplate(to, templateName, languageCode, params) {
      return call("/" + cfg.phoneNumberId + "/messages", {
        method: "POST",
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: to,
          type: "template",
          template: {
            name: templateName,
            language: { code: languageCode || "en" },
            components: params && params.length ? [{
              type: "body",
              parameters: params.map((p) => ({ type: "text", text: String(p) })),
            }] : undefined,
          },
        }),
      });
    },

    /* Document upload (used for the trend chart SVG). */
    async sendDocument(to, filename, bytes, mimeType) {
      return call("/" + cfg.phoneNumberId + "/messages", {
        method: "POST",
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: to,
          type: "document",
          document: {
            upload: true, // meta: uploaded inline via media endpoint in prod; base64 fallback here
            filename: filename,
            mime_type: mimeType || "application/octet-stream",
            data: bytes.toString("base64"),
          },
        }),
      });
    },

    /* Media download for meter photos etc. Two steps: the media id
       resolves to a temporary URL, then the bytes are fetched. */
    async downloadMedia(mediaId) {
      const meta = await call("/" + mediaId);
      if (!meta || !meta.url) throw new Error("media id resolved to no url");
      const res = await doFetch(meta.url, {
        headers: { "Authorization": "Bearer " + cfg.accessToken },
      });
      if (!res.ok) throw new Error("media download failed: " + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      return { bytes: buf, mimeType: meta.mime_type || "application/octet-stream" };
    },
  };
}

module.exports = { makeMeta, loadMetaConfig, REQUIRED_KEYS, GRAPH_BASE };
