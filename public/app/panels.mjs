// The reader's panels: settings, contents, keyboard help. (Bookmarks: marks.mjs.)

import { t } from "/i18n.js";
import { state } from "./book.mjs";
import { nav, openChapter, pageScroll } from "./chapter.mjs";
import { leaveReader } from "./leave.mjs";
import { toggleMarks } from "./marks.mjs";
import { toggleAudio, togglePlayPause } from "./narration.mjs";
import { flush } from "./position.mjs";
import { applyWakeLock, BACKGROUNDS, DEFAULTS, LEADINGS, settings, WIDTHS } from "./settings.mjs";
import { reanchor } from "./text.mjs";
import { $, el, panelHead } from "./ui.mjs";

function closePanels() {
  for (const id of ["toc", "marks"]) { const p = $("#" + id); if (p) p.hidden = true; }
  $("#settingsPanel")?.remove();
  $("#kbdHelp")?.remove();
}

// The progress line ("7/915 · 0.6%") toggles full screen. iPhone Safari has no
// Fullscreen API (only an installed home-screen app is full screen there), so
// the tap does nothing in that browser.
export function toggleFullscreen() {
  if (document.fullscreenElement) return void document.exitFullscreen?.();
  document.documentElement.requestFullscreen?.()?.catch(() => { /* refused here */ });
}

// ---------- settings ----------
//
// Lists and swatches you pick from, not buttons that cycle: a cycle makes you
// press through the choices you do not want, and a button cannot say what it is
// set to.

// The sizes offered, in pixels; the stored value is always among them.
function sizeOptions() {
  const sizes = new Set([14, 16, 18, 20, 22, 24, 26, 28, 32, 36, 40, 44, settings.size]);
  return [...sizes].sort((a, b) => a - b).map((n) => [n, String(n)]);
}

export function toggleSettings() {
  if ($("#settingsPanel")) return void $("#settingsPanel").remove();
  const select = (options, value, onChange) => {
    const s = el("select", { onchange: (e) => onChange(e.target.value) },
      options.map(([v, label]) => el("option", { value: String(v) }, label)));
    s.value = String(value);
    return s;
  };
  const row = (key, control) => el("label", { class: "set-row" }, el("span", {}, t(key)), control);
  const leading = LEADINGS.find((l) => Math.abs(l - settings.leading) < 0.01) ?? DEFAULTS.leading;
  const panel = el("div", { id: "settingsPanel", role: "dialog" },
    row("set.theme", select(
      [["auto", t("theme.auto")], ["light", t("theme.light")], ["dark", t("theme.dark")]],
      settings.theme, (v) => { settings.theme = v; })),
    // each swatch wears its paper through the same [data-bg] rules as the page
    el("fieldset", { class: "swatches", "aria-label": t("set.bg") },
      BACKGROUNDS.map((b) => {
        const name = t("bg." + (b || "default"));
        return el("input", {
          type: "radio", name: "bg", "data-bg": b, title: name, "aria-label": name,
          checked: b === settings.bg, onchange: () => { settings.bg = b; },
        });
      })),
    row("set.size", select(sizeOptions(), settings.size, (v) => { settings.size = Number(v); reanchor(); })),
    row("set.leading", select(
      LEADINGS.map((l) => [l, String(+l.toFixed(2))]),
      leading, (v) => { settings.leading = Number(v); reanchor(); })),
    row("set.width", select(
      WIDTHS.map((w) => [w, t("width." + w)]),
      settings.width, (v) => { settings.width = Number(v); reanchor(); })),
    el("div", { class: "set-links" },
      el("button", { class: "quiet", onclick: resetSettings }, t("set.reset")),
      // keyboard help is for a keyboard: not offered on a touch-only screen
      matchMedia("(pointer: fine)").matches
        ? el("button", { class: "quiet", onclick: toggleHelp }, t("set.keys")) : null));
  document.body.append(panel);
  // a press anywhere outside closes it
  const close = (e) => {
    if (panel.isConnected && e.target instanceof Element && e.target.closest("#settingsPanel, #settingsBtn")) return;
    panel.remove();
    removeEventListener("pointerdown", close, true);
  };
  addEventListener("pointerdown", close, true);
}

// Everything this panel sets, back to the defaults — including what is kept
// only on this device (the voice, the speed, keep-awake). The synced ones go
// through their setters, so the server copy is overwritten too instead of
// bringing the old values back at the next open. Progress, bookmarks and
// downloaded data are not touched.
function resetSettings() {
  settings.theme = DEFAULTS.theme;
  settings.bg = DEFAULTS.bg;
  settings.size = DEFAULTS.size;
  settings.leading = DEFAULTS.leading;
  settings.width = DEFAULTS.width;
  for (const key of ["dogear_tts_voice", "dogear_tts_rate", "dogear_wake"]) {
    try { localStorage.removeItem(key); } catch { /* private mode */ }
  }
  reanchor();
  applyWakeLock(); // the keep-awake preference just went back to off
  $("#settingsPanel")?.remove();
  toggleSettings(); // reopen, showing the defaults
}

// ---------- contents ----------

export function toggleToc() {
  const toc = $("#toc");
  if (!toc.hidden) { toc.hidden = true; return; }
  const items = state.manifest.chapters.map((c, i) =>
    el("button", {
      class: "toc-item" + (i === state.idx ? " current" : ""),
      onclick: () => { toc.hidden = true; openChapter(i, 0).then(() => flush()); },
    }, c.title));
  const filter = el("input", {
    type: "search", class: "toc-filter", placeholder: t("toc.filter"), autocomplete: "off",
    oninput: () => {
      const q = filter.value.trim().toLowerCase();
      items.forEach((b, i) => { b.hidden = !!q && !b.textContent.toLowerCase().includes(q); });
    },
  });
  toc.replaceChildren(
    panelHead(t("ui.contents"), toggleToc),
    el("div", { class: "toc-search" }, filter),
    el("div", { class: "toc-list" }, items),
  );
  toc.hidden = false;
  toc.querySelector(".current")?.scrollIntoView({ block: "center" });
  // a phone would pop the keyboard over the list
  if (matchMedia("(pointer: fine)").matches) filter.focus();
}

// ---------- keyboard shortcuts and their help ----------

// One table drives both the key handler (input.mjs) and the help
// panel (? or the Aa panel), so what is listed is what works. `keys` are the
// names a key event resolves to (see keyName); `show` is how they are drawn.
// The keys listed here are cancelled, because the browser would otherwise act
// on them too (↓ scrolls a few lines, Space a page, with its own animation).
// Keys that are not listed — Home/End (top and bottom of the chapter),
// PageUp/PageDown, Shift+Space — keep the browser's own scrolling.
export const SHORTCUTS = [
  { keys: ["ArrowDown", "d", "."], show: ["↓", "D", "."], label: "kbd.nextPage", run: () => pageScroll(1) },
  { keys: ["ArrowUp", "u", ","], show: ["↑", "U", ","], label: "kbd.prevPage", run: () => pageScroll(-1) },
  { keys: ["Space"], show: ["Space"], label: "kbd.playPause", run: () => togglePlayPause() },
  { keys: ["ArrowRight", ">"], show: ["→", ">"], label: "kbd.nextChapter", run: () => nav(1) },
  { keys: ["ArrowLeft", "<"], show: ["←", "<"], label: "kbd.prevChapter", run: () => nav(-1) },
  { keys: ["t"], show: ["T"], label: "kbd.toc", run: () => toggleToc() },
  { keys: ["c"], show: ["C"], label: "kbd.leave", run: () => leaveReader() },
  { keys: ["b"], show: ["B"], label: "kbd.marks", run: () => toggleMarks() },
  { keys: ["s"], show: ["S"], label: "kbd.settings", run: () => toggleSettings() },
  { keys: ["l"], show: ["L"], label: "kbd.listen", run: () => toggleAudio() },
  { keys: ["f"], show: ["F"], label: "kbd.fullscreen", run: () => toggleFullscreen() },
  { keys: ["h"], show: ["H"], label: "kbd.bars", run: () => document.documentElement.toggleAttribute("data-bars") },
  { keys: ["?"], show: ["?"], label: "kbd.help", run: () => toggleHelp() },
  { keys: ["Escape"], show: ["Esc"], label: "kbd.close", run: () => closePanels() },
];

function toggleHelp() {
  if ($("#kbdHelp")) return void $("#kbdHelp").remove();
  closePanels();
  document.body.append(el("div", { id: "kbdHelp", role: "dialog" },
    panelHead(t("kbd.title"), toggleHelp),
    ...SHORTCUTS.map((s) => el("div", { class: "kbd-row" },
      el("span", {}, t(s.label)),
      el("span", {}, ...s.show.map((k) => el("kbd", {}, k)))))));
}
