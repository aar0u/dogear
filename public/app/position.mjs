// The reading position: saved on this device at once, synced to the server, and
// reconciled with other devices (last write wins).

import { t } from "/i18n.js";
import { reauth } from "./auth.mjs";
import { state } from "./book.mjs";
import { capped } from "./net.mjs";
import { $, el } from "./ui.mjs";

const posKey = () => `dogear_pos_${state.id}`;

export function savePos() {
  const last = state.lastSaved;
  if (last && last.chapter === state.idx && last.offset === state.off) return; // nothing moved
  const rec = { chapter: state.idx, offset: state.off, updatedAt: Date.now() };
  state.lastSaved = rec;
  try { localStorage.setItem(posKey(), JSON.stringify(rec)); } catch { /* full/blocked */ }
  state.dirty = true;
  setSyncDot("pending");
  if (!state.syncTimer) state.syncTimer = setTimeout(() => flush(), 10_000);
}

let posInFlight = null;
export async function flush(useBeacon = false) {
  if (state.syncTimer) { clearTimeout(state.syncTimer); state.syncTimer = 0; }
  if (useBeacon) return sendPosition(true); // pagehide: no time to wait for anyone
  // One position write at a time. WebDAV (Koofr) locks a file while a PUT to
  // it runs, so overlapping writes answer 423 and each waits for the slowest;
  // a write that finds one in flight waits, then sends only if something
  // newer is still unsent (sendPosition clears `dirty` before its first await).
  while (posInFlight) await posInFlight;
  if (!state.dirty || !state.lastSaved) return;
  posInFlight = sendPosition(false).finally(() => { posInFlight = null; });
  return posInFlight;
}

async function sendPosition(useBeacon) {
  if (!state.dirty || !state.lastSaved) return;
  const body = JSON.stringify({
    book: state.id,
    chapter: state.lastSaved.chapter,
    offset: state.lastSaved.offset,
    updatedAt: state.lastSaved.updatedAt,
  });
  state.dirty = false;
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon("/api/position", new Blob([body], { type: "application/json" }));
    return;
  }
  setSyncDot("sending");
  try {
    const res = await fetch("/api/position", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true, // outlives the page if leaveToShelf's cap lets go first
    });
    // an evicted cookie: repair it for the retry the timer already owns
    if (res.status === 401) reauth();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setSyncDot("ok"); // also replaces the corner blink for this case
  } catch {
    state.dirty = true;
    setSyncDot("err");
    if (!state.syncTimer) state.syncTimer = setTimeout(() => flush(), 15_000);
  }
}

// The server's row for this book, or null for anything that went wrong
// (offline, timed out, a dead API, a revoked key) — every caller's answer to
// "no remote" is the same: keep what the device holds.
export async function fetchRemotePosition(opts) {
  try {
    const res = await fetch(`/api/position?book=${encodeURIComponent(state.id)}`, opts);
    const data = await res.json();
    if (!data.position) return null;
    return {
      chapter: data.position.chapter,
      offset: data.position.char_off,
      updatedAt: data.position.updated_at,
    };
  } catch {
    return null;
  }
}

export async function resolvePosition() {
  let local = null;
  try { local = JSON.parse(localStorage.getItem(posKey())); } catch { /* ignore */ }
  // capped: resuming must not wait on a bookmark the device already holds.
  // Losing this race cannot lose progress — the server takes a position
  // write only when its updated_at is newer (LWW), so the local-wins flush
  // that follows a timeout can never clobber a fresher remote bookmark.
  const remote = await fetchRemotePosition(capped());

  const pick =
    [local, remote].filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] ??
    { chapter: 0, offset: 0, updatedAt: 0 };
  if (local && (!remote || (local.updatedAt || 0) > (remote.updatedAt || 0))) {
    state.dirty = true; // local progress the server hasn't seen yet
    state.lastSaved = local;
  }
  // a synced bookmark that lands far from where THIS device last was gets a
  // one-tap way back (a runaway bookmark — narration left playing, a TOC
  // mis-tap on another device — must never cost the reader their position)
  if (pick === remote && local && Math.abs(remote.chapter - local.chapter) >= 2)
    pick.back = { chapter: local.chapter, offset: local.offset };
  // another device's bookmark won over this one's: worth the corner blink
  if (pick === remote && (!local || (remote.updatedAt || 0) > (local.updatedAt || 0)))
    pick.pulled = true;
  pick.chapter = Math.min(Math.max(pick.chapter ?? 0, 0), state.manifest.chapters.length - 1);
  pick.offset = Math.max(pick.offset ?? 0, 0);
  // the resume baseline: savePos treats an unchanged position as already
  // synced — merely opening a link must never re-write the bookmark or
  // bump its timestamp (位置變動才觸發同步)
  state.lastSaved = { chapter: pick.chapter, offset: pick.offset, updatedAt: pick.updatedAt || 0 };
  return pick;
}

// ---------- the sync light ----------

export let syncState = "ok"; // ok | pending | sending | err

// One indicator, two places, the same states and colours: the dot in the
// footer bar, and a copy in the screen corner for when that bar is hidden
// while reading. pending (amber) = changed, waiting to upload; sending (ring)
// = the upload is out; ok (green) = the server has it, the corner copy fades
// after a moment; err (red) = failed, stays until a retry succeeds. No words —
// they live in title/aria-label.
let syncChipTimer = 0;
function setSyncDot(s) {
  syncState = s;
  const label = t("sync." + s);
  const dot = $("#syncdot");
  if (dot) {
    dot.className = "syncdot " + s;
    dot.title = label;
  }
  const chip = $("#syncchip")
    ?? document.body.appendChild(el("div", { id: "syncchip", role: "status" }));
  clearTimeout(syncChipTimer);
  chip.className = "syncdot " + s;
  chip.title = label;
  chip.setAttribute("aria-label", label);
  chip.hidden = false;
  if (s === "ok") syncChipTimer = setTimeout(() => { chip.hidden = true; }, 1500);
}

// 同步成功的一閃 (user 08-28): the footer dot is inside a bar that is hidden
// while reading, so "did it sync" had no answer on the page itself. A fixed
// corner dot blinks once per CONFIRMED exchange — a flush the server took,
// or a bookmark pulled from another device at open — then leaves (app.css).
// Beacon flushes are fire-and-forget and get no blink: nothing confirms them.
let syncFlashTimer = 0;
export function syncFlash() {
  const d = $("#syncflash")
    ?? document.body.appendChild(el("div", { id: "syncflash", "aria-hidden": "true" }));
  d.classList.remove("on");
  void d.offsetWidth; // restart the animation when two confirmations overlap
  d.classList.add("on");
  clearTimeout(syncFlashTimer);
  syncFlashTimer = setTimeout(() => d.classList.remove("on"), 1800);
}
