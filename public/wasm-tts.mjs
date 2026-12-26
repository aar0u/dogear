// Offline TTS engine: wasmtts's Matcha zh-en, driven through wasmtts's own
// synth worker and producer (public/vendor/wasmtts/, from the pinned release
// tarball — see scripts/wasmtts-pin.mjs). This module is the thin layer
// between the engine and this app: the worker config (which same-origin URL
// serves what), the voice-pack rules the app keeps for itself (never download
// ~140 MB behind a tap that did not name the megabytes), the local
// pronunciation staging layer, and one singleton producer that outlives
// listening sessions so the models load once. Playback is player.mjs's, on
// wasmtts's continuous-stream-player.
//
// ONE wasm thread, no WebGPU — the engine runs on the worker's default
// (numThreads 1, proxy false), which needs no COOP/COEP, and the app has
// none. The raw ONNX buffers are dropped inside the worker the moment the
// sessions exist (upstream's own rule; ~124 MiB on a phone).
//
// The pack: the models, tokens, rule tables, the compiled lexicon AND ort's
// 13 MB wasm live on this repo's voice-pack GitHub release under their
// content-versioned packNames, proxied same-origin by /api/wasmtts/
// (src/worker.js) and cached by the synth worker in its own "dogear-wasmtts"
// Cache API bucket, swept by keep-set on every download.

import { ASSETS, WASMTTS_TAG } from "./vendor/wasmtts/pack-manifest.mjs";
import {
  chunkIndexFor, createMatchaProducer, packStatus as upstreamPackStatus, sentenceSpans, workerConfigFromAssets,
} from "./vendor/wasmtts/matcha-producer.mjs";

export { chunkIndexFor, sentenceSpans };

// ---- pronunciation overrides ----------------------------------------------
// Local staging only. The reviewed reading layer is upstream's (the compiled
// lexicon plus the runtime profile); an entry lands HERE when a listening test
// on this app catches a reading upstream does not cover yet, and leaves once
// upstream absorbs it. Keys are the literal text as it appears in a book —
// whole words, longest match — values a phone list; the engine refuses an
// entry whose phones are not in tokens.txt at create time.
const OVERRIDES = {};

// ---- the config: which URL serves what ------------------------------------
const ENGINE_BASE = "/vendor/wasmtts/"; // the tarball's files, on the sw shell
const PACK_BASE = "/api/wasmtts/";      // the voice-pack release, proxied same-origin

const ortFiles = ASSETS.runtime["onnxruntime-web"].files;

// this app's names for the pack files, which a failed download's message shows
const LABELS = {
  lexicon: "詞典", profile: "讀音規則", tokens: "音素表",
  "phone-zh.fst": "號碼規則", "date-zh.fst": "日期規則", "number-zh.fst": "數字規則",
  ortWasm: "推論引擎", acoustic: "聲學模型", vocoder: "聲碼器",
};

// Everything the worker needs, as URLs: engine scripts and the runtime's JS
// from the shell, the pack from the release proxy — ort's wasm included
// (upstream lists it as a pack asset by default; the override only says
// which URL serves it). Derived from the pin's manifest — no file name is
// written here, so a pin that moves a model or a runtime moves this. The
// compiled lexicon is cache-first for the same reason upstream makes it so:
// its packName is its content hash.
let config = null;
function workerConfig() {
  return config ??= workerConfigFromAssets({
    assets: ASSETS,
    engineBaseUrl: ENGINE_BASE,
    assetBaseUrl: PACK_BASE,
    runtimeBaseUrl: ENGINE_BASE,
    overrides: {
      ortWasmPaths: {
        mjs: ENGINE_BASE + ortFiles["dist/ort-wasm-simd-threaded.mjs"].packName,
        wasm: PACK_BASE + ortFiles["dist/ort-wasm-simd-threaded.wasm"].packName,
      },
    },
    cacheName: "dogear-wasmtts",
    labels: LABELS,
    pronunciationOverrides: OVERRIDES,
    networkTimeoutMs: 1000, // NET_MS: a dying link hangs, it does not fail
    ort: { numThreads: 1 },
  });
}

// ---- pack status, answered from the Cache API without a worker ------------
// upstream's packStatus: the worker's asset list against the Cache API on
// the main thread — the worker's status() costs a Worker plus importScripts
// of ort and the engine just to ask, and the reader asks at every open to
// pick an engine. Same list, same keys, so the two answers agree.
async function packStatus() {
  const cfg = workerConfig();
  try {
    return await upstreamPackStatus(cfg);
  } catch {
    // private mode: no Cache API → nothing is cached, everything is missing
    return upstreamPackStatus(cfg, { caches: null });
  }
}

// what flips the reader to this engine: the whole pack, including the rule
// tables — the worker's download step wants every asset before it inits
export const packReady = async () => (await packStatus()).complete;

// Not ready, but not empty either: a device that HAD the offline voice and
// lost it to a pack change (a model or lexicon bump renames a file, so the
// pack goes incomplete on a phone that did nothing wrong) or a half-finished
// download. The caller can tell that reader why the offline voice went
// missing — a fresh device stays quiet, because it never had anything to lose.
export async function packStale() {
  const s = await packStatus();
  return !s.complete && s.cachedBytes > 0;
}

// What tapping the pill's 重新下載 would actually pull over the network — a
// stale pack usually keeps most of its files, so this is how the button can
// be honest about the bytes before it is tapped.
export const packMissingBytes = async () => (await packStatus()).missingBytes;

// ---- the producer: one worker, kept across sessions -----------------------
// The models take seconds to load and ~124 MiB to hold; a producer that dies
// with the listening session would pay that on every ▶. So one producer, made
// on first use, its worker kept warm; a worker that crashes is forgotten so
// the next ▶ builds a fresh one. `more` and `restore` are the reader's hooks
// (set per session by player.mjs): the next chapter's sentences when this
// one runs out, and a chapter's sentences again when the player must
// rebuild the timeline in a chapter the producer has already left (⏮ across
// a boundary, the watchdog inside the 90 s after one). Events fan out to
// whoever subscribed (the pill's progress, the player's fallback).
const listeners = new Set();
export function onEngineEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
let moreHook = null, restoreHook = null;
export function setMore(fn) { moreHook = fn; }
export function setRestore(fn) { restoreHook = fn; }

let producer = null;
export function ensureProducer() {
  if (producer) return producer;
  const p = createMatchaProducer({
    workerUrl: ENGINE_BASE + "matcha-worker.js",
    config: workerConfig(),
    more: (ctx) => (moreHook ? moreHook(ctx) : null),
    restore: (tag) => (restoreHook ? restoreHook(tag) : null),
    allowUnknown: true, // one unknown glyph must never stop a book
    onEvent: (e) => {
      if (e.type === "error" && e.action === "worker") {
        // the Worker itself failed to start or died: nothing on it can be
        // reused — forget it, and the engine promise with it
        if (producer === p) { producer = null; engine = null; warm = false; }
      }
      for (const l of listeners) {
        try { l(e); } catch { /* a listener must not break the engine */ }
      }
    },
  });
  p.ready.catch(() => {});
  producer = p;
  return p;
}

let engine = null; // singleton promise — models stay loaded across sessions
let warm = false;  // that promise has resolved: the models are in memory
// A warm engine is what makes priming worth it: with the producer already up,
// synthesizing the bookmark's sentence ahead of ▶ costs ~half a second of
// worker CPU; on a cold one it would mean loading 140 MB of models behind
// every book open, whether or not the reader ever taps ▶.
export const engineWarm = () => warm;

// Throws when init fails (the player falls back to the online engine). Reads
// the pack from the worker's cache and inits; with the pack complete
// (packReady, which is what put the reader on this engine) nothing here
// touches the network but the two network-first files' 1 s probe.
export function ensureEngine() {
  return engine ??= (async () => {
    navigator.storage?.persist?.().catch(() => {});
    const p = ensureProducer();
    await p.download();
    const init = await p.initialize();
    console.log(`wasm-tts ready: wasmtts ${WASMTTS_TAG}, init ${Math.round(init.wallMs)}ms`);
    warm = true;
  })().catch((e) => { engine = null; throw e; });
}

// The whole pack, into the worker's bucket. onProgress({gotBytes, totalBytes})
// rides the worker's download-progress events (cached files count as arrived;
// the total is the worker's own, which includes the profile it also fetches).
// Every caller sits behind an explicit tap that names the size: ▶ itself must
// never quietly pull ~140 MB over cellular.
export async function downloadPack(onProgress) {
  const p = ensureProducer();
  const off = onEngineEvent((e) => {
    if (e.type === "download-progress") onProgress({ gotBytes: e.loaded, totalBytes: e.total });
  });
  try {
    await p.download();
  } finally {
    off();
  }
}
