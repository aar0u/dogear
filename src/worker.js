// Reader backend: books, reading positions, settings and bookmarks live as
// files on a WebDAV server; TTS audio is synthesized on demand and not stored.
// Static assets (the reader app) are served by the assets binding; this worker
// only runs for /api/* and /books/* (see run_worker_first in wrangler.jsonc).
//
// WebDAV layout under DAV_URL/DAV_ROOT:
//   books/<id>/manifest.json, books/<id>/<NNNN_title>.txt, books/<id>/cover.jpg,
//   books/<id>/image-<NNNN>.jpg (the pictures inside its chapters),
//   books/<id>/source.epub or source.txt (the file the book was made from)
//   state/pos/<id>.json     {chapter, char_off, updated_at}
//   state/marks/<id>.json   {marks: [...], updated_at}
//   state/settings.json     {data, updated_at}

import { alignMarks, chunkChapter, ttsPrompt } from "../public/tts-core.mjs";
import { PACK_NAMES } from "../public/vendor/wasmtts/pack-manifest.mjs";
import { edgeSynthesize } from "./edge-tts.js";
import { makeDav } from "./dav.js";

const ID_RE = /^[\w一-鿿぀-ヿ-]{1,64}$/u;
const FILE_RE = /^[^/\\]{1,120}\.(?:txt|epub|json|jpe?g|png|webp)$/u;
const LIBRARY_TTL_MS = 20_000;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

// ---------- auth: one shared reader key ----------

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function keyMatches(env, candidate) {
  if (!env.READER_KEY || !candidate) return false;
  const [a, b] = await Promise.all([sha256(candidate), sha256(env.READER_KEY)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function readerKey(request, url) {
  const header = request.headers.get("x-reader-key");
  if (header) return header;
  const m = (request.headers.get("cookie") ?? "").match(/(?:^|;\s*)dogear_key=([^;]+)/);
  if (m) return decodeURIComponent(m[1]);
  return url.searchParams.get("key");
}

// trade the key for the cookie that carries it
async function handleAuth(request, env, url) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  if (!key) return json({ error: "key required" }, 400);
  if (!(await keyMatches(env, key))) return json({ error: "unauthorized" }, 401);
  // Secure only on https: a Secure cookie is dropped on plain-http wrangler dev
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return json({ ok: true }, 200, {
    "set-cookie": `dogear_key=${encodeURIComponent(key)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure}`,
    "cache-control": "no-store",
  });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      const gated =
        path === "/api/books" || path.startsWith("/api/books/") ||
        path === "/api/position" || path === "/api/settings" || path === "/api/bookmarks" ||
        path.startsWith("/api/tts/") || path.startsWith("/books/") ||
        path.startsWith("/api/upload/") || path === "/api/upload-cleanup";
      if (gated && !(await keyMatches(env, readerKey(request, url)))) return json({ error: "unauthorized" }, 401);

      if (path === "/api/auth") return await handleAuth(request, env, url);
      if (path === "/api/books") return await listBooks(request, env);
      if (path.startsWith("/api/books/")) return await resolveBook(request, env, path);
      if (path === "/api/position") return await handlePosition(request, env, url);
      if (path === "/api/settings") return await handleSettings(request, env);
      if (path === "/api/bookmarks") return await handleBookmarks(request, env, url);
      if (path.startsWith("/api/upload/")) return await handleUpload(request, env, path);
      if (path === "/api/upload-cleanup") return await cleanupIncomplete(request, env);
      if (path.startsWith("/api/wasmtts/")) return await serveWasmttsAsset(path, env);
      if (path.startsWith("/api/tts/")) return await handleTts(request, env, path);
      if (path.startsWith("/books/")) return await serveBook(request, env, path);
    } catch (err) {
      console.error(`${request.method} ${path}: ${err?.stack ?? err}`);
      return json({ error: "internal error" }, 500);
    }
    return json({ error: "not found" }, 404);
  },
};

// ---------- library ----------

// Per-isolate cache; a new book shows up within LIBRARY_TTL_MS.
let libraryCache = { at: 0, books: null };

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

async function loadLibrary(env) {
  if (libraryCache.books && Date.now() - libraryCache.at < LIBRARY_TTL_MS) return libraryCache.books;
  const dav = makeDav(env);
  const dirs = (await dav.list("books")).filter((e) => e.isDir && ID_RE.test(e.name));
  const manifests = await mapLimit(dirs, 6, async (d) => {
    const m = await dav.getJson(`books/${d.name}/manifest.json`);
    if (!m || !Array.isArray(m.chapters)) return null;
    return {
      id: d.name,
      slug: typeof m.slug === "string" && m.slug ? m.slug : d.name,
      title: m.title || d.name,
      author: m.author || "",
      source: m.source,
      chapters: m.chapters.length,
      totalChars: Number(m.totalChars) || 0,
      chapterChars: m.chapters.map((c) => Number(c.chars) || 0),
      chapterTitles: m.chapters.map((c) => c.title),
    };
  });
  const books = manifests.filter(Boolean);
  libraryCache = { at: Date.now(), books };
  return books;
}

async function listBooks(request, env) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const dav = makeDav(env);
  const library = await loadLibrary(env);
  const positions = await mapLimit(library, 6, (b) => dav.getJson(`state/pos/${b.id}.json`));
  const books = library.map((b, i) => {
    const out = {
      id: b.id, slug: b.slug, title: b.title,
      ...(b.author ? { author: b.author } : {}),
      ...(b.source ? { source: b.source } : {}),
      chapters: b.chapters, totalChars: b.totalChars,
    };
    const pos = positions[i];
    if (pos && b.totalChars > 0) {
      let before = 0;
      for (let c = 0; c < Math.min(pos.chapter, b.chapterChars.length); c++) before += b.chapterChars[c];
      out.progress = {
        chapter: pos.chapter,
        title: b.chapterTitles[pos.chapter],
        updatedAt: pos.updated_at,
        // not rounded: the shelf reads exactly 0 as "not started"
        pct: Math.min(100, ((before + pos.char_off) / b.totalChars) * 100),
      };
    }
    return out;
  });
  books.sort((a, b) => a.title.localeCompare(b.title));
  return json({ books }, 200, { "cache-control": "no-store" });
}

// DELETE /api/books/<id>: take a published book off the shelf — its folder and
// this reader's position and bookmarks for it.
async function deleteBook(env, path) {
  const id = decodeURIComponent(path.slice("/api/books/".length));
  if (!ID_RE.test(id)) return json({ error: "bad key" }, 400);
  const dav = makeDav(env);
  await dav.remove(`books/${id}`);
  await Promise.all([dav.remove(`state/pos/${id}.json`), dav.remove(`state/marks/${id}.json`)]);
  libraryCache = { at: 0, books: null };
  return json({ ok: true });
}

// PATCH /api/books/<id> {title, author}. The address (slug) and generatedAt stay,
// so links and the chapters already cached under it keep working.
async function editBook(request, env, path) {
  const id = decodeURIComponent(path.slice("/api/books/".length));
  if (!ID_RE.test(id)) return json({ error: "bad key" }, 400);
  const body = await readBody(request);
  const text = (v, max) => (typeof v === "string" && v.trim().length <= max ? v.trim() : null);
  const title = text(body?.title, 200);
  const author = text(body?.author, 100);
  if (!title || author === null) return json({ error: "invalid body" }, 400);
  const dav = makeDav(env);
  const manifest = await dav.getJson(`books/${id}/manifest.json`);
  if (!manifest) return json({ error: "not found" }, 404);
  await dav.put(`books/${id}/manifest.json`, JSON.stringify({ ...manifest, title, author }), "application/json");
  libraryCache = { at: 0, books: null };
  return json({ ok: true });
}

async function resolveBook(request, env, path) {
  if (request.method === "DELETE") return await deleteBook(env, path);
  if (request.method === "PATCH") return await editBook(request, env, path);
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const slug = decodeURIComponent(path.slice("/api/books/".length));
  const b = (await loadLibrary(env)).find((x) => x.slug === slug || x.id === slug);
  if (!b) return json({ error: "not found" }, 404);
  return json({
    book: { id: b.id, slug: b.slug, title: b.title, chapters: b.chapters, totalChars: b.totalChars },
  }, 200, { "cache-control": "public, max-age=60" });
}

async function serveBook(request, env, path) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return json({ error: "method not allowed" }, 405);
  const [id, file, ...rest] = decodeURIComponent(path.slice("/books/".length)).split("/");
  if (rest.length || !ID_RE.test(id ?? "") || !FILE_RE.test(file ?? "") || file.includes(".."))
    return json({ error: "bad key" }, 400);

  const res = await makeDav(env).get(`books/${id}/${file}`);
  if (res.status === 404) return json({ error: "not found" }, 404);
  if (!res.ok) return json({ error: "storage error" }, 502);

  const isManifest = file.endsWith(".json");
  const isImage = /\.(?:jpe?g|png|webp)$/.test(file);
  return new Response(request.method === "HEAD" ? null : res.body, {
    headers: {
      "content-type": isManifest ? "application/json"
        : file.endsWith(".png") ? "image/png"
        : file.endsWith(".webp") ? "image/webp"
        : isImage ? "image/jpeg"
        : file.endsWith(".epub") ? "application/epub+zip"
        : "text/plain; charset=utf-8",
      // chapters are immutable (the reader adds ?v=<manifest.generatedAt> to bust them)
      "cache-control": isManifest ? "public, max-age=60"
        : isImage ? "public, max-age=86400"
        : "public, max-age=2592000, immutable",
    },
  });
}

// ---------- uploading a book from the browser ----------
//
// The browser parses the file and splits it into chapters (a Worker has no
// time for that), then PUTs one chapter per request and the manifest LAST. A
// folder without manifest.json is an unfinished upload: the shelf ignores it,
// and the next upload clears it away.

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // a chapter is capped at 150k chars (~450 KB); a manifest is ~100 KB
const MAX_SOURCE_BYTES = 40 * 1024 * 1024; // held in memory for retries; an isolate has 128 MB
const INCOMPLETE_GRACE_MS = 10 * 60 * 1000; // a younger folder may be an upload that is still running

async function handleUpload(request, env, path) {
  const [id, file, ...rest] = decodeURIComponent(path.slice("/api/upload/".length)).split("/");
  if (rest.length || !ID_RE.test(id ?? "")) return json({ error: "bad key" }, 400);
  const dav = makeDav(env);

  if (request.method === "DELETE") {
    if (file) return json({ error: "bad key" }, 400);
    // only ever an unfinished upload: a published book (it has a manifest) is never deleted here
    const manifest = await dav.get(`books/${id}/manifest.json`);
    await manifest.arrayBuffer();
    if (manifest.ok) return json({ error: "book is published" }, 409);
    await dav.remove(`books/${id}`);
    return json({ ok: true });
  }

  if (request.method !== "PUT") return json({ error: "method not allowed" }, 405);
  const isManifest = file === "manifest.json";
  // the cover is also accepted for a published book, to change it
  const isPicture = /^(?:cover|image-\d{4,})\.jpg$/.test(file ?? "");
  const isEpub = file === "source.epub";
  if (!file || file.includes("..") || !FILE_RE.test(file) || !(isManifest || isPicture || isEpub || file.endsWith(".txt")))
    return json({ error: "bad key" }, 400);
  const maxBytes = isEpub || file === "source.txt" ? MAX_SOURCE_BYTES : MAX_UPLOAD_BYTES;
  if (Number(request.headers.get("content-length")) > maxBytes) return json({ error: "too large" }, 413);
  const body = await request.arrayBuffer();
  if (body.byteLength > maxBytes) return json({ error: "too large" }, 413);

  if (isManifest) {
    let m;
    try {
      m = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    if (m?.id !== id || !Array.isArray(m.chapters) || !m.chapters.length)
      return json({ error: "invalid manifest" }, 400);
  }
  if (isPicture) {
    const [a, b, c] = new Uint8Array(body);
    if (a !== 0xff || b !== 0xd8 || c !== 0xff) return json({ error: "not a jpeg" }, 400);
  }
  await dav.put(`books/${id}/${file}`, body,
    isManifest ? "application/json" : isPicture ? "image/jpeg"
      : isEpub ? "application/epub+zip" : "text/plain; charset=utf-8");
  if (isManifest) libraryCache = { at: 0, books: null }; // the new book shows up on the next shelf load
  return json({ ok: true });
}

// POST: remove every unfinished upload (a folder with no manifest) that is
// older than the grace period.
async function cleanupIncomplete(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const dav = makeDav(env);
  const removed = [];
  for (const d of (await dav.list("books")).filter((e) => e.isDir && ID_RE.test(e.name))) {
    if (Date.now() - (d.modified ?? 0) < INCOMPLETE_GRACE_MS) continue;
    const manifest = await dav.get(`books/${d.name}/manifest.json`);
    await manifest.arrayBuffer();
    if (manifest.status !== 404) continue;
    await dav.remove(`books/${d.name}`);
    removed.push(d.name);
  }
  return json({ removed });
}

// ---------- positions, settings, bookmarks ----------

// Updates are last-write-wins by client timestamp, capped at server time + 60 s
// so one device with a fast clock cannot freeze the slot.
function clampTs(updatedAt) {
  return Math.min(Number.isFinite(updatedAt) ? Math.floor(updatedAt) : Date.now(), Date.now() + 60_000);
}

// Write `record` (which carries updated_at) unless the stored one is newer.
// Koofr answers 423 Locked to a PUT while another PUT to the same file is
// still running, and position writes overlap (a beacon plus the timer flush,
// two devices). After a 423 the stored record is read again before retrying,
// so a slow older write cannot land on top of a newer one that got in first.
async function putLww(dav, path, record) {
  for (let attempt = 0; ; attempt++) {
    const prev = await dav.getJson(path);
    if (prev && record.updated_at < prev.updated_at) return;
    try {
      await dav.putJson(path, record);
      return;
    } catch (err) {
      if (err.status !== 423 || attempt >= 4) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function handlePosition(request, env, url) {
  const dav = makeDav(env);
  if (request.method === "GET") {
    const book = url.searchParams.get("book") ?? "";
    if (!ID_RE.test(book)) return json({ error: "book required" }, 400);
    const row = await dav.getJson(`state/pos/${book}.json`);
    return json({ position: row }, 200, { "cache-control": "no-store" });
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = await readBody(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const { book, chapter, offset, updatedAt } = body;
  if (!ID_RE.test(book ?? "") || !Number.isInteger(chapter) || chapter < 0 ||
      !Number.isInteger(offset) || offset < 0)
    return json({ error: "invalid body" }, 400);
  const ts = clampTs(updatedAt);
  await putLww(dav, `state/pos/${book}.json`, { chapter, char_off: offset, updated_at: ts });
  return json({ ok: true });
}

function validSettings(s) {
  return s && typeof s === "object" &&
    typeof s.bg === "string" && /^[a-z-]{0,32}$/.test(s.bg) &&
    (s.leading === undefined || (typeof s.leading === "number" && s.leading >= 1.1 && s.leading <= 2.5));
}

async function handleSettings(request, env) {
  const dav = makeDav(env);
  if (request.method === "GET") {
    const row = await dav.getJson("state/settings.json");
    return json({ settings: row?.data ?? null, updatedAt: row?.updated_at ?? 0 }, 200,
      { "cache-control": "no-store" });
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = await readBody(request);
  if (!body || !validSettings(body.settings)) return json({ error: "invalid body" }, 400);
  const s = body.settings;
  const ts = clampTs(body.updatedAt);
  const data = { bg: s.bg, ...(s.leading !== undefined ? { leading: s.leading } : {}) };
  await putLww(dav, "state/settings.json", { data, updated_at: ts });
  return json({ ok: true });
}

function validMarks(marks) {
  return Array.isArray(marks) && marks.length <= 200 && marks.every((m) =>
    m && typeof m.id === "string" && m.id.length > 0 && m.id.length <= 40 &&
    Number.isInteger(m.chapter) && m.chapter >= 0 &&
    Number.isInteger(m.offset) && m.offset >= 0 &&
    typeof m.label === "string" && m.label.length <= 80 &&
    Number.isFinite(m.createdAt));
}

// The whole list is one LWW unit: a bookmark list is small and one person edits it.
async function handleBookmarks(request, env, url) {
  const dav = makeDav(env);
  if (request.method === "GET") {
    const book = url.searchParams.get("book") ?? "";
    if (!ID_RE.test(book)) return json({ error: "book required" }, 400);
    const row = await dav.getJson(`state/marks/${book}.json`);
    return json({ marks: row?.marks ?? [], updatedAt: row?.updated_at ?? 0 }, 200,
      { "cache-control": "no-store" });
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = await readBody(request);
  if (!body || !ID_RE.test(body.book ?? "") || !validMarks(body.marks))
    return json({ error: "invalid body" }, 400);
  const ts = clampTs(body.updatedAt);
  await putLww(dav, `state/marks/${body.book}.json`, { marks: body.marks, updated_at: ts });
  return json({ ok: true });
}

// ---------- TTS ----------

async function handleTts(request, env, path) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const m = path.match(/^\/api\/tts\/([^/]+)\/([^/]+)\/(\d{1,4})$/);
  if (!m) return json({ error: "not found" }, 404);
  const id = decodeURIComponent(m[1]);
  const file = decodeURIComponent(m[2]);
  const chunkIdx = Number(m[3]);
  if (!ID_RE.test(id) || !FILE_RE.test(file) || !file.endsWith(".txt") || file.includes(".."))
    return json({ error: "bad key" }, 400);

  const res = await makeDav(env).get(`books/${id}/${file}`);
  if (res.status === 404) return json({ error: "not found" }, 404);
  if (!res.ok) return json({ error: "storage error" }, 502);
  const chunk = chunkChapter(await res.text())[chunkIdx];
  if (!chunk) return json({ error: "no such chunk" }, 404);

  let bytes, sentences;
  try {
    ({ audio: bytes, sentences } = await edgeSynthesize(ttsPrompt(chunk.text)));
  } catch (err) {
    // the player falls back to the offline engine on this status
    console.error(`tts ${id}/${file}/${chunkIdx}: ${err?.message ?? err}`);
    return json({ error: "tts failed" }, 502);
  }
  // the client's ?v=<manifest.generatedAt> makes a re-split book a new URL
  // X-Tts-Marks: [[ms into the audio, char offset in the chunk], ...] — where
  // each spoken sentence starts, so the reader marks and seeks exactly
  // instead of guessing from the chunk's length. Absent when the sentences
  // cannot be followed in the text.
  const headers = { "content-type": "audio/mpeg", "cache-control": "public, max-age=2592000, immutable" };
  const marks = alignMarks(chunk.text, sentences);
  if (marks) headers["x-tts-marks"] = JSON.stringify(marks);
  return new Response(bytes, { headers });
}

// ---------- offline TTS voice pack ----------

// The Matcha model files live on a GitHub release whose download host sends no
// CORS headers, so the page reads them through this same-origin allowlisted proxy.
// WASMTTS_RELEASE (wrangler.jsonc vars) is this repo's own release, filled by
// .github/workflows/voice-pack.yml from scripts/build-pack.mjs.
const WASMTTS_FILES = new Set(PACK_NAMES);
const ORT_WASM_RE = /^ort-\d+\.\d+\.\d+(?:[-.][\w.]+)?-wasm-simd-threaded\.wasm$/;

async function serveWasmttsAsset(path, env) {
  const name = path.slice("/api/wasmtts/".length);
  if (!WASMTTS_FILES.has(name) && !ORT_WASM_RE.test(name)) return json({ error: "not found" }, 404);
  if (!env.WASMTTS_RELEASE) return json({ error: "voice pack not configured" }, 404);
  // cf: let Cloudflare's edge keep the pack (up to 512 MB a file), so after
  // the first download the 76 MB model does not come from GitHub each time
  const res = await fetch(env.WASMTTS_RELEASE + name, {
    redirect: "follow",
    cf: { cacheEverything: true, cacheTtl: 31536000 },
  });
  if (!res.ok) {
    console.error(`wasmtts ${name}: upstream ${res.status}`);
    return json({ error: `upstream ${res.status}` }, 502);
  }
  const headers = {
    "content-type": name.endsWith(".wasm") ? "application/wasm" : "application/octet-stream",
    "cache-control": "public, max-age=31536000, immutable",
  };
  const len = res.headers.get("content-length");
  if (len) headers["content-length"] = len;
  return new Response(res.body, { headers });
}
