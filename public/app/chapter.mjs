// The chapter on screen: loading and rendering it, tracking the position as it
// scrolls, and turning pages and chapters.

import { t } from "/i18n.js";
import { NOTE_MARK } from "/tts-core.mjs";
import { bookUrl, state } from "./book.mjs";
import { noteUserScroll, playerMod } from "./narration.mjs";
import { updateOfflineWindow } from "./offline.mjs";
import { flush, savePos, syncState } from "./position.mjs";
import { applyGrid, GRID } from "./settings.mjs";
import { overlayInsets, restoreScroll, scrollEnd } from "./text.mjs";
import { $, el, setLoading, showNote } from "./ui.mjs";

export async function fetchChapter(i) {
  const file = state.manifest.chapters[i].file;
  if (state.cache.has(file)) return state.cache.get(file);
  let text;
  try {
    const res = await fetch(bookUrl(file));
    // the worker says why in the body: worth showing over a bare status
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
    text = await res.text();
  } catch (err) {
    // offline before the service worker took over — try the offline cache
    const hit = "caches" in window ? await caches.match(bookUrl(file)) : null;
    if (!hit) throw err;
    text = await hit.text();
  }
  state.cache.set(file, text);
  while (state.cache.size > 8) state.cache.delete(state.cache.keys().next().value);
  return text;
}

// The nodes of one line: its bold runs, and each note marker as a button when a
// line further down starts with the same marker. Together they hold exactly the
// line's text, which is what char offsets count on. `at` is the line's own offset.
function lineNodes(line, at, bold, notes) {
  const nodes = [];
  const start = at;
  for (const part of line.split(NOTE_SPLIT)) {
    const end = at + part.length;
    const note = at > start && notes.find((n) => n.mark === part && n.at > start);
    if (note) nodes.push(el("button", { class: "noteref", onclick: () => showFootnote(note.text) }, part));
    else {
      for (const [a, b] of bold) {
        const from = Math.max(at, a), to = Math.min(end, b);
        if (from >= to) continue;
        nodes.push(line.slice(at - start, from - start), el("b", {}, line.slice(from - start, to - start)));
        at = to;
      }
      nodes.push(line.slice(at - start, end - start));
    }
    at = end;
  }
  return nodes.filter((n) => n !== "");
}

const NOTE_SPLIT = new RegExp(`(${NOTE_MARK})`);
const NOTE_LINE = new RegExp(`^[^\\S\\n]*(${NOTE_MARK})(.+)$`, "gm");

// A note at the bottom of the window until the next press or key elsewhere
function showFootnote(text) {
  const note = showNote(text.trim());
  const close = (e) => {
    if (note.contains(e.target) && note.isConnected) return;
    note.remove();
    removeEventListener("pointerdown", close, true);
    removeEventListener("keydown", close, true);
  };
  addEventListener("pointerdown", close, true);
  addEventListener("keydown", close, true);
}

// A picture between two paragraphs. applyGrid gives it its height from the size
// stored with the book, so the text below does not move when the file arrives.
function figure([, file, width, height]) {
  const img = el("img", { src: bookUrl(file), alt: "" });
  return el("figure", { "data-width": width, "data-height": height }, img);
}

export async function openChapter(i, offset = 0) {
  const ch = state.manifest.chapters[i];
  if (!ch) return;
  state.idx = i;
  state.loading = true;
  const content = $("#content");
  content.replaceChildren();
  setLoading(true);
  let text;
  try {
    text = await fetchChapter(i);
  } catch (err) {
    // loading stays true: the error screen has no chapter edges, so a tap
    // must not chain into nav — 重試 / the bars are the way out
    content.replaceChildren(
      el("p", {}, t("err.chapterFail", err.message),
        el("button", { class: "linklike", onclick: () => openChapter(i, offset) }, t("lib.retry"))),
    );
    return;
  } finally {
    setLoading(false);
  }

  $("#ctitle").textContent = ch.title;
  const frag = document.createDocumentFragment();
  frag.append(el("h2", { class: "chapter-head" }, ch.title));
  const notes = [...text.matchAll(NOTE_LINE)].map((m) => ({ mark: m[1], text: m[2], at: m.index }));
  const { bold = [], align = [], gaps = [], images = [] } = ch; // see takeFormat in split-core.mjs
  let off = 0;
  let headingSkipped = false;
  for (const line of text.split("\n")) {
    frag.append(...images.filter(([at]) => at === off).map(figure));
    const s = line.trim(); // not `t` — that name is the translator now
    // the heading line itself is rendered as the <h2>, skip its paragraph
    if (s && !(s === ch.title.trim() && !headingSkipped && (headingSkipped = true))) {
      // data-off names the trimmed line's FIRST char in raw-text coords, not
      // the raw line start: the <p> holds the trimmed line, so offset maths
      // over it (the sentence wash, per-char rects) only lines up when the
      // 段首 indent the trim removed is skipped here too.
      const at = off + (line.length - line.trimStart().length);
      const p = el("p", { "data-off": at }, lineNodes(s, at, bold, notes));
      p.style.textAlign = align.find(([start]) => start === off)?.[1] ?? "";
      p.classList.toggle("gap", gaps.includes(off));
      frag.append(p);
    }
    off += line.length + 1;
  }
  content.replaceChildren(frag);
  applyGrid();
  state.loading = false;

  $("#prevBtn").disabled = i === 0;
  $("#nextBtn").disabled = i === state.manifest.chapters.length - 1;

  // offset "end" = land on the chapter's last screen (paging backward);
  // the tracked offset becomes the last paragraph's, refined by trackScroll
  const atEnd = offset === "end";
  if (atEnd) {
    const ps = content.querySelectorAll("p[data-off]");
    offset = ps.length ? Number(ps[ps.length - 1].dataset.off) : 0;
  }
  state.off = offset;
  restoreScroll(atEnd ? "end" : offset);
  updateProgress();
  savePos();

  if (i + 1 < state.manifest.chapters.length) fetchChapter(i + 1).catch(() => {});
  updateOfflineWindow();

  // navigating while listening moves the narration too (the player ignores
  // chapter opens it initiated itself)
  playerMod?.chapterOpened(i, offset);
}

// ---------- position tracking ----------

let scrollTick = 0;
export let lastScrollEvent = 0;
export function onScroll() {
  lastScrollEvent = Date.now();
  if (scrollTick) return;
  scrollTick = setTimeout(() => { scrollTick = 0; updateChapterPct(); trackScroll(); }, 400);
}

export function trackScroll() {
  if (playerMod?.player.playing) return; // audio owns the position while narrating
  const c = $("#content");
  const ps = c?.querySelectorAll("p[data-off]");
  if (!ps || !ps.length) return;
  // binary search: the first paragraph not yet scrolled past the reading edge,
  // the top of the reading band
  const edge = GRID.band + 4;
  let lo = 0, hi = ps.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ps[mid].getBoundingClientRect().bottom >= edge) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  // the first paragraph counts as the chapter's start: its own offset is past
  // the heading, so a book merely opened would be saved as begun
  const cur = ans ? Number(ps[ans].dataset.off) : 0;
  // still the same top paragraph: not a move — keeps the finer resumed/spoken
  // offset, and the settling scroll after a restore never re-syncs (位置變動
  // 才觸發同步)
  const next = ans + 1 < ps.length ? Number(ps[ans + 1].dataset.off) : Infinity;
  if (cur <= state.off && state.off < next) return;
  if (cur !== state.off) {
    state.off = cur;
    updateProgress();
    savePos();
  }
}

export function updateProgress() {
  const before = state.idx > 0 ? state.cum[state.idx - 1] : 0;
  const total = state.manifest.totalChars || 1;
  const pct = Math.min(100, ((before + state.off) / total) * 100);
  // the shelf reads this back, so it shows where you stopped without waiting
  // for the server copy (see overlayLocalProgress). At the very start there is
  // nothing to say, and the server may know better: a book also opens there
  // when its position did not arrive in time
  try {
    if (pct > 0) {
      const { title } = state.manifest.chapters[state.idx];
      localStorage.setItem(`dogear_prog_${state.id}`, JSON.stringify({ chapter: state.idx, title, pct, at: Date.now() }));
      localStorage.setItem("dogear_last_book", state.slug);
    } else localStorage.removeItem(`dogear_prog_${state.id}`);
  } catch { /* full or private mode */ }
  // two lines, so both percentages fit between the chapter buttons on a phone
  $("#progress")?.replaceChildren(
    el("span", { class: "progress-line" },
      el("span", { id: "syncdot", class: "syncdot " + syncState, title: t("sync." + syncState) }),
      ` ${state.idx + 1}/${state.manifest.chapters.length} · ${t("ui.bookPct", pct.toFixed(1))}`),
    el("span", { id: "chpct" }),
  );
  updateChapterPct();
}

// How far down this chapter the window is. The scroll position itself, not the
// paragraph the tracker has settled on, so it moves with every scroll tick and
// reads exactly 100% at the bottom (a chapter that fits on one screen is 100%).
function updateChapterPct() {
  const span = $("#chpct");
  if (!span) return;
  const end = scrollEnd();
  const pct = end <= 1 ? 100 : Math.min(100, Math.max(0, Math.round((scrollY / end) * 100)));
  span.textContent = t("ui.chapterPct", pct);
}

// ---------- turning chapters and pages ----------

export function nav(d, to = 0) {
  const i = state.idx + d;
  if (i < 0 || i >= state.manifest.chapters.length) return;
  openChapter(i, to).then(() => flush());
}

// One-screen page turn; at the chapter's edge it crosses into the adjacent
// chapter — forward to the next one's beginning, backward to the previous
// one's END (so paging back reads naturally across the boundary).
let lastPageTurn = 0;
export function pageScroll(d) {
  // mid-open the empty page has no size, which reads as "at the chapter
  // edge" — without this, every tap during a slow load chained another nav
  if (state.loading) return;
  // de-bounce: at most one turn per 150 ms — a second delivery of the same
  // gesture (a re-fired tap, a synthesized click that slipped a guard) is
  // absorbed instead of turning twice.
  const now = Date.now();
  if (now - lastPageTurn < 150) return;
  lastPageTurn = now;
  noteUserScroll(); // pause the player's auto-follow, like a swipe
  if (d > 0 && chapterEndVisible()) return nav(1);
  if (d < 0 && chapterStartVisible()) return nav(-1, "end");
  // Jumped to with no animation, so nothing glides to collide with the next input.
  scrollTo(0, Math.min(scrollEnd(), Math.max(0, pageTarget(d))));
}

// Where a page turn lands. The text sits on a line grid (every line is GRID.pitch
// tall, from GRID.band down), and the bars and the player pill are overlays that
// cover text while they show, so the window that counts is the CLEAR part
// between them. Going forward, the new page starts on the last
// PAGE_OVERLAP_LINES lines that were fully visible, with the first of them at
// the very top of the clear part (not half under the top bar); going back, it
// ends on the first PAGE_OVERLAP_LINES lines that were fully visible. A picture
// that the window's edge cut opens the new page (or, going back, ends it), so
// it is seen whole.
const PAGE_OVERLAP_LINES = 2;
function pageTarget(d) {
  const { top, bottom } = overlayInsets();
  const p = GRID.pitch;
  const n = Math.max(1, Math.floor((innerHeight - top - bottom) / p)); // lines that fit in the clear part
  const lineAt = (y) => (y - GRID.band) / p; // fractional index of the line at document y
  const first = Math.ceil(lineAt(scrollY + top) - 1e-6); // first line fully in the clear part
  const last = Math.floor(lineAt(scrollY + innerHeight - bottom) + 1e-6) - 1; // last one
  const keep = Math.min(PAGE_OVERLAP_LINES, Math.max(0, n - 1));
  let start = d > 0
    ? Math.max(first + 1, last - keep + 1) // always at least one line further
    : Math.min(first - 1, first + keep - n);
  for (const f of $("#content").querySelectorAll("figure")) {
    const r = f.getBoundingClientRect();
    const a = Math.round(lineAt(r.top + scrollY)); // its first line, and the one after its last
    const b = Math.round(lineAt(r.bottom + scrollY));
    if (d > 0 && a > first && a < start && b > last + 1) start = a;
    if (d < 0 && a < first && b > first + keep && b - n < first) start = b - n;
  }
  return GRID.band + start * p - top;
}

// Is the start of the chapter in the clear part of the window? Not just scroll 0:
// paging back lands on the line grid, which can stop short of it. At scroll 0
// the top bar may cover the heading, and there is nothing further up.
function chapterStartVisible() {
  return scrollY <= Math.max(0, GRID.band - overlayInsets().top) + 2;
}

// Is the end of the chapter in the clear part of the window?
function chapterEndVisible() {
  const last = [...$("#content")?.querySelectorAll("p[data-off], figure") ?? []].at(-1);
  return !last || last.getBoundingClientRect().bottom <= innerHeight - overlayInsets().bottom + 2;
}
