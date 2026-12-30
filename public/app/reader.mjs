// Opening a book: finding it, building the reader around it, and wiring the
// page's events to it.

import { t } from "/i18n.js";
import { getKey, reauth, renderKeyGate } from "./auth.mjs";
import { bookUrl, chapterTitle, lastBook, state } from "./book.mjs";
import { nav, onScroll, openChapter } from "./chapter.mjs";
import { onTap, onTouchEnd, onTouchStart, showTapZones } from "./input.mjs";
import { leaveToShelf } from "./leave.mjs";
import { syncMarks, toggleMarks } from "./marks.mjs";
import { loadPlayer, noteUserScroll, playerMod, toggleAudio } from "./narration.mjs";
import { capped } from "./net.mjs";
import {
  bookCacheName, offlineEnabled, offlineExplicit, persistStorage, toggleOffline, updateOfflineWindow,
} from "./offline.mjs";
import { toggleFullscreen, toggleSettings, toggleToc } from "./panels.mjs";
import { fetchRemotePosition, flush, resolvePosition, syncFlash } from "./position.mjs";
import { applyGrid, applyWakeLock, flushSettings, resolveSettings, toggleWake, wakeOn } from "./settings.mjs";
import { reanchor } from "./text.mjs";
import { $, el, icon, renderMessage, setLoading, showNote, showScreen } from "./ui.mjs";

// ---------- which book ----------

// What this device last knew this slug to mean. renderLibrary seeds it for
// every book on the shelf, so opening one costs no extra round trip.
function cachedBookId(slug) {
  try {
    return localStorage.getItem(`dogear_book_${slug}`);
  } catch {
    return null; // private mode
  }
}

// slug (from the URL) → the id the book is stored under. With no answer and
// nothing remembered, the slug stands in: no manifest loads under it, so the
// open ends on the "offline" or "not found" page.
async function resolveBookId(slug, mustAnswer) {
  try {
    // capped when the device has an answer of its own to fall back on.
    // mustAnswer: it has none, or the server has just said the remembered book
    // is gone; a cold lookup takes seconds, and giving up on it would report a
    // book that exists as not found
    const res = await fetch(`/api/books/${encodeURIComponent(slug)}`, mustAnswer ? undefined : capped());
    if (res.ok) {
      const book = (await res.json()).book;
      if (book?.id) {
        try { localStorage.setItem(`dogear_book_${slug}`, book.id); } catch { /* full */ }
        return book.id;
      }
    }
  } catch { /* offline */ }
  return cachedBookId(slug) ?? slug;
}

// Everything this device keeps for a book that no longer exists on the server.
function forgetBook(id) {
  if ("caches" in window) caches.delete(bookCacheName(id));
  try {
    localStorage.removeItem(`dogear_prog_${id}`);
    localStorage.removeItem(`dogear_cover_${id}`);
    localStorage.removeItem(`dogear_pos_${id}`);
  } catch { /* private mode */ }
}

// The book was opened from this device's copy because the server did not answer
// in time (it is slow to wake, and a copy is what makes opening instant). Ask
// again without a cap, past the service worker's own cached answer: if the
// server says the book is gone — deleted, or replaced by a new upload with the
// same address — drop what is remembered and reopen, which finds the new one.
function checkBookStillThere() {
  const id = state.id;
  fetch(`/books/${encodeURIComponent(id)}/manifest.json?live=1`)
    .then((res) => {
      if (res.status !== 404 || state.id !== id) return;
      forgetBook(id);
      try { localStorage.removeItem(`dogear_book_${state.slug}`); } catch { /* private mode */ }
      location.reload();
    })
    .catch(() => { /* offline, or unreachable: keep reading the copy */ });
}

// ---------- opening it ----------

export async function initReader(slug) {
  state.slug = slug;
  showScreen(null);
  setLoading(true);
  // 401 and "not there" must part ways: the first is a dead cookie or a
  // revoked key (the gate's business), the second a bad slug
  let denied = false;
  let gone = false; // the server said this id is not a book (deleted, or replaced)
  let fromCopy = false; // the manifest came from this device's copy, not the server
  const loadManifest = async () => {
    // what the device already holds decides how long the server gets: with a
    // copy in hand a hung connection costs a second, without one the network
    // is the only way to open this book at all and must be given its time.
    // (The service worker caps the same request when it is in charge; the
    // page's own cap is what covers a first open, before it has claimed.)
    const hit = "caches" in window
      ? await caches.match(bookUrl("manifest.json"))
      : null;
    let m = null;
    try {
      const res = await fetch(bookUrl("manifest.json"), hit ? capped() : undefined);
      if (res.status === 401) denied = true;
      else if (res.status === 404) gone = true;
      else if (res.ok) m = await res.json();
    } catch { /* offline, or capped — the cached copy below */ }
    // the offline copy also serves a revoked device that still holds the
    // book: revocation fences the server, not what a phone already has. A 404 is
    // different — the book was deleted or replaced, and its copy must not bring
    // it back (its audio and every later request would 404 too)
    fromCopy = false;
    if (!m && hit && !gone) { m = await hit.json(); fromCopy = true; }
    return m;
  };
  // A remembered mapping is taken as-is: ids never change, so this saves a
  // round trip on every open and works with no network at all. Only when the
  // book turns out not to be there do we ask the server again — that is a
  // slug re-used by a different book, or a device back after a long absence.
  const remembered = cachedBookId(slug);
  state.id = remembered ?? await resolveBookId(slug, true);
  let manifest = await loadManifest();
  if (!manifest && remembered) {
    const old = state.id;
    const fresh = await resolveBookId(slug, gone);
    if (fresh && fresh !== old) {
      state.id = fresh;
      if (gone) forgetBook(old);
      gone = false;
      manifest = await loadManifest();
    }
  }
  if (!manifest) {
    if (denied) {
      if (await reauth()) return initReader(slug);
      return renderKeyGate(() => initReader(slug), !!getKey());
    }
    // distinguish "no such book" from "offline and never cached" — the
    // latter needs the offline toggle enabled while online, not a different URL
    if (navigator.onLine === false)
      return renderMessage(t("err.offlineTitle"), [
        t("err.offlineBody", slug),
        icon("download"), t("err.offlineBodyTail"),
        el("button", { class: "linklike", onclick: () => location.reload() }, t("lib.retry")),
      ]);
    // a resumed slug the server disowns (deleted, renamed away) must not
    // wedge every "/" open into this page — forget it and offer the shelf
    try {
      if (lastBook() === slug) localStorage.removeItem("dogear_last_book");
    } catch { /* private mode */ }
    return renderMessage(t("err.notFoundTitle"), [
      t("err.notFoundBody", slug),
      el("a", { class: "linklike", href: "/?shelf" }, t("err.backToLibrary")),
    ]);
  }
  state.manifest = manifest;
  if (fromCopy && navigator.onLine !== false) checkBookStillThere();
  state.cum = manifest.chapters.reduce((acc, c) => {
    acc.push((acc[acc.length - 1] ?? 0) + c.chars);
    return acc;
  }, []);
  document.title = `${manifest.title} · dogear`;

  if (offlineEnabled()) persistStorage();
  // settings reconcile rides along with the position fetch — both must land
  // before the shell builds, so the server-synced paper colour and spacing apply pre-paint
  const [pos] = await Promise.all([resolvePosition(), resolveSettings()]);
  buildReaderShell();
  syncMarks(); // background; the panel renders from the local copy either way
  await openChapter(pos.chapter, pos.offset);
  if (pos.pulled) syncFlash();
  if (pos.back) showJumpNotice(pos.back);
  if (state.dirty) flush(); // local progress the server hasn't seen — push it now

  wireReaderEvents();
  applyWakeLock(); // the reader is where 恆亮 applies
  showTapZones();
}

function buildReaderShell() {
  const m = state.manifest;
  showScreen(null); // the reader lowers every screen and owns #readerRoot
  $("#readerRoot").replaceChildren(
    el("header", { class: "topbar" },
      el("a", { class: "iconbtn brand", href: "/?shelf", "aria-label": "dogear", onclick: leaveToShelf }),
      el("div", { class: "titles" },
        el("div", { class: "btitle" }, m.title),
        el("div", { class: "ctitle", id: "ctitle" }, "")),
      el("button", { id: "audioBtn", class: "iconbtn", title: t("ui.listen"), onclick: toggleAudio }, icon("listen")),
      el("button", { id: "offlineBtn", class: "iconbtn" + (offlineExplicit() ? " active" : ""), title: t("ui.offlineCache"), onclick: toggleOffline }, icon("download")),
      "wakeLock" in navigator
        ? el("button", { id: "wakeBtn", class: "iconbtn" + (wakeOn() ? " active" : ""), title: t("ui.wake"), onclick: toggleWake }, icon("sun"))
        : null,
      el("button", { id: "settingsBtn", class: "iconbtn", title: t("ui.settings"), onclick: toggleSettings }, "Aa"),
      // the two lists of places in the book sit side by side, at the right edge,
      // and their panels open on that edge too
      el("button", { id: "tocBtn", class: "iconbtn", title: t("ui.contents"), onclick: toggleToc }, icon("list")),
      el("button", { id: "marksBtn", class: "iconbtn", title: t("ui.marks"), onclick: toggleMarks }, icon("bookmark"))),
    el("main", { id: "content" }),
    // previous on the left, next on the right, as in any left-to-right UI
    el("footer", { class: "botnav" },
      el("button", { id: "prevBtn", onclick: () => nav(-1) }, t("ui.prev")),
      el("div", { class: "progress", id: "progress", title: t("ui.fullscreen"), onclick: toggleFullscreen }),
      el("button", { id: "nextBtn", onclick: () => nav(1) }, t("ui.next"))),
    el("div", { id: "toc", class: "toc", hidden: true }),
    el("div", { id: "marks", class: "toc", hidden: true }),
  );
  applyGrid(); // #content exists now — derive the line size before any text lands
}

// Once per page load, not once per initReader. initReader RE-ENTERS today —
// a 401 that reauth repaired, the key gate's retry — and both of those turn
// back before this point, so nothing doubles as the code stands. The guard is
// what keeps that from being load-bearing: window listeners cannot be
// un-registered from here, so a re-entry that ever reached the tail would
// leave a second live copy of every one of them, doubling each flush and
// fighting itself over the re-anchor. Every handler reads module state
// (state, settings) rather than anything captured here, so one registration
// serves every later open.
let readerWired = false;
let resizeTick = 0;

function wireReaderEvents() {
  if (readerWired) return;
  readerWired = true;
  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("click", onTap);
  // not passive: onTouchStart cancels touches that start in the edge band,
  // and only a cancelled touchstart stops the engine's pan (the handler is
  // a few comparisons, so the scroll it holds up does not notice)
  addEventListener("touchstart", onTouchStart, { passive: false });
  // not passive: onTouchEnd cancels the touchend of a tap on the text
  addEventListener("touchend", onTouchEnd, { passive: false });
  // deliberate scrolling pauses the player's auto-follow for a few seconds
  addEventListener("wheel", noteUserScroll, { passive: true });
  addEventListener("touchmove", noteUserScroll, { passive: true });
  // preload the player module so the listen tap can call audio.play() inside
  // the gesture (iOS blocks playback started after an await)
  loadPlayer().catch(() => {});
  // the network coming back: push first, then ask what the row holds — the
  // answer is only another device's if our own writes are already in it
  addEventListener("online", () => {
    flushSettings();
    updateOfflineWindow();
    flush().then(checkRemotePosition);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { flushSettings(true); return flush(true); }
    // narration crossed chapters while the screen was off — show it now
    playerMod?.visibleCatchup();
    // the foreground flip is how an installed PWA "reopens": the moment to
    // find out that the phone read three chapters on while this sat idle
    checkRemotePosition();
  });
  addEventListener("pagehide", () => { flushSettings(true); flush(true); });
  // the browser's Back can restore this page as it was left, notice included
  addEventListener("pageshow", (e) => { if (e.persisted) $("#leavenote")?.remove(); });
  // rotation / window resize re-derives the grid, which MOVES every page
  // boundary — so re-anchor on the tracked offset instead of keeping a
  // scroll position that now means a different place in the text
  addEventListener("resize", () => {
    clearTimeout(resizeTick);
    resizeTick = setTimeout(() => {
      applyGrid();
      reanchor();
    }, 200);
  });
}

// ---------- jumps between devices' positions ----------

// A pill offering one jump. Arriving there IS this device moving, so it takes a
// fresh timestamp through savePos — the row keeps meaning "last place anyone read".
function showJumpPill(text, action, pos) {
  const note = showNote(text, el("button", {
    class: "linklike",
    onclick: () => { note.remove(); openChapter(pos.chapter, pos.offset).then(() => flush()); },
  }, action));
}

function showJumpNotice(back) {
  back.chapter = Math.min(Math.max(back.chapter, 0), state.manifest.chapters.length - 1);
  showJumpPill(t("jump.synced", chapterTitle(state.idx), chapterTitle(back.chapter)), t("jump.back"), back);
}

// The bookmark another device moved (background pull).
//
// resolvePosition runs once, when the book opens — and an installed PWA is
// reopened, not reloaded, so that one open can stand for days. A device that
// opened offline, or opened before the phone read on ahead, would otherwise
// hold a stale bookmark with no way to ask again that does not involve
// telling the reader to pull-to-refresh a PWA. This is the missing pull: the
// same reconcile, re-run in the background when the app comes back to the
// foreground and when the network returns.
//
// It never moves the page — a pill offers the jump, the mirror of the
// runaway-bookmark pill that offers the way back. Text must not move under
// someone who is reading it, and "the other device is ahead" is a weaker
// claim than "this reader asked to go there".
let posNoticed = 0; // the remote updated_at already offered or ruled out

async function checkRemotePosition() {
  if (!state.manifest) return;
  // local progress the server has not taken yet: whatever the row holds is
  // older than what this device is about to push, so there is nothing to
  // learn from it. The flush that clears this re-invites the check.
  if (state.dirty) return;
  // 4 s, not NET_MS: this blocks nothing, and a 1 s cap on a slow link would
  // mean the notice simply never arrives.
  const remote = await fetchRemotePosition(capped(4000));
  if (!remote) return;
  const seen = Math.max(state.lastSaved?.updatedAt ?? 0, posNoticed);
  if (remote.updatedAt <= seen) return;
  posNoticed = remote.updatedAt; // asked and answered, including a dismissal
  // Same chapter is not worth a pill: it would name the chapter the reader is
  // already in, and two devices a few paragraphs apart resolve themselves —
  // whichever one moves next wins the LWW.
  if (remote.chapter === state.idx) return;
  // one pill at a time — they are all parked on the same fixed corner
  document.querySelector(".jumpnote")?.remove();
  showJumpPill(t("jump.remote", chapterTitle(remote.chapter)), t("jump.go"), remote);
}
