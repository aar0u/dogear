// Geometry of the chapter text on screen: where a char offset is, which offset
// the page starts on, and scrolling to or painting over it.

import { state } from "./book.mjs";
import { GRID } from "./settings.mjs";
import { $, el } from "./ui.mjs";

export const scrollEnd = () => Math.max(0, document.documentElement.scrollHeight - innerHeight);

// How much of the viewport the overlays cover right now: the top bar from
// above, the bottom bar and the player pill from below. Measured by position,
// not height, so the pill's margin from the edge counts.
export function overlayInsets() {
  const shown = (sel) => {
    const e = $(sel);
    return e && getComputedStyle(e).display !== "none" ? e.getBoundingClientRect() : null;
  };
  const top = shown(".topbar");
  const bottoms = [shown(".botnav"), shown(".playerbar")].filter(Boolean);
  return {
    top: top ? top.bottom : 0,
    bottom: bottoms.length ? Math.max(...bottoms.map((r) => innerHeight - r.top)) : 0,
  };
}

// Reading distance of an on-screen rect's top edge: its document y, measured
// from the first line's position at scroll 0.
const rectDist = (r) => r.top + scrollY - GRID.band;

// Chars [a, b) of a paragraph as one Range per text node: bold runs and note
// markers split a paragraph into several nodes, whose text in order is the line.
function textRanges(p, a, b) {
  const out = [];
  const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  for (let at = 0, node; (node = walk.nextNode()); at += node.length) {
    const from = Math.max(a - at, 0);
    const to = Math.min(b - at, node.length);
    if (from >= to) continue;
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    out.push(range);
  }
  return out;
}

const charRect = (p, i) => textRanges(p, i, i + 1)[0].getBoundingClientRect();

// The on-screen rect of the CHARACTER at char offset `offset` — page maths
// must work on the character, not the paragraph: a novel paragraph spans
// pages, and the paragraph's start edge would pin every offset inside it to
// the paragraph's first page. At the paragraph's start (or when the Range
// yields nothing) it is the paragraph's first line, and before the first
// paragraph it is the heading. data-off counts from the trimmed
// line's first char, so in-paragraph offsets map onto its text exactly; an
// offset inside a 段首 indent lands on the previous paragraph's tail rect,
// adjacent at page granularity.
function offsetRect(offset) {
  const ps = $("#content")?.querySelectorAll("p[data-off]");
  if (!ps?.length) return null;
  let target = null;
  for (const p of ps) {
    if (Number(p.dataset.off) <= offset) target = p;
    else break;
  }
  if (!target) return $("#content .chapter-head").getBoundingClientRect();
  const i = offset - Number(target.dataset.off);
  if (i > 0) {
    const r = charRect(target, Math.min(i, target.textContent.length - 1));
    if (r.width || r.height) return r;
  }
  const { left, top, width } = target.getBoundingClientRect();
  return new DOMRect(left, top, width, GRID.pitch);
}

// Is the character at `offset` scrolled out of the window?
export function isOffScreen(offset) {
  const r = offsetRect(offset);
  return !!r && (r.bottom <= 0 || r.top >= innerHeight);
}

// Bring the character at `offset` into the part of the window the overlays
// leave clear, one line below its top, no animation. Absolute target, never
// scrollBy: on-device tests showed iOS applies relative scrolls twice.
export function showOffset(offset) {
  const r = offsetRect(offset);
  if (!r) return;
  const { top, bottom } = overlayInsets();
  if (r.top >= top && r.bottom <= innerHeight - bottom) return;
  scrollTo(0, Math.min(scrollEnd(), Math.max(0, scrollY + r.top - top - GRID.pitch)));
}

// The voice moved from `from` (null: it just started in this chapter) to `to`.
// The page turns only when the voice itself crosses to a line past the clear
// part. A line the reader scrolled away was not crossed by the voice, so the
// page stays where the reader put it until the voice is in the window again.
export function followVoice(from, to) {
  const r = offsetRect(to);
  if (!r || r.bottom <= innerHeight - overlayInsets().bottom) return;
  if (from !== null) {
    const sameLine = r.top - offsetRect(from).top < GRID.pitch / 2;
    if (sameLine || isOffScreen(from)) return;
  }
  showOffset(to);
}

// Paint the sentence the voice is on. NOT the CSS Custom Highlight API: on
// the phone its paint never invalidates — replaced and deleted highlights
// stay washed until something else repaints (WebKit bugs 266250, 259897;
// on-device screenshot 2026-08-08 showed a whole page of stale washes). So
// the wash is self-painted: one absolutely-positioned rect per line
// fragment of the sentence's Range, inside #content so the rects ride page
// glides natively, replaced wholesale each call — ordinary DOM painting,
// which WebKit always invalidates. A sentence never crosses a paragraph
// (\n is an ender), so the span is clamped to the trimmed line one <p>
// holds — the caller hands in a span that starts on ink
// (markSpoken skips the 段首 indent), so the raw→text mapping is exact.
// null removes the wash. The heading renders as <h2>, not p[data-off], so
// the title announcement has nothing to paint.
export function highlightSentence(start, end) {
  if (start == null) return void $("#ttsHl")?.remove();
  const c = $("#content");
  const ps = c?.querySelectorAll("p[data-off]");
  if (!ps?.length) return;
  let p = null;
  for (const q of ps) {
    if (Number(q.dataset.off) <= start) p = q;
    else break;
  }
  if (!p) return;
  const off = Number(p.dataset.off);
  const a = Math.max(0, Math.min(start - off, p.textContent.length - 1));
  const b = Math.max(a + 1, end - off);
  const w = $("#ttsHl") ?? c.appendChild(el("div", { id: "ttsHl", "aria-hidden": "true" }));
  w.dataset.start = start;
  w.dataset.end = end;
  const cr = c.getBoundingClientRect();
  w.replaceChildren(...textRanges(p, a, b).flatMap((range) => [...range.getClientRects()]).map((r) => {
    const d = el("div");
    d.style.cssText = `left:${r.left - cr.left - c.clientLeft + c.scrollLeft}px;` +
      `top:${r.top - cr.top - c.clientTop + c.scrollTop}px;` +
      `width:${r.width}px;height:${r.height}px`;
    return d;
  }));
}

// Char offset of the first character on the page now on screen — where a
// NEW listening session starts. The tracked state.off is deliberately
// paragraph-grained and sticky (see trackScroll), so after paging it
// routinely points a page or more behind what the eye is on; the reading
// must open with the visible page instead. Page 0 answers 0 so the heading
// chunk still announces the chapter. Binary search inside the straddling
// paragraph: reading order is monotone in rect distance.
export function pageStartOffset() {
  const c = $("#content");
  const ps = c?.querySelectorAll("p[data-off]");
  if (!c || !ps?.length || !GRID.pitch) return null;
  if (scrollY <= 1) return 0; // the top of the chapter: start with its heading
  // the visible window's top edge, minus 1 px of rounding grace; lines under
  // the top bar are not on screen, so start below it
  const lead = scrollY - 1 + overlayInsets().top - GRID.band; // rectDist's coordinates
  let prev = null, next = null;
  for (const p of ps) {
    if (rectDist(p.getBoundingClientRect()) <= lead) prev = p;
    else { next = p; break; }
  }
  const nextOff = () => (next ? Number(next.dataset.off) : null);
  if (!prev) return nextOff();
  // first char of `prev` sitting past the window's start edge, if any —
  // otherwise the page opens on the next paragraph
  let lo = 0, hi = prev.textContent.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rectDist(charRect(prev, mid)) > lead) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  if (ans < 0) return nextOff();
  return Number(prev.dataset.off) + ans;
}

// Put the text at char offset `offset` (or the chapter's "end", or its top when
// there is none) back at the top of the window — after a chapter opens, and
// after a size or spacing change reflowed the text. Absolute scrollTo, never
// scrollBy: on-device tests showed iOS applies relative scrolls twice, which
// doubled every restore, and a restore that lands long is saved as the new
// position, so the bookmark walked forward on each open.
export function restoreScroll(offset) {
  // with the screen off a frame waits for the unlock, and would then undo the
  // pages the voice has turned since
  const soon = document.visibilityState === "hidden" ? (fn) => fn() : requestAnimationFrame;
  soon(() => {
    if (offset === "end") return scrollTo(0, document.documentElement.scrollHeight);
    if (!offset) return scrollTo(0, 0);
    // the character's own line goes to the top of the reading band, so
    // restore → track → save → restore is a fixed point: the tracker reads
    // the paragraph at that line back as the same offset
    const r = offsetRect(offset);
    if (r) scrollTo(0, Math.max(0, rectDist(r)));
  });
}

// A size or spacing change reflows the whole line grid, so without
// re-anchoring the same scroll position shows DIFFERENT text — the reader
// visually jumps, and the next scroll would save that drifted point as the
// bookmark. Land back on the tracked offset instead. The bookmark itself is a
// char offset — independent of size and spacing — so this only re-aims the
// view, never rewrites the record.
export function reanchor() {
  if ($("#content p[data-off]")) restoreScroll(state.off);
}
