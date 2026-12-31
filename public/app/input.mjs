// Keyboard, touch and mouse input on the reading surface.

import { t } from "/i18n.js";
import { lastScrollEvent, pageScroll } from "./chapter.mjs";
import { SHORTCUTS } from "./panels.mjs";
import { $, el } from "./ui.mjs";

// ---------- keyboard ----------

// "d" for d and D, "Shift+Space" for shift and space, otherwise the key's own name
const keyName = (e) =>
  e.key === " " ? (e.shiftKey ? "Shift+Space" : "Space")
  : e.key.length === 1 ? e.key.toLowerCase() : e.key;

export function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return; // leave browser shortcuts alone
  if ($("dialog[open]")) return; // a form dialog closes itself on Escape
  if (e.target instanceof Element) {
    // typing owns the keys; a focused button or link keeps Space and Enter to
    // press itself, but the page keys still work after a click on a toolbar button
    if (e.target.closest("input:not([type=file]), textarea, select")) return;
    if (e.target.closest("button, a, input") && (e.key === " " || e.key === "Enter")) return;
  }
  const name = keyName(e);
  // outside an open book: the help, and the way back to the shelf
  if (!$("#content") && !["?", "Escape", "c"].includes(name)) return;
  const shortcut = SHORTCUTS.find((s) => s.keys.includes(name));
  if (!shortcut) return;
  e.preventDefault();
  shortcut.run();
}

// ---------- taps ----------
//
// Tap zones over the text — see tapZone. The bars start hidden (nothing sets
// data-bars on load) so the whole screen is reading area.
//
// Taps are detected from touch events, not click: iOS Safari only
// synthesizes click for taps on "clickable" elements, so a click listener
// never hears taps on plain text. click stays as the mouse path.

let touchStart = null;
let lastTouchTap = 0;

// 邊緣不感應 (owner, 2026-09-17): a touch that STARTS within ~5 mm of a
// screen edge is not input on the reading surface — no page turn, no pan.
// A position log caught the page dragged in the last seconds before a
// lock, three times in one morning — positions between grid points every
// 400 ms, a hand on the glass while the other one pressed the side button
// — and twice the snap rounded the drag up to two and three whole pages. Nothing on the reading surface needs its edges. The bars
// and every control keep theirs (owner: 工具列不修改), and outside the
// reader nothing changes. CSS px are not physical: 30 px is 5 mm on the
// owner's 402×874 @3x phone (460 ppi ÷ 3 ≈ 153 px per inch), and iPhones
// span 153–163 px per inch, so the band is 5.0–5.3 mm on any of them.
const EDGE_BAND_PX = 30;
const TOUCH_CONTROLS = "a, button, input, select, textarea, label, .topbar, .botnav, .playerbar, .toc, .jumpnote, #settingsPanel, #kbdHelp";
function inEdgeBand(e) {
  const p = e.changedTouches[0];
  if (!p || !$("#content") || document.querySelector("#app > section:not([hidden])")) return false;
  if (e.target instanceof Element && e.target.closest(TOUCH_CONTROLS)) return false;
  return p.clientX < EDGE_BAND_PX || p.clientY < EDGE_BAND_PX
    || p.clientX > innerWidth - EDGE_BAND_PX || p.clientY > innerHeight - EDGE_BAND_PX;
}

export function onTouchStart(e) {
  if (inEdgeBand(e)) {
    // cancelling touchstart stops the pan and the synthesized click
    // together; the tap path in onTouchEnd never arms
    e.preventDefault();
    touchStart = null;
    return;
  }
  touchStart = e.touches.length === 1
    ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(),
        // a tap that stops momentum scrolling is a brake, not a page turn
        still: Date.now() - lastScrollEvent > 100 }
    : null;
}

export function onTouchEnd(e) {
  const s = touchStart;
  touchStart = null;
  if (!s || !s.still) return;
  const end = e.changedTouches[0];
  if (Math.hypot(end.clientX - s.x, end.clientY - s.y) > 12 || Date.now() - s.t > 350) return;
  lastTouchTap = Date.now();
  // A quick tap on the text is ours alone. Cancelling its touchend stops the
  // browser from also treating it as a tap on a word, which on Android Chrome
  // pops up "Touch to search" for the word under the finger (and on some
  // browsers selects it). A long press is not a tap (it is over 350 ms), so
  // selecting text still works; taps on controls keep their click.
  if (e.cancelable && e.target instanceof Element && !e.target.closest(TOUCH_CONTROLS)) e.preventDefault();
  handleTap(end.clientX, end.clientY, e.target, true);
}

export function onTap(e) {
  // from the event's path: a press may have replaced the icon it landed on
  const control = e.composedPath().find((n) => n instanceof Element && n.matches("button, a"));
  // a button pressed with the pointer would keep the focus, and Space would
  // press it again instead of pausing (detail is 0 for a press from the keyboard)
  if (e.detail) control?.blur();
  if (Date.now() - lastTouchTap < 500) return; // synthesized after a touch tap
  handleTap(e.clientX, e.clientY, control ?? e.target);
}

// The screen is a 3×3 grid. The centre cell shows/hides the bars, the cell
// under it goes back a page, and every other cell goes forward.
function tapZone(col, row) {
  if (col === 1 && row === 1) return "menu";
  if (col === 1 && row === 2) return "prev";
  return "next";
}

// A tap must never leave text selected. Two defences, for what a phone browser
// does with a quick tap (a double tap selects a word on some of them): a tap that
// finds a selection only clears it — like tapping away from a selection anywhere
// else — and a selection that appears right after a tap is cleared too. A
// deliberate selection (long-press) is not a tap, so neither rule touches it.
let lastTapAt = 0;
document.addEventListener("selectionchange", () => {
  if (Date.now() - lastTapAt < 700 && getSelection()?.toString()) getSelection().removeAllRanges();
});

function handleTap(cx, cy, target, touch = false) {
  if (!(target instanceof Element) || target.closest(TOUCH_CONTROLS)) return;
  if (touch) lastTapAt = Date.now();
  if (getSelection()?.toString()) {
    // mouse: the click that ends a drag-selection; touch: a tap away from one
    if (touch) getSelection().removeAllRanges();
    return;
  }
  const { clientWidth, clientHeight } = document.documentElement;
  const zone = tapZone(Math.min(2, Math.floor(cx / clientWidth * 3)),
    Math.min(2, Math.floor(cy / clientHeight * 3)));
  if (zone === "menu") document.documentElement.toggleAttribute("data-bars");
  else pageScroll(zone === "next" ? 1 : -1);
}

// The same zones handle touch and mouse input, so both get the hint on open.
export function showTapZones() {
  $("#tapzones")?.remove();
  const box = el("div", { id: "tapzones", "aria-hidden": "true" });
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const zone = tapZone(col, row);
      box.append(el("div", { class: `tz tz-${zone}` },
        row === 1 || col === 1 ? el("span", {}, t(`zones.${zone}`)) : null));
    }
  }
  document.body.append(box);
  const timer = setTimeout(hide, 2500);
  addEventListener("pointerdown", hide, { capture: true, passive: true });
  function hide() {
    clearTimeout(timer);
    removeEventListener("pointerdown", hide, true);
    box.classList.add("off");
    setTimeout(() => box.remove(), 400);
  }
}
