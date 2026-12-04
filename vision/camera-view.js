/* PG Manager V2 — OD-3 Deliverable D3: the manager's camera view.
   Registers Views.camera (manager-only — routes.js denies every other role).
   Built from the existing design system with three prop-driven, standalone-
   previewable components:

     * CameraCapture     — the video panel: live camera or a picked video file
     * MatchReviewCard   — one detected face: tenant, score, reference thumb,
                           confirm/decline (attendance commits ONLY on confirm)
     * HeadcountDial     — one-tap people-in-frame count (a number, no image)

   All writes go through store.commitCameraEvent (the audited RPCs, offline-
   queued as JSON). Matching runs inside the match_face RPC — descriptors go
   out per detected face, embeddings never come back. */
"use strict";

/* ---------- pure review logic (no DOM — unit-tested) ---------- */

/* Two detections whose descriptors are nearly identical (cosine >= 0.98) are
   the SAME face: one person produces one review card and one match_face RPC
   instead of a stream of them. Pure local arithmetic on transient, in-memory
   descriptors — no profile data involved. Returns the existing review's key,
   or null when the face is new. */
const SAME_FACE = 0.98;
function sameFaceKey(reviews, descriptor) {
  for (const r of reviews || []) {
    if (PGM_VISION.cosineSimilarity(descriptor, r.descriptor) >= SAME_FACE) return r.key;
  }
  return null;
}

/* One row per active tenant for the manual-mark list: who, today's state. */
function attendanceRows(tenants, events, localDate) {
  const today = (events || []).filter((e) => e.localDate === localDate && e.status !== "reversed");
  return (tenants || []).filter((t) => t.status === "active").map((t) => {
    const ev = today.find((e) => e.tenantId === t.id);
    return { tenant: t, method: ev ? ev.method : null, eventId: ev ? ev.id : null };
  });
}

/* ---------- presentational components ---------- */

/* CameraCapture({ actions, idleText }) — owns the video element the frame
   sources draw into. actions: [{ label, primary, onClick }]. */
function CameraCapture(props) {
  const node = h('<div class="camera-capture card"><h2>Camera</h2>' +
    '<div class="cam-frame"></div>' +
    '<div class="actions" style="display:flex;gap:8px;flex-wrap:wrap"></div></div>');
  /* the video element is owned by the view and survives paints — a frame
     source holds a playing element; swapping nodes would orphan it */
  const frame = node.querySelector(".cam-frame");
  frame.appendChild(props.video || h('<video class="cam-video" playsinline muted></video>'));
  frame.appendChild(h('<div class="cam-idle sub">' + esc(props.idleText || "Camera off — open the camera or pick a video file.") + "</div>"));
  const actions = node.querySelector(".actions");
  (props.actions || []).forEach((a) => {
    const b = h('<button class="btn ' + (a.primary ? "primary" : "") + '">' + esc(a.label) + "</button>");
    b.addEventListener("click", a.onClick);
    actions.appendChild(b);
  });
  return node;
}

/* MatchReviewCard({ kind, tenantName, score, thumbUrl, onConfirm, onDecline })
   — one face awaiting the human gate. Unmatched faces render a decline-only
   card; nothing writes without the explicit confirm. */
function MatchReviewCard(props) {
  const isMatch = props.kind === "match";
  const node = h('<div class="match-card' + (isMatch ? "" : " unmatched") + '">' +
    '<div class="thumb">' + (props.thumbUrl ? '<img alt="Reference photo" src="' + esc(props.thumbUrl) + '">' : '<span class="ph">👤</span>') + "</div>" +
    '<div class="grow"><div class="t">' + (isMatch ? esc(props.tenantName) : "Unmatched face") + "</div>" +
    '<div class="d">' + (isMatch ? "match score " + Math.round(props.score * 100) + "%" : "not near any consenting tenant") + "</div></div>" +
    '<div class="actions"></div></div>');
  const actions = node.querySelector(".actions");
  if (isMatch && props.onConfirm) {
    const ok = h('<button class="btn small primary">Confirm attendance</button>');
    ok.addEventListener("click", props.onConfirm);
    actions.appendChild(ok);
  }
  if (props.onDecline) {
    const no = h('<button class="btn small">Dismiss</button>');
    no.addEventListener("click", props.onDecline);
    actions.appendChild(no);
  }
  return node;
}

/* HeadcountDial({ count, onCapture, captureLabel, sub }) — one tap, a number,
   never a frame. */
function HeadcountDial(props) {
  const node = h('<div class="headcount-dial card"><h2>Headcount</h2>' +
    '<div class="dial"><div class="v">' + (props.count == null ? "—" : esc(String(props.count))) + "</div>" +
    '<div class="k">' + esc(props.sub || "people in the last frame") + "</div></div>" +
    '<div class="actions"><button class="btn primary cap">' + esc(props.captureLabel || "Count people in frame") + "</button></div></div>");
  node.querySelector(".cap").addEventListener("click", props.onCapture);
  return node;
}

/* ---------- the view ---------- */

function cameraView(root) {
  const profile = currentProfile();
  const wrap = h("<div></div>");
  root.appendChild(wrap);
  if (!profile || profile.role !== "manager") {
    wrap.appendChild(h('<div class="card"><div class="empty">The camera view is for managers. Your account cannot open it.</div></div>'));
    return;
  }

  const today = todayISO();
  const state = {
    source: null,           // active frame source (camera / video file)
    pipeline: null,
    provider: null,         // face-api provider, created lazily
    attendance: [],         // today's + recent attendance events (JSON only)
    reviews: [],            // one review card per face seen this session
    seq: 0,                 // review card key sequence
    headcount: null,
    propertyId: (profile.propertyIds || [])[0] || null,
    enrolling: null,        // tenant id mid-enrollment
    videoEl: null,          // persistent video element, survives paints
  };

  /* cleanup when the app renders another view (hash change) — a live
     getUserMedia stream must not outlive the view that opened it */
  window.__pgmViewCleanup = () => {
    window.__pgmCameraActive = false;
    if (state.pipeline) state.pipeline.stop();
    if (state.source) state.source.close().catch(() => {});
  };

  function paint() {
    wrap.innerHTML = "";
    wrap.appendChild(h('<div class="card dash-head"><h2>Camera attendance</h2><p class="sub">' +
      esc(new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })) +
      " · faces are matched on this device and committed only after you confirm</p></div>"));

    // source panel
    const file = h('<input type="file" accept="video/*" class="hidfile" hidden>');
    wrap.appendChild(file);
    wrap.appendChild(CameraCapture({
      video: videoEl(),
      actions: [
        { label: state.source ? "Stop" : "Open camera", primary: !state.source, onClick: toggleCamera },
        { label: "Use a video file", onClick: () => file.click() },
      ],
    }));
    file.addEventListener("change", () => {
      if (file.files && file.files[0]) openFileSource(file.files[0]);
    });
    /* paint rebuilds the frame — reapply the live state the source holds,
       or every detection paint would flash the panel back to its idle look */
    camFrameLive(!!state.source);

    // review area — the human gate
    const visible = state.reviews.filter((p) => p.kind === "match" || p.kind === "unmatched");
    const review = h('<div class="review-area"></div>');
    wrap.appendChild(review);
    if (!visible.length && state.source) {
      review.appendChild(h('<div class="card"><div class="empty">Looking for faces…</div></div>'));
    }
    visible.forEach((p) => {
      const thumb = p.photoPath
        ? api.photoUrl(p.photoPath, "face-reference").catch(() => null)
        : Promise.resolve(null);
      thumb.then((url) => {
        review.appendChild(MatchReviewCard({
          kind: p.kind, tenantName: p.tenantName, score: p.score, thumbUrl: url,
          onConfirm: () => confirmMatch(p),
          onDecline: () => { p.kind = "dismissed"; paint(); },
        }));
      });
    });

    // headcount — a number, no image, no identity
    const props = profile.propertyIds || [];
    if (props.length > 1) {
      const sel = h('<div class="card"><h2>Property</h2><select class="hc-prop"></select></div>');
      const s = sel.querySelector("select");
      props.forEach((pid) => {
        const p = byId("properties", pid);
        const opt = h("<option value=\"" + esc(pid) + "\">" + esc(p ? p.name : pid) + "</option>");
        if (pid === state.propertyId) opt.setAttribute("selected", "selected");
        s.appendChild(opt);
      });
      s.addEventListener("change", () => { state.propertyId = s.value; });
      wrap.appendChild(sel);
    }
    wrap.appendChild(HeadcountDial({
      count: state.headcount,
      onCapture: captureHeadcount,
      sub: props.length ? "people in the last frame · " + esc((byId("properties", state.propertyId) || {}).name || "") : "no property linked to your account",
    }));

    // attendance + manual mark list
    const rows = attendanceRows(db.tenants, state.attendance, today);
    const att = h('<div class="card"><h2>Today\'s attendance</h2><div class="rb"></div></div>');
    const rb = att.querySelector(".rb");
    if (!rows.length) rb.appendChild(h('<div class="empty">No active tenants yet.</div>'));
    rows.forEach((r) => {
      const line = h('<div class="item"><div class="grow"><div class="t">' + esc(r.tenant.name) + "</div>" +
        '<div class="d">' + (r.method ? (r.method === "face" ? "confirmed via camera" : "marked manually") : "not marked today") + "</div></div>" +
        '<div class="actions"></div></div>');
      const act = line.querySelector(".actions");
      if (!r.method) {
        const b = h('<button class="btn small">Mark manual</button>');
        b.addEventListener("click", () => markManual(r.tenant));
        act.appendChild(b);
        // re-enrolling an already-enrolled tenant is an upsert — always offered
        const e = h('<button class="btn small">Enroll face</button>');
        e.addEventListener("click", () => { state.enrolling = state.enrolling === r.tenant.id ? null : r.tenant.id; paint(); });
        act.appendChild(e);
      }
      rb.appendChild(line);

      // enrollment: the visible plain-language consent step, inline
      if (state.enrolling === r.tenant.id && !r.method) {
        rb.appendChild(enrollmentPanel(r.tenant));
      }
    });
    wrap.appendChild(att);
  }

  function provider() {
    if (!state.provider) state.provider = PGM_VISION.faceApiProvider();
    return state.provider;
  }

  /* one persistent video element per view — frame sources hold it across
     paints; a DOM query would return whichever node the last paint built */
  function videoEl() {
    if (!state.videoEl) state.videoEl = h('<video class="cam-video" playsinline muted></video>');
    return state.videoEl;
  }

  async function toggleCamera() {
    if (state.source) {
      state.pending = [];
      state.pipeline.stop();
      state.pipeline = null;
      await state.source.close().catch(() => {});
      state.source = null;
      window.__pgmCameraActive = false;
      camFrameLive(false);
      paint();
      return;
    }
    try {
      await PGM_VISION.ensureFaceApi();
      provider().warm();
      const src = PGM_VISION.cameraSource(videoEl());
      await src.open();
      camFrameLive(true);
      startPipeline(src);
    } catch (err) {
      toast("Camera unavailable — use a video file instead (" + (err && err.message ? err.message : "permission denied") + ")");
    }
  }

  function camFrameLive(on) {
    const f = wrap.querySelector(".cam-frame");
    if (f) f.classList.toggle("live", on);
  }

  async function openFileSource(f) {
    if (state.pipeline) state.pipeline.stop();
    if (state.source) await state.source.close().catch(() => {});
    try {
      await PGM_VISION.ensureFaceApi();
      provider().warm();
      const src = PGM_VISION.videoFileSource(videoEl(), f);
      await src.open();
      camFrameLive(true);
      startPipeline(src);
    } catch (err) {
      toast("Could not play that file: " + (err && err.message ? err.message : "unknown"));
    }
  }

  function startPipeline(src) {
    state.source = src;
    /* a live source pins the view: background sync re-renders must not run
       the view cleanup and kill detection mid-run (store.js reads this) */
    window.__pgmCameraActive = true;
    state.reviews = []; // a new session — the gate resets with the source
    state.pipeline = PGM_VISION.createPipeline({
      source: src,
      provider: provider(),
      pollMs: src.label === "fixture" ? 250 : 900,
      onDetections: (faces) => { (faces || []).forEach(handleFace); paint(); },
      onExhausted: () => { state.source = null; window.__pgmCameraActive = false; paint(); },
      onError: (err) => console.error("vision pipeline:", err && err.message),
    });
    state.pipeline.start(); // createPipeline returns a stopped loop — run it
    paint();
  }

  /* One new face → one review card, resolved by the match_face RPC. Faces
     already on screen are absorbed by sameFaceKey — one person, one card,
     one RPC. */
  function handleFace(face) {
    if (!face || !face.descriptor) return;
    if (sameFaceKey(state.reviews, face.descriptor)) return;
    const review = { key: "f" + state.seq++, kind: "pending", descriptor: face.descriptor };
    state.reviews.push(review);
    api.matchFace(face.descriptor)
      .then((m) => {
        if (m && byId("tenants", m.tenantId)) {
          review.kind = "match";
          review.tenantId = m.tenantId;
          review.tenantName = byId("tenants", m.tenantId).name;
          review.score = m.score;
          review.photoPath = m.photoPath;
        } else {
          review.kind = "unmatched";
        }
      })
      .catch((err) => {
        // a failed lookup must not look like a confirmed match — surface it
        console.error("match_face:", err && err.message);
        review.kind = "error";
      })
      .then(paint);
  }

  /* The ONLY write path for face-marked attendance: explicit confirm → the
     audited record_attendance RPC (offline-queued as JSON, never frames). */
  function confirmMatch(p) {
    commitCameraEvent("attendanceEvents", { tenantId: p.tenantId, localDate: today, method: "face", matchScore: p.score })
      .then(() => { p.kind = "done"; return load(); })
      .catch((err) => saveError(err));
  }

  function markManual(tenant) {
    commitCameraEvent("attendanceEvents", { tenantId: tenant.id, localDate: today, method: "manual", matchScore: null })
      .then(() => load())
      .catch((err) => saveError(err));
  }

  function captureHeadcount() {
    if (!state.propertyId) { toast("This account has no property to log headcount for."); return; }
    const target = state.source ? state.source.target() : null;
    if (!target) { toast("Open the camera or a video file first — the count comes from the frame in view."); return; }
    provider().detect(target).then((faces) => {
      state.headcount = faces.length;
      commitCameraEvent("headcountEvents", { propertyId: state.propertyId, capturedCount: faces.length, inFrameLimit: faces.length })
        .then(() => { toast("Headcount logged: " + faces.length); paint(); })
        .catch((err) => { saveError(err); paint(); });
    }).catch((err) => toast("Count failed: " + (err && err.message ? err.message : "unknown")));
  }

  /* Enrollment: one reference photo + one client-computed embedding, behind a
     visible plain-language consent step. */
  function enrollmentPanel(tenant) {
    const panel = h('<div class="item enroll">' +
      '<div class="consenttext"><b>Before we save a face for ' + esc(tenant.name) + ":</b> one photo of their face is stored privately, " +
      "and a numeric face signature (never the photo itself) is used to recognize them at the gate. " +
      "It is deleted the moment consent is revoked, and it never leaves this app's storage.</div>" +
      '<div class="actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
      '<input class="basis" type="text" placeholder="Consent basis (e.g. verbal at move-in)" value="verbal at move-in">' +
      '<button class="btn small primary docap">Capture &amp; enroll</button>' +
      '<button class="btn small cancel">Cancel</button></div></div>');
    panel.querySelector(".cancel").addEventListener("click", () => { state.enrolling = null; paint(); });
    panel.querySelector(".docap").addEventListener("click", () => {
      const target = state.source ? state.source.target() : null;
      if (!target) { toast("Open the camera or a video file with the tenant\'s face in frame first."); return; }
      const btn = panel.querySelector(".docap");
      btn.disabled = true;
      provider().detect(target).then(async (faces) => {
        if (!faces.length) { toast("No face found in the frame — try again with better light."); btn.disabled = false; return; }
        const basis = panel.querySelector(".basis").value.trim() || "verbal";
        const embedding = faces[0].descriptor;
        const blob = await frameToJpeg(target);
        const path = await api.uploadFaceReference(tenant.id, blob);
        await api.rpc("set_face_consent", {
          p_tenant_id: tenant.id, p_consent: true, p_basis: basis,
          p_embedding: embedding, p_reference_photo_path: path,
        });
        state.enrolling = null;
        toast("Face enrolled for " + tenant.name + ".");
        await load();
      }).catch((err) => {
        btn.disabled = false;
        saveError(err);
      });
    });
    return panel;
  }

  function frameToJpeg(target) {
    return new Promise((resolve, reject) => {
      const c = document.createElement("canvas");
      c.width = target.videoWidth || target.naturalWidth || 320;
      c.height = target.videoHeight || target.naturalHeight || 240;
      c.getContext("2d").drawImage(target, 0, 0);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("could not capture the frame"))), "image/jpeg", 0.85);
    });
  }

  async function load() {
    try {
      state.attendance = await api.fetchCollection("attendanceEvents");
      paint();
    } catch (err) {
      saveError(err);
    }
  }

  load();
}

/* Registry + Node test surface (the browser resolves these as globals via
   index.html — dashboards.js declares the shared Views object first). */
if (typeof Views !== "undefined" && typeof window !== "undefined") Views.camera = cameraView;
if (typeof module !== "undefined" && module.exports) {
  module.exports = { sameFaceKey, attendanceRows, CameraCapture, MatchReviewCard, HeadcountDial, cameraView };
}
