// dogear service worker: offline support.
//
// - app shell (/, app.css, app.js and its modules) — network-first
//   with a short timeout, cache fallback: the page opens with no (or a
//   stalling) connection but updates normally when online
// - /books/**/*.txt and their pictures — cache-first: these files are immutable,
//   and the PAGE decides which ones are cached (the ±window in app/offline.mjs)
// - /books/**/manifest.json — network-first, cache fallback
// - /books/**/cover.jpg — the cached copy at once, refreshed behind it
// - /api/* — untouched (position sync has its own offline handling)
//
// The timeout matters on iOS: a dying cellular connection doesn't reject
// fetches, it hangs them for 60+ s — which reads as "the app doesn't work
// offline". After NET_MS we serve the cached copy; the network fetch keeps
// running (waitUntil) so the cache still gets refreshed for next time.
//
// NET_MS only ever shortcuts to something already cached (see the
// `res ?? cached ?? net` in each handler): with no cached copy the handler
// still waits the network out, because there is nothing else to serve. That
// is what makes a cap this short safe — one second of patience is the most
// a re-open can cost, and a build that lost the race arrives on the next one.

// NOTE: fonts and icons are served cache-first out of this cache and their
// URLs are unversioned — bump the shell version whenever any of them changes,
// or installed devices keep the old asset forever.
const SHELL = "dogear-shell-v87";
const COVERS = "dogear-covers"; // apart from SHELL, so a new shell version keeps them
// The offline TTS engine's big binaries live in their own dogear-wasmtts cache
// (the synth worker's), but every same-origin file the engine loads by URL
// rides the shell: the worker script itself, the scripts it importScripts
// (ort's UMD, lamejs, the engine modules), ort's loader glue, the kaldifst
// wasm, the runtime profile. Without these, the first init on a device that
// has gone offline since would fetch them from a dead network and fail into
// the online engine, holding a complete voice pack it could not use. All are
// unversioned like the fonts (the runtime scripts carry their version in the
// name, but the pin moves them all the same): bump SHELL when the wasmtts pin
// moves.
//
// This list is a hand copy of what wasm-tts.mjs and the vendored engine
// need, because a classic service worker cannot import the modules that
// know — so check it against public/vendor/wasmtts/ when the pin moves.
const SHELL_ASSETS = ["/", "/app.css", "/i18n.js", "/app.js", "/app/auth.mjs", "/app/book.mjs", "/app/chapter.mjs", "/app/cover.mjs", "/app/input.mjs", "/app/leave.mjs", "/app/marks.mjs", "/app/narration.mjs", "/app/net.mjs", "/app/offline.mjs", "/app/panels.mjs", "/app/position.mjs", "/app/reader.mjs", "/app/settings.mjs", "/app/shelf.mjs", "/app/text.mjs", "/app/ui.mjs", "/app/upload.mjs", "/player.mjs", "/tts-core.mjs", "/wasm-tts.mjs", "/vendor/wasmtts/continuous-stream-player.mjs", "/vendor/wasmtts/kaldifst-normalizer.js", "/vendor/wasmtts/lamejs-1.2.1.min.js", "/vendor/wasmtts/matcha-assets.json", "/vendor/wasmtts/matcha-engine.js", "/vendor/wasmtts/matcha-frontend.js", "/vendor/wasmtts/matcha-kaldifst-normalizer.js", "/vendor/wasmtts/matcha-kaldifst-normalizer.wasm", "/vendor/wasmtts/matcha-lexicon.meta.json", "/vendor/wasmtts/matcha-producer.mjs", "/vendor/wasmtts/matcha-profile.runtime.json", "/vendor/wasmtts/matcha-synthesis.js", "/vendor/wasmtts/matcha-taiwan-profile.js", "/vendor/wasmtts/matcha-worker.js", "/vendor/wasmtts/ort-1.27.0-wasm-simd-threaded.mjs", "/vendor/wasmtts/ort-1.27.0-wasm.min.js", "/vendor/wasmtts/pack-manifest.mjs", "/manifest.webmanifest"];
const NET_MS = 1000; // mirrors NET_MS in app/net.mjs — the same line, drawn twice

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys())
        if (k.startsWith("dogear-shell-") && k !== SHELL) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // /api/ is never served from here — /api/wasmtts/ included: the voice
  // pack, ort's wasm with it, is the synth worker's (wasmtts's
  // matcha-worker.js caches it in dogear-wasmtts and sweeps that by keep-set).
  if (url.pathname.startsWith("/api/")) return;

  if (url.pathname.startsWith("/books/")) {
    e.respondWith(
      // ?live: the page wants the server's own answer (checkBookStillThere),
      // not a cached copy and not another cache entry
      url.searchParams.has("live")
        ? fetch(e.request)
        : url.pathname.endsWith("manifest.json")
          ? manifestFetch(e)
          : url.pathname.endsWith("/cover.jpg")
            ? coverFetch(e)
            : cacheFirst(e.request),
    );
    return;
  }
  if (url.pathname.startsWith("/fonts/") || url.pathname.startsWith("/icons/")) {
    e.respondWith(assetFetch(e.request));
    return;
  }
  if (e.request.mode === "navigate") {
    e.respondWith(navFetch(e));
    return;
  }
  if (SHELL_ASSETS.includes(url.pathname)) e.respondWith(shellFetch(e));
});

// the network fetch, kept alive past an early cache response so a late
// success still lands in `save`; resolves null instead of hanging > NET_MS
function timedNetwork(e, save) {
  const net = fetch(e.request).then((res) => {
    if (res.ok && save) e.waitUntil(save(res.clone()));
    return res;
  });
  e.waitUntil(net.catch(() => {}));
  return Promise.race([
    net.catch(() => null),
    new Promise((r) => setTimeout(() => r(null), NET_MS)),
  ]).then((res) => ({ res, net }));
}

async function cacheFirst(req) {
  return (await caches.match(req)) ?? fetch(req);
}

// A cover set on this device comes with a new ?v= (uploadCover), which misses
// here and replaces the old entry; one set elsewhere shows on the next visit.
async function coverFetch(e) {
  const cache = await caches.open(COVERS);
  const net = fetch(e.request).then(async (res) => {
    if (res.ok) {
      const copy = res.clone();
      await cache.delete(e.request, { ignoreSearch: true });
      await cache.put(e.request, copy);
    }
    return res;
  });
  e.waitUntil(net.catch(() => {}));
  return (await cache.match(e.request)) ?? net;
}

// fonts and PWA icons are immutable: serve from cache, fill on first fetch
// (kept out of SHELL_ASSETS so a slow font can't fail SW install)
async function assetFetch(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) (await caches.open(SHELL)).put(req, res.clone());
  return res;
}

// reader routes are all the same SPA shell — offline, any of them serves "/",
// and "/" itself now resumes the open book, so it is the navigation an
// installed phone makes on every reopen. Each of them refreshes the cached
// copy, as shellFetch does for the scripts: the two must stay the same build.
async function navFetch(e) {
  const { res, net } = await timedNetwork(e, async (copy) => {
    if (copy.headers.get("content-type")?.startsWith("text/html"))
      await (await caches.open(SHELL)).put("/", copy);
  });
  if (res) return res;
  const hit = await caches.match("/");
  if (hit) cachedPages.add(e.resultingClientId);
  return hit ?? net;
}

// Pages that got the cached HTML. They get the cached scripts too: a new script
// on an old page looks for elements that are not there.
const cachedPages = new Set();

async function shellFetch(e) {
  const cached = cachedPages.has(e.clientId) ? await caches.match(e.request) : null;
  const network = timedNetwork(e, (copy) =>
    caches.open(SHELL).then((c) => c.put(e.request, copy)));
  if (cached) return cached;
  const { res, net } = await network;
  return res ?? (await caches.match(e.request)) ?? net;
}

// fresh manifest when online; keep the offline copy current if the book has
// an offline cache (created by the page when the toggle is on)
async function manifestFetch(e) {
  const { res, net } = await timedNetwork(e, async (copy) => {
    // /books/<book-id>/manifest.json — the id, not the slug: offline caches
    // are named after the thing that cannot be renamed out from under them
    const id = decodeURIComponent(new URL(e.request.url).pathname.split("/")[2]);
    if (await caches.has(`dogear-book-${id}`))
      await (await caches.open(`dogear-book-${id}`)).put(e.request, copy);
  });
  return res ?? (await caches.match(e.request)) ?? net;
}
