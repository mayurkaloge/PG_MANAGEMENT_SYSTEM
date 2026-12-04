/* OD-4 D2 — persona sign-in helpers. These drive the app's own login UI
   (staff email/password, tenant phone-OTP) — not localStorage injection —
   so the auth flows themselves are what's under test. The tenant OTP code
   comes from the twin's auth probe, the twin's answer to "no SMS carrier
   locally" (spec risk table). */
"use strict";

export async function loginStaff(page, tw, role = "manager") {
  const persona = tw.personas[role];
  await page.goto("/");
  await page.fill('input[name="email"]', persona.email);
  await page.fill('input[name="password"]', persona.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/#\/dash/);
  await page.locator("#userChip").waitFor();
  await page.locator("#view .card").first().waitFor();
}

export async function loginTenant(page, tw, personaKey = "tenantA") {
  const phone = tw.personas[personaKey].phone;
  await page.goto("/");
  await page.getByRole("button", { name: "Tenant" }).click();
  await page.fill('input[name="phone"]', phone);
  await page.getByRole("button", { name: "Send code" }).click();
  const probe = await page.request.get(tw.gatewayUrl + "/auth/v1/twin-otp?phone=" + phone);
  if (!probe.ok()) throw new Error("no OTP issued for " + phone + " (" + probe.status() + ")");
  const { code } = await probe.json();
  await page.fill('input[name="code"]', code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/#\/dash/);
  await page.locator("#userChip").waitFor();
  await page.locator("#view .card").first().waitFor();
}

/* Reusable camera/vision stub: the app never gets a real camera in
   headless Chromium. Installed before any page script runs; specs arm
   faces with page.evaluate(() => { window.__pgmFaces = [...] }). The
   descriptors are synthetic numbers — never real biometrics. */
export async function installVisionStub(page) {
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      if (window.PGM_VISION) {
        clearInterval(timer);
        window.__pgmFaces = [];
        window.PGM_VISION.ensureFaceApi = () => Promise.resolve();
        window.PGM_VISION.faceApiProvider = () => ({
          warm() {},
          detect: async () => window.__pgmFaces || [],
        });
        window.PGM_VISION.cameraSource = (video) => ({
          label: "twin-synthetic-camera",
          open: async () => {
            if (video && video.play) video.play().catch(() => {});
          },
          close: async () => {},
          target: () => video,
        });
      }
    }, 20);
  });
}

/* A unit-normalized 128-d descriptor pointing at the consented tenant's
   seeded embedding direction (the seed's sin(i+1) formula), plus a fixed
   small tilt: a perfectly parallel vector's float8 cosine is
   1.0000000000000002, which record_attendance would write straight into
   match_score — tripping the attendance_events match_score <= 1 check
   before the one-open guard can even evaluate. Tilted, the real RPC
   returns ≈ 0.9999 — a valid match inside the column's range. */
export function syntheticFaceForSeed() {
  const v = new Array(128).fill(0).map((_, i) => Math.sin(i + 1) * 0.08838834764831845);
  v[0] += 0.01; // cosine ≈ 0.9999 against the untilted seed — see note above
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return { box: { x: 0, y: 0, width: 10, height: 10 }, descriptor: v.map((x) => x / norm) };
}

/* A deterministic "unknown" descriptor — orthogonal-ish to everything
   seeded, so the real match RPC finds no tenant above threshold. */
export function syntheticUnknownFace() {
  const v = new Array(128).fill(0).map((_, i) => (i % 2 === 0 ? 0.08838834764831845 : -0.08838834764831845));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return { box: { x: 0, y: 0, width: 10, height: 10 }, descriptor: v.map((x) => x / norm) };
}
