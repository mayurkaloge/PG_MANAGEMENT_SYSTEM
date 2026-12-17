/* PG Manager — Aadhaar Secure QR check, entirely on the phone.

   What it proves: the QR printed on an Aadhaar card / e-Aadhaar / mAadhaar
   was issued by UIDAI and not edited (its RSA signature verifies against a
   UIDAI public key). It also gives the name, date of birth, gender, address
   and the card photo, so the owner can compare them with the person.
   What it does NOT prove: that the person holding the card is its owner —
   that is the face comparison (and, if wanted, a paid OTP e-KYC).

   Format (UIDAI "Secure QR Code" spec, 2019, cross-checked with open-source
   readers): decimal digits → big-endian bytes → gzip → fields separated by
   byte 255 → J2K photo → optional 32-byte email/mobile hashes → 256-byte
   SHA256withRSA signature over everything before it.
   Old cards (before 2019) carry unsigned XML: recognised and reported as
   "old card, cannot be checked"; their payload holds the full Aadhaar number
   and is never kept.

   Nothing leaves the device; the libraries load only when a check starts.
   Keys: UIDAI "Offline e-KYC" certificates (which also sign Secure QR, per
   uidai.gov.in "Data and download") plus the two older Secure QR keys. Each
   card was signed with the key current when it was printed, so all are tried
   and expiry is ignored. */
"use strict";

const PGM_AADHAAR = (() => {
  const KEYS = [
    { id: "uidai_offline_publickey_2026", label: "Offline e-KYC key 2026–2029", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAh1+zYnvbcEm0Yz73s5u42odpUJMr9wv5bVw7sOE5nFNbrB+U++5I0f8cL2HoHnJOkwvLZzrD0jG/vxAKi6vii/gjEzUEgrkdIHxMP3D6GJs0MSQHiEXvIGOwPIH3BLtBOc3m28NVNT6Q9iq0gUwuxnlhV38UdNhCllqNYhWmAMPJkImgaKrRZvY2pWNs6gd+PlAF/9SO69x3+1meA8kPk2ZvQanZlx9tfaExeOe9or3NQiKy2+UbtXrpcoAfYbbWi1OUzXi5bJdhbGp239c1fX6UKyUM5IUMY+m3I7wu2WQ7lmeO2n/vwzQz/PKHXPWYu3bydWMLdCi07vOQBqzCKwIDAQAB" },
    { id: "uidai_offline_publickey_17022026", label: "Offline e-KYC key 2024–2026", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmMIJKj28JcTN1B72p2/pgzDCoguhs/rbIXgN/ybNNh0NVOrZV2KllrmT5VOYlMrABpvIp7JU/n6hma3/O14n7nvngJ/y3colh8rk7msDwVAO7ZuVD+GCzfaYPLLkUS+wqH7M7FOHIn/pyJo1Rkxm98lO3dyox5RuLG2Uqm7JfVIomm0t7QKJoM5rf8JNvPXdwsxN89eWlT2Bf7BF//G3FKiF7ZHfvIyyqte/3orRRG/M80QqLrDP1RIeOa53ZTgILXcyQOb2yZOqNH3iN2uSKRsusNO17To5FOb2J9Hd5wIMuDv3zw4MWTrKAWuTYon90QSeGRKv1d5AQNRt0x5dSwIDAQAB" },
    { id: "uidai_offline_publickey_26022021", label: "Offline e-KYC key 2021–2024", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAonIsDl8t5bpwftk/A27CsfC5VZMjkPrMDwvL8gyAoVwIi0iGhmty6yWrC/VaL+Brae29XMg7dMdwnbIUHmwHxovN+FnT2vfz/O0kHQcgVdwVSIR0tFwsmC+pVKpSqm//skgYYcZQhdhLZBWOn0PZ81ymm0jOkwBSIQKkyuCTv/1HSwjTLR0EBvaH9+Vb0iaiOEv1ikHDhMOXTxx8URWBnJJt463z7LuZBMSG8fXVMDl3vqY1hDZzKbXBaK/clRIXMff0jUOvfPMfabHju+eUnceosQwL3eurq96+oHahz4FmrfBqikHe3xQ7/4NdvSvVuwth0kcsI0ptRBG8m1NglQIDAQAB" },
    { id: "uidai_offline_publickey_29032019", label: "Offline e-KYC key 2019–2021", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAm3ajjc3OQhTkP92CnmYEjXAwVG0KE5AHu6e5hlx1t2zp6ys9pOVlzVTLdRFWj3yLRbSePe75e2UTet0JUCraF7/NrXsARPyjDoVcTTlyj+JEcOYI7VUwg9e35Xp47ADNso6HzHhG1FJ9DMylWMP7ewob/Z0Lnbp1M4ZYGTBE/bZwrfORmZjl8ZKzExd2uzSDGu9qcX0B6bCLvxlwKSobfCtTgWIoZP06+HcKuJ570fi6Z8W7epbL/OPf92eKUyy39W00KZceuHFGonwhLCF/4t7aMySrpVf65wla8dO2NvXylWRyV7j6rR6DnUSFQZSOgZuJyPxMLS3fEzIEOd82WQIDAQAB" },
    { id: "uidai_offline_publickey_26022019", label: "Offline e-KYC key 2017–2019", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvVU9vwpfi5Qw/7KbqFeQWIu+mora/myGB2drvtYg+YWU7GfpXhTYeeAvaXlfFir1jPoIQLXgUIZ3Q6CHPEXbAddT3/kF3tHIZ6A1RrFZr2T+0VJpk6QAj8kYwyOwUwZzvQFrKTV5XvH8CWLGiCy7fsMBowqNpoN+lBVD1mvnNckOEQ2WtcWMn5kxRWGqACPRQmbioZE6FPJp0ZaxO84xA3l5TP590qXj9G2f/qxaNmuUm4/P8S+T6gxhZlWfBVeH9al2MR77VedOFyRm4+AYPUzHoY7nVbJAdIxOGA7HO0wcHDyMOeKWAsCuxLcE1WCSEnLeDia/J21QCWrKCBnXHwIDAQAB" },
    { id: "uidai_12_06_18_cer", label: "Secure QR key 2018–2021", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAv1DSK9/qrW8RX1vDZMsE8xiiyJlj+6xxDtu+nSZDW9C/iajSqJ2QgLvRgweTw4suzzxZQseOE+kbqlbesNHc0lQjt9T+CGYrUTCbMI/a3zZbr3vPxz3VlN7iqr8U6ISUN53x+6qAc4Z/Pc66IqJA6zXBPKFZiHHMmi00eM14HgNWrLEkYHE5geBmBgEevznskS4Q+sJVX+4seJ/zadc35O4G6gvWZatlsB5STGSdes4TqF1k0FV4a0CF7vAzpUA4EtQohl6dnKWpfWYAJUxbSrH1OCLFBn1ABe9Yw5iZkIMFYauhyFzP16XCiG91TPoORIJ8ssIR9uf21o6rD82OJwIDAQAB" },
    { id: "uidai_prod_cdup", label: "Secure QR key 2017–2020", spki: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAv0HjbFpvu/kR+gTI2+svGNmW4eZHhTVBG/N+byaq3GH0SDM+jO5RW4BbXNzaSKc0I5mIyN1vQf2KmNV/3Xai6MokiiZrBRfM8a497zCMteHTAzSP1L0DmohUuBQh/s1hfqRIIWpfEu7noW2G8toK0ZOQR1E0FtinWNtqEeuxlNEKgfxkN4/vRzgvGFw+PPcoG5uMdcd7/DjDE1i20zmT+55DgIBrneCwrW7nIM0Md3BPOTV8iBwzjdVcdDHhMtSpi9UKUHw80sDRZp7ygB4Z0QmhSxCMCg9g7KPHYY+PVRC2sFreZBC6rtmIL+HMUPciRCCqMZLx3f6xRSD97lZr/wIDAQAB" },
  ];

  /* ---------- lazy loading of the two libraries ---------- */
  const loaded = {};
  function loadScript(src) {
    if (!loaded[src]) {
      loaded[src] = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src; s.async = true;
        s.onload = () => resolve();
        s.onerror = () => { delete loaded[src]; reject(new Error("Could not load " + src + " — check the internet connection.")); };
        document.head.appendChild(s);
      });
    }
    return loaded[src];
  }

  /* ---------- decoding ---------- */
  function digitsToBytes(digits) {
    let hex = BigInt(digits).toString(16);
    if (hex.length % 2) hex = "0" + hex;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }
  async function gunzip(bytes) {
    if (typeof DecompressionStream === "undefined") throw new Error("This browser is too old for the Aadhaar check. Update Chrome and try again.");
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  function latin1(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }
  const isJ2kStart = (d, p) => d[p] === 0xff && d[p + 1] === 0x4f && d[p + 2] === 0xff && d[p + 3] === 0x51;

  /* Fields are read one at a time (the photo contains 0xFF bytes too). */
  function parseFields(data) {
    let pos = 0;
    const next = () => {
      const end = data.indexOf(255, pos);
      if (end < 0) throw new Error("This QR does not look like an Aadhaar Secure QR.");
      const v = latin1(data.subarray(pos, end));
      pos = end + 1;
      return v;
    };
    const first = next();
    let version = "2019";
    let indicator = first;
    if (/^V\d+$/i.test(first)) { version = first.toUpperCase(); indicator = next(); }
    const f = {
      version, indicator,
      referenceId: next(), name: next(), dob: next(), gender: next(), careOf: next(),
      district: next(), landmark: next(), house: next(), location: next(), pincode: next(),
      postOffice: next(), state: next(), street: next(), subDistrict: next(), vtc: next(),
    };
    // newer versions add a field or two (e.g. last 4 of mobile) before the photo
    let extra = 0;
    while (!isJ2kStart(data, pos) && extra < 3) {
      const v = next();
      if (extra === 0 && /^\d{4}$/.test(v)) f.mobileLast4 = v;
      extra++;
    }
    if (!isJ2kStart(data, pos)) throw new Error("Could not find the photo inside this QR.");
    const sigStart = data.length - 256;
    let photoEnd = -1;
    for (const hashBytes of [64, 32, 0]) {
      const e = sigStart - hashBytes;
      if (e > pos + 2 && data[e - 2] === 0xff && data[e - 1] === 0xd9) { photoEnd = e; break; }
    }
    if (photoEnd < 0) throw new Error("This QR's photo is damaged — scan again.");
    f.photo = data.slice(pos, photoEnd);
    f.last4 = f.referenceId.slice(0, 4);
    return f;
  }

  async function verifySignature(data, extraKeys) {
    if (!window.crypto || !crypto.subtle) throw new Error("Open the app over https to run the Aadhaar check.");
    const signed = data.subarray(0, data.length - 256);
    const sig = data.subarray(data.length - 256);
    const keys = (extraKeys || []).concat(KEYS);
    for (const k of keys) {
      try {
        const der = Uint8Array.from(atob(k.spki), (c) => c.charCodeAt(0));
        const key = await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
        if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed)) return k;
      } catch (_) { /* try the next key */ }
    }
    return null;
  }

  /* Card photo (JPEG 2000) → PNG data URL, via the pdf.js image decoder. */
  async function photoToDataUrl(j2k, base) {
    await loadScript((base || "") + "vendor/aadhaar/pdf.image_decoders.min.js");
    const Jpx = window.pdfjsImageDecoders && window.pdfjsImageDecoders.JpxImage;
    if (!Jpx) throw new Error("Photo decoder missing");
    const jpx = new Jpx();
    jpx.parse(j2k);
    const w = jpx.width, h = jpx.height, n = jpx.componentsCount;
    const src = jpx.tiles[0].items;
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(w, h);
    for (let i = 0, j = 0; i < w * h; i++, j += n) {
      const r = src[j], g = n >= 3 ? src[j + 1] : r, b = n >= 3 ? src[j + 2] : r;
      img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b; img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  /* The whole check: payload text from the QR → result object. */
  async function check(payload, opts) {
    const text = String(payload || "").trim();
    if (!/^\d{100,}$/.test(text)) {
      if (/PrintLetterBarcodeData|<\?xml|uid=/i.test(text)) {
        return { kind: "old", message: "This is an old Aadhaar card (before 2019). Its QR has no UIDAI signature, so it cannot be checked. Ask for an e-Aadhaar downloaded from uidai.gov.in or the mAadhaar app." };
      }
      return { kind: "notAadhaar", message: "This QR is not an Aadhaar QR." };
    }
    let data;
    try { data = await gunzip(digitsToBytes(text)); }
    catch (_) { return { kind: "unreadable", message: "The QR was read but its data is damaged or incomplete. Scan again, closer and in good light." }; }
    let f;
    try { f = parseFields(data); }
    catch (err) { return { kind: "unreadable", message: err.message }; }
    const key = await verifySignature(data, opts && opts.extraKeys);
    let photoUrl = null;
    try { photoUrl = await photoToDataUrl(f.photo, opts && opts.base); } catch (err) { console.warn("Aadhaar photo:", err.message); }
    return {
      kind: key ? "genuine" : "notGenuine",
      key: key ? key.label : null,
      name: f.name, dob: f.dob, gender: f.gender, careOf: f.careOf,
      address: [f.house, f.street, f.landmark, f.location, f.vtc, f.postOffice, f.subDistrict, f.district, f.state, f.pincode].filter(Boolean).join(", "),
      district: f.district, state: f.state, pincode: f.pincode,
      last4: f.last4, referenceId: f.referenceId, version: f.version,
      photoUrl,
    };
  }

  /* ---------- scanning: live camera, or a photo/screenshot ---------- */
  async function decodeFromCanvas(canvas, base) {
    if ("BarcodeDetector" in window) {
      try {
        const fm = await window.BarcodeDetector.getSupportedFormats();
        if (fm.indexOf("qr_code") >= 0) {
          const hits = await new window.BarcodeDetector({ formats: ["qr_code"] }).detect(canvas);
          if (hits && hits.length) return hits[0].rawValue;
        }
      } catch (_) { /* fall back to jsQR */ }
    }
    await loadScript((base || "") + "vendor/aadhaar/jsQR.js");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const hit = window.jsQR(img.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
    return hit ? hit.data : null;
  }
  async function decodeFromFile(file, base) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error("Could not open this picture.")); i.src = url;
      });
      // try full size, then smaller (jsQR likes ~1000–1600 px)
      for (const side of [Math.max(img.width, img.height), 1600, 1000]) {
        const k = Math.min(1, side / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        const v = await decodeFromCanvas(c, base);
        if (v) return v;
      }
      return null;
    } finally { URL.revokeObjectURL(url); }
  }

  /* Compare the typed name with the card's: every word of the shorter name
     must appear in the longer (handles initials order and middle names). */
  function nameMatch(a, b) {
    const words = (s) => String(s || "").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length > 1);
    const x = words(a), y = words(b);
    if (!x.length || !y.length) return false;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    return short.every((w) => long.indexOf(w) >= 0);
  }
  /* "DD-MM-YYYY" (or "YYYY") → "YYYY-MM-DD" for the date field, else "". */
  function isoDob(dob) {
    const m = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(String(dob || ""));
    return m ? m[3] + "-" + m[2] + "-" + m[1] : "";
  }

  return { check, decodeFromCanvas, decodeFromFile, nameMatch, isoDob, loadScript, KEYS };
})();
if (typeof window !== "undefined") window.PGM_AADHAAR = PGM_AADHAAR;
