/* PG Manager — meter photo, taken from inside the app.

   Pick PG → pick room → take a photo with the camera or choose one from the
   gallery → type the number on the meter → save. The photo is the proof:
   it goes to the private meter-photos bucket and the reading always lands
   as "to check", so the owner sees photo and number side by side and
   approves with one tap. A manager never approves a reading.

   Reading the digits automatically (OCR) plugs in later at the marked
   spot; until then the person types the number while looking at the photo. */
"use strict";

const METER_JUMP = 3; // units above 3× the room's usual use are called out

function meterRoomState(room, month) {
  const rd = db.readings.find((r) => r.roomId === room.id && r.month === month);
  const last = db.readings.filter((r) => r.roomId === room.id && r.month < month && r.status !== "rejected")
    .sort((a, b) => b.month.localeCompare(a.month))[0] || null;
  const used = db.readings.filter((r) => r.roomId === room.id && r.month < month && (r.status === "verified" || r.status === "charged"))
    .map((r) => Math.max(0, r.curr - r.prev));
  const avg = used.length ? used.reduce((a, u) => a + u, 0) / used.length : null;
  return { rd, last, avg };
}

/* Rooms in the manager's (or owner's) PGs that still need this month's photo */
function roomsMissingMeter(month) {
  const m = month || thisMonth();
  return db.rooms.filter((r) => !db.readings.find((x) => x.roomId === r.id && x.month === m && x.status !== "rejected"));
}

/* Entry point. opts.roomId jumps straight to that room. */
function meterPhotoFlow(opts) {
  opts = opts || {};
  const month = thisMonth();
  if (opts.roomId) return meterRoomStep(byId("rooms", opts.roomId), month);
  if (!db.rooms.length) { toast("Add rooms first: PGs → a PG → + Add room."); return; }
  meterPickRoom(month, (typeof pgScope !== "undefined" && pgScope) || "");
}

function meterPickRoom(month, propId) {
  const props = db.properties.slice().sort((a, b) => a.name.localeCompare(b.name));
  if (!propId || !props.find((p) => p.id === propId)) propId = props.length ? props[0].id : "";
  const box = h('<div class="meterflow"><h2>Meter photo · ' + esc(fmtMonth(month)) + '</h2><p class="sub">Which room?</p></div>');
  if (props.length > 1) {
    const chips = h('<div class="chips meterpgs"></div>');
    props.forEach((p) => {
      const left = db.rooms.filter((r) => r.propId === p.id && roomsMissingMeter(month).includes(r)).length;
      const c = h('<button type="button" class="chip' + (p.id === propId ? " on" : "") + '">' + esc(p.name) + (left ? ' <span class="n">' + left + "</span>" : "") + "</button>");
      c.addEventListener("click", () => meterPickRoom(month, p.id));
      chips.appendChild(c);
    });
    box.appendChild(chips);
  }
  const rooms = db.rooms.filter((r) => r.propId === propId).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const list = h('<div class="meterrooms"></div>');
  if (!rooms.length) list.appendChild(h('<div class="empty">This PG has no rooms yet.</div>'));
  rooms.forEach((room) => {
    const { rd } = meterRoomState(room, month);
    const done = rd && rd.status !== "rejected";
    const b = h('<button type="button" class="meterroom' + (done ? " done" : "") + '"><b>' + esc(room.name) + "</b><span>" +
      (done ? "✓ Done · " + rd.curr : "Photo needed") + "</span></button>");
    b.addEventListener("click", () => meterRoomStep(room, month));
    list.appendChild(b);
  });
  box.appendChild(list);
  const cancel = h('<button type="button" class="btn ghost">Close</button>');
  cancel.addEventListener("click", closeModal);
  box.appendChild(cancel);
  openModal(box);
}

function meterRoomStep(room, month) {
  if (!room) return;
  const { rd, last } = meterRoomState(room, month);
  if (rd && rd.status === "charged") { toast(room.name + ": the " + fmtMonth(month) + " bill is already added. Nothing to redo."); return; }
  if (rd && rd.status === "verified" && !isOwner()) { toast(room.name + ": the owner already approved " + rd.curr + " for " + fmtMonth(month) + ". Ask the owner if it needs changing."); return; }
  const box = h('<div class="meterflow"><h2>' + esc(room.name) + " · " + esc(displayName("properties", room.propId)) + "</h2>" +
    '<p class="sub">' + (last ? "Last reading: <b>" + last.curr + "</b> (" + esc(fmtMonth(last.month)) + ")" : "No earlier reading for this room.") +
    (rd && rd.status !== "rejected" ? "<br>Already sent for " + esc(fmtMonth(month)) + ": <b>" + rd.curr + "</b>. A new photo replaces it." : "") + "</p>" +
    '<div class="bigchoice"><button type="button" class="btn primary" data-src="camera">📷 Take photo</button>' +
    '<button type="button" class="btn" data-src="gallery">🖼️ Choose from gallery</button></div>' +
    '<button type="button" class="btn ghost back">‹ Other room</button></div>');
  box.querySelector(".back").addEventListener("click", () => meterPickRoom(month, room.propId));
  box.querySelectorAll("[data-src]").forEach((b) => b.addEventListener("click", async () => {
    const file = await pickFile("image/*", b.getAttribute("data-src") === "camera" ? "environment" : "");
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast("Please choose a photo."); return; }
    meterConfirmStep(room, month, file);
  }));
  openModal(box);
}

async function meterConfirmStep(room, month, file) {
  const { rd, last, avg } = meterRoomState(room, month);
  const blob = await shrinkImage(file, 1600, 0.85);
  const url = URL.createObjectURL(blob);
  const rate = Number(db.settings.elecRate) || 0;
  const box = h('<form class="meterflow" novalidate><h2>' + esc(room.name) + " · " + esc(fmtMonth(month)) + "</h2>" +
    '<img class="meterpreview" alt="Meter photo" src="' + url + '">' +
    (last ? "" : '<div class="field"><label>Last month’s reading</label><input name="prev" type="number" inputmode="numeric" min="0" required></div>') +
    '<div class="field"><label>Number on the meter now</label><input name="curr" type="number" inputmode="numeric" min="0" required autofocus>' +
    '<small class="mutetext">Type the black digits. Leave out any red digit or decimal.</small></div>' +
    '<div class="meterhint" aria-live="polite"></div>' +
    '<div class="actions"><button type="submit" class="btn primary">Save reading</button><button type="button" class="btn ghost retake">Take again</button></div></form>');
  const hint = box.querySelector(".meterhint");
  const prevOf = () => last ? Number(last.curr) : Number(box.querySelector('[name="prev"]').value);
  const check = () => {
    const c = box.querySelector('[name="curr"]').value;
    const p = prevOf();
    hint.className = "meterhint";
    if (c === "" || isNaN(p)) { hint.textContent = ""; return null; }
    const units = Number(c) - p;
    if (units < 0) { hint.classList.add("bad"); hint.textContent = "This is less than last month (" + p + "). Look at the photo again."; return "low"; }
    const note = avg != null && units > METER_JUMP * avg ? " · much more than usual (about " + Math.round(avg) + "). Please check." : "";
    hint.classList.add(note ? "warn" : "good");
    hint.textContent = units + " units" + (rate ? " · " + fmtINR(units * rate) : "") + note;
    return note ? "jump" : "ok";
  };
  box.addEventListener("input", check);
  box.querySelector(".retake").addEventListener("click", () => { URL.revokeObjectURL(url); meterRoomStep(room, month); });
  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const state = check();
    const curr = Number(box.querySelector('[name="curr"]').value);
    const prev = prevOf();
    if (box.querySelector('[name="curr"]').value === "" || isNaN(prev)) { hint.className = "meterhint bad"; hint.textContent = "Type the number on the meter."; return; }
    if (state === "low") return;
    const btn = box.querySelector('[type="submit"]');
    btn.disabled = true; btn.textContent = "Saving…";
    try {
      const path = await api.uploadMeterPhoto(room.id, month, blob);
      const failed = ["typed"];
      if (state === "jump") failed.push("jump");
      const gateResults = { failed, units: curr - prev, trailingAverage: avg, takenBy: (currentProfile() || {}).name || "" };
      // OCR goes here later: fill extractedValue/confidence from the photo.
      const fields = { prev, curr, rate, photoUrl: path, extractedValue: null, confidence: null, status: "flagged", gateResults };
      if (rd) save("readings", Object.assign({}, rd, fields), "update", "Meter photo again: " + room.name + " " + fmtMonth(month));
      else save("readings", Object.assign({ id: uid("read"), roomId: room.id, month }, fields), "create", "Meter photo: " + room.name + " " + fmtMonth(month));
      URL.revokeObjectURL(url);
      closeModal();
      toast("Saved. " + room.name + ": " + (curr - prev) + " units. The owner will check the photo.");
      render();
      const left = roomsMissingMeter(month).filter((r) => r.propId === room.propId && r.id !== room.id);
      if (left.length) setTimeout(() => meterPickRoom(month, room.propId), 400);
    } catch (err) {
      btn.disabled = false; btn.textContent = "Save reading";
      handleSaveError(err);
    }
  });
  openModal(box);
  setTimeout(() => { const i = box.querySelector('[name="' + (last ? "curr" : "prev") + '"]'); if (i) i.focus(); }, 50);
}

/* Plain words for why a reading waits for the owner */
const METER_REASONS = { typed: "number typed from the photo", jump: "much more than usual", confidence: "camera not sure", reversed: "less than last month" };
function meterReasons(rd) {
  const f = (rd.gateResults && rd.gateResults.failed) || [];
  return f.map((k) => METER_REASONS[k] || k).join(" · ");
}
