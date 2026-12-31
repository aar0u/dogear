// The offline chapter cache (the service worker serves it; we fill it).
//
// Per book, three states in one localStorage key:
//
//   absent — the default: a small safety net. Reading a book quietly keeps
//            [idx−5, idx+5] on the device, so a tunnel or a dead spot never
//            strands the chapter someone is in the middle of — without
//            pulling a whole reading window over cellular uninvited.
//   "1"    — explicit, armed by the save button (in the reader or on the shelf):
//            the full window [idx−5, idx+50] — enough book for a flight, with
//            the recordings of a narrated book (2 to 3 MB a chapter).
//   "0"    — off: nothing cached, the book's cache deleted.
//
// A tap on an unlit button always arms, a tap on a lit one always turns off — the
// safety net is only ever the pristine state, never returned to. "Off" is a
// stored value rather than a removed key so a device that deliberately turned
// the cache off stays off.

import { t } from "/i18n.js";
import { assetUrl, state } from "./book.mjs";
import { $ } from "./ui.mjs";

const OFFLINE_BEHIND = 5;
const OFFLINE_AHEAD = 50;
const OFFLINE_AHEAD_IMPLICIT = 5;

const offlineKey = (id) => `dogear_offline_${id}`;
export const offlineEnabled = (id = state.id) => localStorage.getItem(offlineKey(id)) !== "0";
export const offlineExplicit = (id = state.id) => localStorage.getItem(offlineKey(id)) === "1";
export const bookCacheName = (id = state.id) => `dogear-book-${id}`;

export function setOffline(id, on) {
  try { localStorage.setItem(offlineKey(id), on ? "1" : "0"); } catch { /* private mode */ }
}

export async function toggleOffline() {
  if (!("caches" in window)) return;
  if (offlineExplicit()) {
    setOffline(state.id, false);
    await caches.delete(bookCacheName());
    updateOfflineBtn();
  } else {
    setOffline(state.id, true);
    persistStorage();
    updateOfflineBtn();
    updateOfflineWindow();
  }
}

// Ask the browser not to evict our storage: without this, iOS Safari drops
// the Cache API contents AND the service worker registration after ~7 days
// of not visiting the site — which presents as "offline stopped working".
export function persistStorage() {
  navigator.storage?.persist?.().catch(() => {});
}

// Runs after every chapter open; a newer run cancels the fetch loop of an
// older one.
let offlineRun = 0;
export async function updateOfflineWindow() {
  if (!offlineEnabled() || !("caches" in window)) return;
  // offline: can't refill, so don't evict either — keep what we have
  if (navigator.onLine === false) return;
  const run = ++offlineRun;
  await fillOfflineWindow(state.id, state.manifest, state.idx, () => run === offlineRun);
  updateOfflineBtn();
}

// Keep chapters [idx-5, idx+50] of one book cached, evict the rest. Takes the
// book explicitly instead of reading `state`, because the shelf fills books
// that are not open — `alive` is how the reader cancels a superseded run.
export async function fillOfflineWindow(id, manifest, idx, alive = () => true) {
  const chs = manifest.chapters;
  const lo = Math.max(0, idx - OFFLINE_BEHIND);
  const ahead = offlineExplicit(id) ? OFFLINE_AHEAD : OFFLINE_AHEAD_IMPLICIT;
  const hi = Math.min(chs.length - 1, idx + ahead);
  const want = new Set();
  for (const { file, images = [], audio } of chs.slice(lo, hi + 1)) {
    const sound = audio && offlineExplicit(id) ? [`${audio}.json`, `${audio}.opus`] : [];
    for (const f of [file, ...images.map(([, image]) => image), ...sound]) want.add(assetUrl(id, f, manifest.generatedAt));
  }

  const cache = await caches.open(bookCacheName(id));
  await cache.put(
    assetUrl(id, "manifest.json"),
    new Response(JSON.stringify(manifest), { headers: { "content-type": "application/json" } }),
  );
  for (const req of await cache.keys()) {
    const u = new URL(req.url);
    // compare path+query: a republished book's old ?v= entries evict too
    if (!u.pathname.endsWith("/manifest.json") && !want.has(u.pathname + u.search))
      await cache.delete(req);
  }
  const missing = [];
  for (const p of want) if (!(await cache.match(p))) missing.push(p);
  for (let i = 0; i < missing.length && alive(); i += 3) {
    await Promise.all(missing.slice(i, i + 3).map((p) => cache.add(p).catch(() => {})));
  }
}

// How many chapters of a book this device actually holds. caches.open() would
// CREATE the cache, and an empty dogear-book-<id> is not harmless: the service
// worker takes its existence as "this book is kept offline" and starts
// stashing manifests for it. So ask caches.has() first.
export async function cachedChapters(id) {
  if (!("caches" in window) || !(await caches.has(bookCacheName(id)))) return 0;
  const keys = await (await caches.open(bookCacheName(id))).keys();
  return keys.filter((r) => new URL(r.url).pathname.endsWith(".txt")).length;
}

// lit = explicit only: with the safety net always on, "lit because caching"
// would light for every book and mean nothing. Lit means "you asked to keep
// this book here", the same thing the shelf's button means.
async function updateOfflineBtn() {
  const btn = $("#offlineBtn");
  if (!btn) return;
  btn.classList.toggle("active", offlineExplicit());
  if (!offlineEnabled() || !("caches" in window)) {
    btn.title = t("ui.offlineOff");
    return;
  }
  const n = await cachedChapters(state.id);
  btn.title = offlineExplicit() ? t("ui.offlineOn", n) : t("ui.offlineAuto", n);
}
