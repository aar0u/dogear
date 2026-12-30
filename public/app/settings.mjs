// Reading settings: their values, applying them to the page (theme, paper, the
// line grid), keep-awake, and the sync of the ones that follow the reader.

import { reauth } from "./auth.mjs";
import { capped } from "./net.mjs";
import { $ } from "./ui.mjs";

// paper colors: the [data-bg] values, in display order; "" is the theme
// default. Display names live in i18n.js under "bg.<value>".
export const BACKGROUNDS = [
  "", "light-brown", "mid-brown", "gold-brown", "dark-brown", "snow-white",
  "pink", "light-orange", "light-yellow", "light-green", "light-cyan",
  "light-blue", "light-purple", "magenta",
];

// factory defaults: light theme, 金褐 paper (sampled off the user's preferred
// reader screenshot, #e0cb97) — a value the user ever set on this
// device (even back to these) always wins; null means untouched
export const DEFAULTS = { theme: "light", bg: "gold-brown", size: 22, leading: 4 / 3, width: 38 };

// line length choices, in em (about characters per line for CJK)
export const WIDTHS = [28, 34, 38, 46, 56];

// line spacing choices: 行距 ÷ 字號
export const LEADINGS = [1.2, 4 / 3, 1.5, 1.7, 1.9, 2.1];

// bg and leading sync to the server (settingsChanged marks + schedules the
// push); theme and size deliberately stay per-device
export const settings = {
  // Text size in CSS pixels. Per-device like theme: a phone and a desktop want
  // different sizes for the same text, so syncing it would make one of them wrong.
  get size() {
    const v = Number(localStorage.getItem("dogear_size"));
    return v >= 12 && v <= 60 ? v : DEFAULTS.size;
  },
  set size(v) {
    localStorage.setItem("dogear_size", String(Math.min(60, Math.max(12, Math.round(v)))));
    applySettings();
  },
  get leading() {
    const v = Number(localStorage.getItem("dogear_leading"));
    return v >= 1.1 && v <= 2.5 ? v : DEFAULTS.leading;
  },
  set leading(v) { localStorage.setItem("dogear_leading", String(v)); applySettings(); settingsChanged(); },
  // Line length in em. Per-device like size: it depends on the screen.
  get width() {
    const v = Number(localStorage.getItem("dogear_width"));
    return WIDTHS.includes(v) ? v : DEFAULTS.width;
  },
  set width(v) { localStorage.setItem("dogear_width", String(v)); applySettings(); },
  get theme() { return localStorage.getItem("dogear_theme") ?? DEFAULTS.theme; },
  set theme(v) { localStorage.setItem("dogear_theme", v); applySettings(); },
  get bg() { return localStorage.getItem("dogear_bg") ?? DEFAULTS.bg; },
  set bg(v) { localStorage.setItem("dogear_bg", v); applySettings(); settingsChanged(); },
};

const systemDark = matchMedia("(prefers-color-scheme: dark)");
systemDark.addEventListener("change", applySettings);

export function applySettings() {
  const root = document.documentElement;
  // "auto" is resolved here, so the CSS knows only light and dark
  root.dataset.theme = settings.theme === "auto" ? (systemDark.matches ? "dark" : "light") : settings.theme;
  if (settings.bg) root.dataset.bg = settings.bg;
  else delete root.dataset.bg;
  // the browser's own bars take the paper colour too
  $('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--bg").trim();
  applyGrid(); // the line size and height are derived from the settings
}

// ---------- line grid ----------
//
// The text size is a number of pixels, and the line height follows from it:
//
//     font  = the chosen size
//     pitch = font × leading                the line height, a whole number of px
//                                           (iOS snaps line advances to whole
//                                           pixels; a fractional pitch made
//                                           the lines drift)
//
// The document scrolls, freely. `band` is the document y of the first line
// at scroll 0 (#content's padding-top), which is where a restored position
// and the position tracker look.
export const GRID = { pitch: 0, band: 0 };

function gridPitch() {
  // changing the leading moves the lines apart without resizing the text
  const font = settings.size;
  return { font, pitch: Math.max(8, Math.round(font * settings.leading)) };
}

export function applyGrid() {
  const c = $("#content");
  if (!c) return;
  const { font, pitch } = gridPitch();
  GRID.pitch = pitch;
  GRID.band = parseFloat(getComputedStyle(c).paddingTop);
  c.style.maxWidth = settings.width + "em";
  c.style.fontSize = font.toFixed(2) + "px";
  c.style.lineHeight = pitch + "px";
  // paragraph gaps and the chapter head ride this, so every block's size
  // stays a whole number of lines
  c.style.setProperty("--pitch", pitch + "px");
  // so do pictures: never enlarged, and small enough to be seen whole
  for (const f of c.querySelectorAll("figure")) {
    const { width, height } = f.dataset;
    const h = Math.min(height, (f.clientWidth * height) / width, innerHeight * 0.7);
    f.style.height = Math.max(1, Math.ceil(h / pitch)) * pitch + "px";
  }
}

// ---------- keep awake ----------

// Screen Wake Lock (iOS 16.4+): keep the display on while reading. A
// per-device choice like theme — it is about THIS screen's battery. The
// system releases the lock whenever the app hides; the visibilitychange
// hook re-acquires on return.
let wakeLock = null;
export const wakeOn = () => localStorage.getItem("dogear_wake") === "1";
export async function applyWakeLock() {
  $("#wakeBtn")?.classList.toggle("active", wakeOn());
  const want = wakeOn() && document.visibilityState === "visible" && !!$("#content");
  if (want && !wakeLock && "wakeLock" in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } catch { /* denied (e.g. low-power mode) — retried on next visibility flip */ }
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}
document.addEventListener("visibilitychange", applyWakeLock);
export function toggleWake() {
  localStorage.setItem("dogear_wake", wakeOn() ? "0" : "1");
  applyWakeLock();
}

// ---------- sync (mirrors the position sync in position.mjs) ----------
// dogear_settings_ts = ms epoch of the last local change (or the server
// updatedAt after a server-wins reconcile); LWW arbitrates across devices.

export let settingsDirty = false;
let settingsTimer = 0;

function settingsChanged() {
  try { localStorage.setItem("dogear_settings_ts", String(Date.now())); } catch { /* private mode */ }
  settingsDirty = true;
  if (!settingsTimer) settingsTimer = setTimeout(() => flushSettings(), 2000);
}

export async function flushSettings(useBeacon = false) {
  if (settingsTimer) { clearTimeout(settingsTimer); settingsTimer = 0; }
  if (!settingsDirty) return;
  const body = JSON.stringify({
    settings: { bg: settings.bg, leading: Number(settings.leading.toFixed(3)) },
    updatedAt: Number(localStorage.getItem("dogear_settings_ts")) || Date.now(),
  });
  settingsDirty = false;
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon("/api/settings", new Blob([body], { type: "application/json" }));
    return;
  }
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    // an evicted cookie: repair it for the retry the timer already owns
    if (res.status === 401) reauth();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    // a push lost here self-heals: next boot's resolveSettings sees the
    // local ts still ahead of the server row and re-pushes
    settingsDirty = true;
    if (!settingsTimer) settingsTimer = setTimeout(() => flushSettings(), 15_000);
  }
}

// Boot-time reconcile against the server's settings. Called
// BEFORE the reader shell is built (in parallel with resolvePosition), so a
// server-wins apply never reflows a rendered chapter — if this ever moves
// after openChapter, a paper-colour or spacing change must call reanchor().
export async function resolveSettings() {
  const localTs = Number(localStorage.getItem("dogear_settings_ts")) || 0;
  let remote = null;
  try {
    // capped for the same reason as the position, and safe for the same
    // reason: settings are LWW by updated_at too, so a timed-out reconcile
    // re-pushes local rather than losing a newer server row
    const res = await fetch("/api/settings", capped());
    if (!res.ok) return;
    const data = await res.json();
    if (data.settings) remote = data;
  } catch { return; } // offline/slow: keep local, retry next boot
  if (remote && remote.updatedAt > localTs) {
    // server wins — write the mirrors directly, NOT via the setters (a
    // setter would bump the ts and re-push what we just received)
    try {
      localStorage.setItem("dogear_bg", remote.settings.bg); // "" = explicit default
      if (typeof remote.settings.leading === "number")
        localStorage.setItem("dogear_leading", String(remote.settings.leading));
      localStorage.setItem("dogear_settings_ts", String(remote.updatedAt));
    } catch { /* private mode: applied for this session only */ }
    applySettings();
    return;
  }
  if (localTs > (remote?.updatedAt ?? 0)) { // changed here since, or never pushed
    settingsDirty = true;
    flushSettings();
  }
}
