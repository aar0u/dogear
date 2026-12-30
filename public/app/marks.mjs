// Bookmarks: several named places per book, and their panel.
//
// The whole list is one LWW unit (same rule as settings): kept locally as
// {marks, ts, dirty} and pushed after each edit; syncMarks() reconciles once
// when a book opens. A mark is a chapter + char offset, so it survives any
// change of text size or line spacing.

import { t } from "/i18n.js";
import { reauth } from "./auth.mjs";
import { chapterTitle, state } from "./book.mjs";
import { openChapter } from "./chapter.mjs";
import { capped } from "./net.mjs";
import { flush } from "./position.mjs";
import { $, el, icon, panelHead } from "./ui.mjs";

export const readMarks = (book) => {
  try {
    return JSON.parse(localStorage.getItem(`dogear_marks_${book}`)) ?? { marks: [], ts: 0, dirty: false };
  } catch {
    return { marks: [], ts: 0, dirty: false };
  }
};
const saveMarks = (book, rec) => {
  try { localStorage.setItem(`dogear_marks_${book}`, JSON.stringify(rec)); } catch { /* private mode */ }
};

let marksTimer = 0;

export async function pushMarks(book) {
  clearTimeout(marksTimer);
  marksTimer = 0;
  const rec = readMarks(book);
  if (!rec.dirty) return;
  try {
    const res = await fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ book, marks: rec.marks, updatedAt: rec.ts }),
    });
    if (res.status === 401) reauth();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // an edit made while the request was in flight stays dirty
    const now = readMarks(book);
    if (now.ts === rec.ts) saveMarks(book, { ...now, dirty: false });
  } catch {
    marksTimer = setTimeout(() => pushMarks(book), 15_000);
  }
}

export async function syncMarks() {
  const book = state.id;
  let remote;
  try {
    const res = await fetch(`/api/bookmarks?book=${encodeURIComponent(book)}`, capped(4000));
    if (!res.ok) return;
    remote = await res.json();
  } catch { return; } // offline: keep the local list, reconcile next open
  const local = readMarks(book);
  if (remote.updatedAt > local.ts) saveMarks(book, { marks: remote.marks, ts: remote.updatedAt, dirty: false });
  else if (local.dirty) pushMarks(book);
}

function editMarks(fn) {
  const book = state.id;
  saveMarks(book, { marks: fn(readMarks(book).marks), ts: Date.now(), dirty: true });
  clearTimeout(marksTimer);
  marksTimer = setTimeout(() => pushMarks(book), 1500);
}

function addMark() {
  const file = state.manifest.chapters[state.idx].file;
  // at the chapter's start, quote the first paragraph, not the heading again
  const from = Math.max(state.off, Number($("#content p[data-off]")?.dataset.off ?? 0));
  const label = (state.cache.get(file) ?? "").slice(from, from + 24).replace(/\s+/g, "");
  editMarks((marks) => [...marks, {
    id: crypto.randomUUID().slice(0, 8), chapter: state.idx, offset: state.off, label, createdAt: Date.now(),
  }]);
  renderMarks();
}

function renderMarks() {
  const panel = $("#marks");
  const marks = [...readMarks(state.id).marks].sort((a, b) => a.chapter - b.chapter || a.offset - b.offset);
  panel.replaceChildren(
    panelHead(t("ui.marks"), toggleMarks),
    el("div", { class: "toc-list" },
      el("button", { class: "toc-item mark-add", onclick: addMark }, t("marks.add")),
      marks.map((m) => el("div", { class: "mark-row" },
        el("button", {
          class: "toc-item",
          onclick: () => { panel.hidden = true; openChapter(m.chapter, m.offset).then(() => flush()); },
        }, `${chapterTitle(m.chapter)} · ${m.label}`),
        el("button", {
          class: "iconbtn", title: t("marks.delete"),
          onclick: () => { editMarks((all) => all.filter((x) => x.id !== m.id)); renderMarks(); },
        }, icon("close"))))));
}

export function toggleMarks() {
  const panel = $("#marks");
  if (!panel.hidden) { panel.hidden = true; return; }
  renderMarks();
  panel.hidden = false;
}
