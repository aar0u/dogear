// The bookshelf: the book list, its covers and progress, and the footer.

import { applyI18n, otherUiLang, setUiLang, t } from "/i18n.js";
import { adoptKey, extractKey, getKey, reauth, renderKeyGate } from "./auth.mjs";
import { assetUrl, lastBook } from "./book.mjs";
import { coverInto } from "./cover.mjs";
import { capped } from "./net.mjs";
import {
  bookCacheName, cachedChapters, fillOfflineWindow, offlineExplicit, persistStorage, setOffline,
} from "./offline.mjs";
import { applyWakeLock, resolveSettings } from "./settings.mjs";
import { $, el, formDialog, icon, isStandalone, renderMessage, setLoading, showNote, showScreen } from "./ui.mjs";
import { withRecentUploads } from "./upload.mjs";

export async function renderLibrary() {
  document.title = "dogear";
  resolveSettings();
  // The last shelf this device saw paints NOW — device-first, the same rule
  // positions and settings follow — and the capped fetch below can only
  // improve on it: a fresh list, or a stale mark when nothing answers.
  // With nothing local to show, the network is the only answer: uncapped,
  // behind the spinner.
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem("dogear_books")); } catch { /* ignore */ }
  const haveCached = Array.isArray(cached);
  $("#staleNote").hidden = true;
  if (haveCached) paintShelf(cached);
  else { showScreen(null); setLoading(true); }
  // The fetch below can take seconds: by then the reader may have opened the
  // upload screen, and a late repaint would hide a running upload.
  const leftShelf = () => haveCached && $("#shelfScreen").hidden;
  let books;
  try {
    // 20 s, not NET_MS: a cold shelf costs several WebDAV round trips (~6 s on Koofr), and
    // a shorter cap marked a perfectly online device 離線. The cached shelf is
    // already on screen, so waiting longer costs nothing; only a real failure
    // or a very long hang shows the stale note.
    const res = await fetch("/api/books", haveCached ? capped(20_000) : undefined);
    if (res.status === 401) {
      const ok = await reauth();
      if (leftShelf()) return;
      return ok ? renderLibrary() : renderKeyGate(renderLibrary, !!getKey());
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    books = withRecentUploads((await res.json()).books);
    try {
      localStorage.setItem("dogear_books", JSON.stringify(books));
      // seed the slug → id map from the shelf, so opening a book for the
      // first time on an underground train still knows where to look
      for (const b of books) localStorage.setItem(`dogear_book_${b.slug}`, b.id);
    } catch { /* full */ }
  } catch (err) {
    // offline, capped, or a dead API: the painted cache stands, marked
    if (!haveCached) {
      return renderMessage("", [
        t("lib.loadFail", err.message),
        el("button", { class: "linklike", onclick: renderLibrary }, t("lib.retry")),
      ]);
    }
    // Not painted again: opening a book ends up here too (it aborts the fetch),
    // and a cover requested while the page is going away is cancelled, which
    // also drops the browser's cached copy.
    $("#staleNote").hidden = false;
    return;
  }
  // painting an unchanged list again would only make the covers blink
  if (!leftShelf() && JSON.stringify(books) !== JSON.stringify(cached)) paintShelf(books);
}

// What paintShelf last drew, so the language switch can re-render the
// JS-filled strings without asking the network for the same list again.
let shelfPaint = null;

// The server's progress lags what this device just read by the sync delay (a
// 10 s timer plus a slow WebDAV write), so for each book the newer of the two
// wins. Another device's later reading still beats ours: its updatedAt is newer.
// A book still at its very start (opened, not read) has no progress to show.
function overlayLocalProgress(books) {
  return books.map((b) => {
    let { progress } = b;
    try {
      const local = JSON.parse(localStorage.getItem(`dogear_prog_${b.id}`));
      if (local?.at > (progress?.updatedAt ?? 0)) progress = { ...local, updatedAt: local.at };
    } catch { /* ignore */ }
    return { ...b, progress: progress?.pct > 0 ? progress : null };
  });
}

function paintShelf(books) {
  // last read first; unread books keep the server's order, by title
  const readAt = (b) => b.progress?.updatedAt ?? 0;
  books = overlayLocalProgress(books).sort((a, b) => readAt(b) - readAt(a));
  shelfPaint = books;
  showScreen("shelfScreen");
  $("#emptyNote").hidden = books.length > 0;
  // 續讀: the book last read here leads — the same one bare "/" resumes
  const heroBook = books.find((b) => b.progress && b.slug === lastBook()) ?? null;
  paintHero(heroBook);
  const otherBooks = books.filter((b) => b !== heroBook);
  $("#shelfCollection").hidden = Boolean(heroBook && !otherBooks.length);
  $("#bookList").replaceChildren(...otherBooks.map(shelfRow));
  $("#installBtn").hidden = isStandalone();
  applyWakeLock(); // leaving the reader releases the screen hold
}

// under a title: how long the book is, then where you are once you have started
function shelfMeta({ progress, chapters, totalChars }) {
  const lines = [t("lib.meta", chapters, totalChars)];
  if (progress) {
    const pct = progress.pct < 0.1 ? "<0.1" : Math.round(progress.pct * 10) / 10;
    // the percentage first: a long title is cut off at the end of the line
    lines.push(`${pct}% · ${progress.title ?? t("lib.chapterN", progress.chapter + 1)}`);
  }
  return lines.map((line) => el("span", { class: "book-meta" }, line));
}

function paintHero(b) {
  const row = $("#heroRow");
  row.hidden = !b;
  if (!b) return;
  $("#heroLink").href = `/${encodeURIComponent(b.slug)}`;
  coverInto($("#heroCover"), b, "eager");
  $("#heroTitle").textContent = b.title;
  $("#heroTitle").title = b.title;
  $("#heroMeta").replaceChildren(...shelfMeta(b));
  $("#heroFill").style.width = `${b.progress?.pct ?? 0}%`;
  const dl = $("#heroOffline");
  dl.hidden = !("caches" in window);
  dl.onclick = () => toggleShelfOffline(dl, b);
  paintShelfOffline(dl, b);
}

function shelfRow(b) {
  // The save button is a sibling so it does not open the book when tapped.
  return el("div", { class: "book-row" },
    el("a", { class: "book-card", href: `/${encodeURIComponent(b.slug)}` },
      coverInto(el("div"), b),
      el("span", { class: "book-title", title: b.title }, b.title),
      ...shelfMeta(b)),
    "caches" in window ? shelfOfflineBtn(b) : null);
}

// ---------- the save-offline button on a book card ----------

// It lights when the book was explicitly saved AND this device actually
// holds chapters — the flag alone would claim "saved" over an empty cache
// (say, a fill that failed offline), and held-but-implicit is just the
// reader's safety net, not something the user asked for. A tap on an unlit
// one saves the full window; on a lit one, removes the book. Same rule as
// the reader's own button.
function shelfOfflineBtn(book) {
  const btn = el("button", {
    class: "shelf-offline",
    onclick: () => toggleShelfOffline(btn, book),
  });
  paintShelfOffline(btn, book);
  return btn;
}

// Saving from the shelf fills the same ±window the reader keeps, centred on
// wherever the server says this reader is: what you want on the way into the
// tunnel is the chapters you are about to read, not chapter one.
async function toggleShelfOffline(btn, book) {
  const { id } = book;
  if (btn.classList.contains("busy")) return;
  if (offlineExplicit(id) && await cachedChapters(id) > 0) {
    setOffline(id, false);
    await caches.delete(bookCacheName(id));
    return paintShelfOffline(btn, book);
  }
  setOffline(id, true);
  persistStorage();
  btn.classList.add("busy");
  try {
    const res = await fetch(assetUrl(id, "manifest.json"));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await fillOfflineWindow(id, await res.json(), book.progress?.chapter ?? 0);
  } catch {
    // The flag stays on, so opening the book online later still fills it.
    // Said out loud rather than left in a title: this is a phone, and nothing
    // there ever hovers.
    notice(t("lib.offlineFail"));
  } finally {
    btn.classList.remove("busy");
  }
  return paintShelfOffline(btn, book);
}

async function paintShelfOffline(btn, book) {
  const { id } = book;
  btn.setAttribute("aria-label", `${t("lib.offlineSave")}: ${book.title}`);
  const n = await cachedChapters(id);
  const saved = offlineExplicit(id) && n > 0;
  btn.replaceChildren(icon(saved ? "saved" : "download"));
  btn.classList.toggle("active", saved);
  btn.setAttribute("aria-pressed", String(saved));
  btn.title = saved ? t("lib.offlineSaved", n) : t("lib.offlineSave");
}

function notice(text) {
  $(".jumpnote")?.remove(); // they all sit on the same spot
  showNote(text);
}

// ---------- the footer ----------

// Force-refresh: drop the app-shell caches and the service worker, then
// reload from the network — the iPhone-friendly hard reload. Per-book
// offline chapter caches (dogear-book-*) are deliberately kept. Refused offline:
// with the shell gone and no network, the app could not open at all.
async function forceRefresh() {
  if (navigator.onLine === false) return notice(t("lib.refreshOffline"));
  try {
    const regs = await navigator.serviceWorker?.getRegistrations() ?? [];
    await Promise.all(regs.map((r) => r.unregister()));
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith("dogear-shell-")).map((k) => caches.delete(k)));
    }
  } catch { /* reload anyway */ }
  // back to the shelf (the refresh lives there); r= busts intermediary HTML caches
  location.replace("/?shelf&r=" + Date.now());
}

$("#staleRetry").onclick = () => renderLibrary();
$("#changeKeyBtn").onclick = () => formDialog({
  title: t("lib.change"),
  hint: t("auth.changeHint"),
  fields: [{ label: t("auth.placeholder"), type: "password", required: true }],
  onsubmit: async (key) => {
    await adoptKey(extractKey(key)).catch(() => { throw new Error(t("auth.bad")); });
    renderLibrary();
  },
});
$("#refreshBtn").onclick = () => forceRefresh();
// the switch names the language you would GET, which is the one form a
// reader of either language can recognise without reading the other. A
// switch is a re-sweep plus a repaint of the JS-filled strings — never a
// refetch: the list on screen is already the list.
$("#langBtn").onclick = () => {
  setUiLang(otherUiLang());
  applyI18n();
  if (shelfPaint) paintShelf(shelfPaint);
};
