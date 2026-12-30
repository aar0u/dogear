// The open book: the reader's shared state, and the URLs book files live at.

import { t } from "/i18n.js";

export const state = {
  slug: null,       // what the URL says — a label, and it can change
  id: null,         // what the book is stored and bookmarked under — it cannot
  manifest: null,
  cum: [],          // cumulative chars up to and including chapter i
  idx: 0,
  off: 0,           // char offset within the current chapter file
  loading: true,    // chapter open in flight (or failed) — parks tap paging
  cache: new Map(), // chapter file -> text
  dirty: false,
  lastSaved: null,
  syncTimer: 0,
};

export function bookUrl(file) {
  return assetUrl(state.id, file, state.manifest?.generatedAt);
}

// The same URL for a book that is NOT the one open in the reader — the shelf
// caches books it has never opened, so the id and the manifest generation
// have to be passed in rather than read off `state`.
export function assetUrl(id, file, v) {
  const url = `/books/${encodeURIComponent(id)}/${encodeURIComponent(file)}`;
  // version chapter URLs by manifest generation: chapters get a month-long
  // immutable cache-control, and this busts them when a book is republished
  return file.endsWith(".txt") && v ? `${url}?v=${encodeURIComponent(v)}` : url;
}

export const chapterTitle = (i) => state.manifest.chapters[i]?.title ?? t("lib.chapterN", i + 1);

// The slug of the book last read here — what "/" resumes. Written only once
// you are past its first paragraph (updateProgress), so neither a typo'd URL
// nor a book you only looked at becomes the one every reopen runs into. The
// slug→id map (dogear_book_<slug>) survives alongside it, which is what keeps
// the resume working offline and across a rename.
export function lastBook() {
  try { return localStorage.getItem("dogear_last_book"); } catch { return null; }
}
