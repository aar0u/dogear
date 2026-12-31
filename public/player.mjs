// dogear TTS player: all playback engines, the player bar,
// and MediaSession. app/narration.mjs loads this module, once the reader is up.
//
// The worker synthesizes ~100-char chunks on demand (/api/tts/...) and the
// shared chunker in tts-core.mjs keeps both sides' offsets identical. While
// audio plays it owns the reading position: playback time maps to a char
// offset, feeding the same savePos/sync path as scrolling.
//
// Two playback engines behind the same player bar:
//
// - STREAM (Safari/iOS 17.1+): iOS refuses play() while the screen is
//   locked — an element that `ended` cannot be followed by another one, or
//   even by a src swap on the same element (iOS 15+), so a chunked playlist
//   dies a minute after locking. Apple's supported path is
//   ManagedMediaSource: ONE audio element playing ONE continuous mp3
//   timeline that we keep appending chunk files to. No chunk or chapter
//   boundary ever reaches the media element, nothing needs play() while
//   locked, and the system keeps the page alive to buffer ahead.
// - CHAIN (everything else): the double-buffered element swap. Chrome and
//   Firefox happily chain play() from the `ended` handler in background.
//   It also plays a human narration (scripts/publish-audio.mjs): a chapter with
//   a recording is one chunk, and the chapters without one are synthesized.
//   STREAM is mp3 only and synthesizes every chapter.

import { t } from "/i18n.js";
import { bookUrl, state } from "/app/book.mjs";
import { fetchChapter, openChapter, updateProgress } from "/app/chapter.mjs";
import { flush, savePos } from "/app/position.mjs";
import { followVoice, highlightSentence, isOffScreen, pageStartOffset, showOffset } from "/app/text.mjs";
import { $, el, icon } from "/app/ui.mjs";
import * as ttsCore from "/tts-core.mjs";

const MMS = globalThis.ManagedMediaSource;
const useStream = !!MMS?.isTypeSupported?.("audio/mpeg");
// the human recording of a chapter (see CHAIN)
const recording = (ci) => (useStream ? undefined : state.manifest?.chapters[ci]?.audio);

export const player = {
  on: false,       // listening session active (bar visible)
  playing: false,
  chapIdx: -1,
  chunks: [],
  chunkIdx: -1,
  audio: null,     // element playing the current chunk
  standby: null,   // element preloading the next chunk (double buffer)
  standbyKey: null, // chunkKey of the chunk standby holds; null = nothing usable preloaded
  marks: null,     // [[ms, chunk offset], ...] of the chunk playing, when the server sent them
  status: "",      // "" | "loading" | "error"
  seekOff: null,   // chain engine: land the first chunk at this char offset
};

// A reading opens on the sentence HOLDING the requested char (sentenceAlign
// moves the request to that sentence's first char, for every engine). Until
// the voice reaches that offset, positions before it — a chunk that starts a
// little earlier — must not turn the page back or drag the bookmark backward;
// one-shot, cleared on arrival and on any explicit ⏮/⏭.
let startFloor = -1;

// Where the voice was last reported, { ci, off }. Not state.off: while paused,
// that one follows the page.
let voiceAt = null;

function ttsUrl(file, idx) {
  const v = state.manifest?.generatedAt ?? "0";
  // n: an index names other text once the chunk size changes, and browsers keep the audio
  return `/api/tts/${encodeURIComponent(state.id)}/${encodeURIComponent(file)}/${idx}?v=${encodeURIComponent(v)}&n=${ttsCore.CHUNK_CHARS}&voice=${ttsVoice()}`;
}

// The Space key: narration off starts it, narration on pauses or resumes it
export function playPause() {
  if (!player.on) return togglePlayer();
  playerPlayPause();
}

export function togglePlayer() {
  if (player.on) return closePlayer();
  // a NEW reading opens at the top of the page on screen — the tracked
  // state.off is paragraph-grained and sticky (a straddling paragraph keeps
  // its start), so it routinely points a page or more behind the eye
  const visible = pageStartOffset();
  alignForward = visible !== null;
  player.on = true;
  $("#audioBtn")?.classList.add("active");
  // bless the element(s) inside this tap: iOS only lets an element play()
  // outside a gesture (chunk swaps happen on `ended`) after it has played
  // within one — a beat of silence counts
  if (useStream) {
    ensureStreamEl();
    unlockAudio(stream.el);
  } else {
    ensureAudio();
    unlockAudio(player.audio);
    unlockAudio(player.standby);
  }
  buildPlayerBar();
  playFrom(state.idx, visible ?? state.off);
}

// called by openChapter: navigating while listening moves the narration too
// (chapter auto-advance restarts playback itself, so only manual jumps land
// here — advance paths set chapIdx before opening the chapter)
export function chapterOpened(i, offset) {
  if (player.on && player.playing && i !== player.chapIdx) playFrom(i, offset);
}

// called on visibilitychange→visible: show the chapter the narration
// crossed into while the screen was off
export function visibleCatchup() {
  if (stream.pendingOpen && player.on) {
    stream.pendingOpen = false;
    openChapter(state.idx, state.off);
  }
}

// MP3 like the synthesized speech, so a browser that plays one plays the other
// (some Linux builds cannot decode 8-bit WAV)
const SILENCE = "data:audio/mpeg;base64,//MUxAAAAANIAAAAAExBTUU0LjIgKGFs//MUxAsAAANIAAAAAHBoYSAwKVVVVVVV//MUxBYAAANIAAAAAFVVVVVVVVVVVVVV//MUxCEAAANIAAAAAFVVVVVVVVVVVVVV//MUxCwAAANIAAAAAFVVVVVVVVVVVVVV//MUxDcAAANIAAAAAFVVVVVVVVVVVVVV//MUxEIAAANIAAAAAFVVVVVVVVVVVVVV";

function unlockAudio(a) {
  a.src = SILENCE;
  a.play().catch(() => { /* the unlock itself may be interrupted; fine */ });
}

function ensureAudio() {
  if (player.audio) return;
  player.audio = makeAudio();
  player.standby = makeAudio();
}

// ---------- voice ----------

const ttsVoice = () => {
  const v = localStorage.getItem("dogear_tts_voice");
  return ttsCore.VOICES.includes(v) ? v : ttsCore.VOICES[0];
};

// reads on from the current sentence in the new voice
function pickVoice(e) {
  try { localStorage.setItem("dogear_tts_voice", e.target.value); } catch { /* private mode */ }
  e.target.blur(); // a focused list would keep the reader's keys to itself
  playFrom(state.idx, state.off);
}

// ---------- speaking speed ----------
//
// Every engine plays through an HTMLAudioElement, so the speed is the elements'
// playbackRate (pitch preserved), kept per device. A new src resets
// playbackRate to defaultPlaybackRate, so both are set.
const RATES = [0.8, 1, 1.2, 1.5, 1.8, 2];
const audios = new Set();
const ttsRate = () => {
  const v = Number(localStorage.getItem("dogear_tts_rate"));
  return RATES.includes(v) ? v : 1;
};

// the element the voice is in, whichever engine plays it
const voiceEl = () => (useStream ? stream.el : player.audio);

// what the elements of both engines have in common
function newAudio() {
  const a = new Audio();
  a.preload = "auto";
  a.defaultPlaybackRate = ttsRate();
  a.playbackRate = ttsRate();
  a.preservesPitch = true;
  audios.add(a);
  const setPlaying = (playing) => {
    if (a !== voiceEl()) return;
    player.playing = playing;
    if (playing) player.status = "";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
    updatePlayerBar();
  };
  a.addEventListener("playing", () => setPlaying(true));
  a.addEventListener("pause", () => setPlaying(false));
  a.addEventListener("waiting", () => { if (a === voiceEl()) setStatus("loading"); });
  a.addEventListener("timeupdate", sleepCheck);
  return a;
}

function cycleRate() {
  const next = RATES[(RATES.indexOf(ttsRate()) + 1) % RATES.length];
  try { localStorage.setItem("dogear_tts_rate", String(next)); } catch { /* private mode: this session only */ }
  for (const a of audios) {
    a.defaultPlaybackRate = next;
    a.playbackRate = next;
  }
  const btn = $("#rateBtn");
  if (btn) {
    btn.textContent = `${next}×`;
    btn.title = t("player.rate", next);
  }
}

// Sleep timer: pauses the narration after N minutes. Not stored: it belongs to
// this listening session and ends with it (✕ clears it).
const SLEEP_MINUTES = [0, 15, 30, 60];
let sleepMin = 0;
let sleepTimer = 0;

// A locked phone may freeze setTimeout while audio keeps playing, so the
// deadline is also checked on the audio elements' timeupdate events, which
// keep firing during playback.
let sleepAt = 0;

function sleepCheck() {
  if (!sleepAt || Date.now() < sleepAt) return;
  setSleep(0);
  if (player.on && player.playing) playerPlayPause();
}

function setSleep(minutes) {
  sleepMin = minutes;
  sleepAt = minutes ? Date.now() + minutes * 60_000 : 0;
  clearTimeout(sleepTimer);
  if (minutes) sleepTimer = setTimeout(sleepCheck, minutes * 60_000 + 50);
  paintSleep();
}

const cycleSleep = () => setSleep(SLEEP_MINUTES[(SLEEP_MINUTES.indexOf(sleepMin) + 1) % SLEEP_MINUTES.length]);

function paintSleep() {
  const btn = $("#sleepBtn");
  if (!btn) return;
  btn.replaceChildren(sleepMin ? `${sleepMin}′` : icon("moon"));
  btn.title = sleepMin ? t("player.sleepOn", sleepMin) : t("player.sleep");
  btn.classList.toggle("active", !!sleepMin);
}

// The chain engine's two elements swap roles as chunks advance and share these
// handlers; events from whichever is standby are ignored, except a failed
// preload, which drops the preload so playChunk falls back to a fresh load.
function makeAudio() {
  const a = newAudio();
  const active = (fn) => () => { if (a === player.audio) fn(); };
  // a reading started mid-chunk seeks into the first chunk once its duration
  // is known
  a.addEventListener("loadedmetadata", active(() => {
    // the unlock silence also loads — it must not consume the seek
    if (a.currentSrc.startsWith("data:")) return;
    if (player.seekOff == null) return;
    const seg = chunkSeg();
    const off = player.seekOff;
    player.seekOff = null;
    if (seg && off > seg.start) {
      a.currentTime = segTimeFor(seg, off);
      // landed: the pre-roll is over. Holding on until the estimate reaches
      // the request could outlast the whole chunk (the char map is only
      // proportional), leaving the voice running with no mark.
      startFloor = -1;
    }
  }));
  a.addEventListener("timeupdate", active(onAudioTime));
  // the unlock silence also ends — it must not advance the narration
  a.addEventListener("ended", active(() => {
    if (a.currentSrc.startsWith("data:")) return;
    startFloor = -1;
    player.seekOff = null;
    playChunk(player.chunkIdx + 1);
  }));
  // some browsers cannot decode the unlock silence, which says nothing about
  // the narration still loading
  a.addEventListener("error", () => {
    if (a.currentSrc.startsWith("data:")) return;
    if (a === player.audio) { player.playing = false; player.status = "error"; updatePlayerBar(); }
    else player.standbyKey = null;
  });
  return a;
}

// Start (or restart) playback of chapter ci at char offset off. Synchronous
// when the chapter text is already loaded, so the audio.play() inside stays
// within the user's tap gesture (iOS requirement).
function playFrom(ci, off) {
  if (useStream) return streamPlayFrom(ci, off);
  const ch = state.manifest.chapters[ci];
  if (!ch) return closePlayer();
  const text = state.cache.get(ch.file);
  if (text !== undefined) {
    player.chapIdx = ci;
    player.chunks = chapterChunks(ci, text);
    off = sentenceAlign(player.chunks, off);
    startFloor = off;
    player.seekOff = off; // land inside the chunk, not at its start
    playChunk(ttsCore.chunkIndexFor(player.chunks, off));
    return;
  }
  setStatus("loading");
  fetchChapter(ci)
    .then(() => { if (player.on) playFrom(ci, off); })
    .catch(() => setStatus("error"));
}

const chapterChunks = (ci, text) =>
  recording(ci) ? [{ start: 0, chars: text.length, text }] : ttsCore.chunkChapter(text);

const chunkLoads = new Map(); // chunkKey -> Promise<{ url, marks }>
const chunkReady = new Map(); // chunkKey -> { url, marks }, once loaded
const chunkKey = (ci, k) => `${ci}:${k}:${ttsVoice()}`;

function parseMarks(header) {
  try {
    const m = JSON.parse(header);
    return Array.isArray(m) && m.length && m.every((p) => Array.isArray(p) && p.length === 2) ? m : null;
  } catch {
    return null;
  }
}

async function fetchOk(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// A synthesized chunk's audio and its sentence marks come in one response (the
// marks are the X-Tts-Marks header, invisible to an <audio src>), so both
// engines fetch the bytes themselves.
async function fetchChunk(ci, k) {
  const audio = recording(ci);
  if (audio) {
    const [sound, marks] = await Promise.all([fetchOk(bookUrl(`${audio}.opus`)), fetchOk(bookUrl(`${audio}.json`))]);
    return { blob: await sound.blob(), marks: await marks.json() };
  }
  const res = await fetchOk(ttsUrl(state.manifest.chapters[ci].file, k));
  return { blob: await res.blob(), marks: parseMarks(res.headers.get("x-tts-marks")) };
}

function loadChunk(ci, k) {
  const key = chunkKey(ci, k);
  let p = chunkLoads.get(key);
  if (!p) {
    p = fetchChunk(ci, k).then(({ blob, marks }) => {
      const v = { url: URL.createObjectURL(blob), marks };
      chunkReady.set(key, v);
      return v;
    });
    p.catch(() => chunkLoads.delete(key));
    chunkLoads.set(key, p);
  }
  return p;
}

// drop every loaded chunk except those named in `keep`
function dropChunks(keep = []) {
  for (const [key, v] of chunkReady) {
    if (keep.includes(key)) continue;
    URL.revokeObjectURL(v.url);
    chunkReady.delete(key);
    chunkLoads.delete(key);
  }
}

let chunkGen = 0;

function playChunk(k) {
  const c = player.chunks[k];
  if (!c) return nextChapter();
  player.chunkIdx = k;
  const ci = player.chapIdx;
  const key = chunkKey(ci, k);
  const gen = ++chunkGen;
  const begin = (v) => {
    if (gen !== chunkGen || !player.on) return;
    // with the screen off, everything must happen on the one element that is
    // already playing: iOS refuses play() on a different element (and kills
    // the session) in the background — a src swap on the same element is the
    // only chain with a chance there
    const hidden = document.visibilityState === "hidden";
    if (!hidden && player.standbyKey === key) {
      // the standby element already holds and decodes this chunk — swap it
      // in and playback starts with no gap
      const a = player.standby;
      player.standby = player.audio;
      player.standby.pause();
      player.audio = a;
    } else {
      player.audio.src = v.url;
    }
    player.standbyKey = null;
    player.marks = v.marks;
    player.status = player.audio.readyState >= 3 ? "" : "loading";
    player.audio.play().catch(() => {
      setStatus("error");
      retryOnVisible();
    });
    // load the next chunk while this one plays — synthesis takes seconds,
    // and the standby element decodes it so the swap has no gap
    const [nci, nk] = player.chunks[k + 1] ? [ci, k + 1] : [ci + 1, 0];
    const nextKey = chunkKey(nci, nk);
    dropChunks([key, nextKey]);
    if (state.manifest.chapters[nci]) {
      loadChunk(nci, nk).then((nv) => {
        if (gen !== chunkGen || !player.on || document.visibilityState === "hidden") return;
        player.standby.src = nv.url;
        player.standbyKey = nextKey;
      }).catch(() => { /* playChunk fetches it again when its turn comes */ });
    }
    updatePlayerBar();
    setMediaSession();
  };
  const ready = chunkReady.get(key);
  if (ready) return begin(ready);
  // not here yet: stop the old audio so a skip does not keep talking over the wait
  player.audio.pause();
  setStatus("loading");
  loadChunk(ci, k).then(begin).catch(() => {
    if (gen !== chunkGen) return;
    setStatus("error");
    retryOnVisible();
  });
}

// a play() the OS refused while the screen was off gets one retry when the
// page becomes visible again, so unlocking the phone resumes the narration
function retryOnVisible() {
  const retry = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", retry);
    if (player.on && !player.playing && player.status === "error") playChunk(Math.max(0, player.chunkIdx));
  };
  document.addEventListener("visibilitychange", retry);
}

// ⏮/⏭, for every engine: by paragraph, the unit the page shows. ⏭ is the start
// of the next paragraph; ⏮ is the start of this one, or of the one before when
// the voice has only just begun this one.
//
// While a skip is still being voiced (synthesis takes seconds, and state.off
// does not move until the voice arrives), the next press steps from that
// pending target instead of from the old position, abandons the request in
// flight, and waits for the presses to settle before asking for new audio.
let skipPend = null; // { ci, off, timer }
const SKIP_SETTLE_MS = 250;
const SKIP_GIVE_UP_MS = 12_000;

function skipPendClear() {
  if (skipPend) clearTimeout(skipPend.timer);
  skipPend = null;
}

function skipParagraph(d) {
  startFloor = -1; // an explicit skip owns the page from here
  player.seekOff = null;
  const ci = skipPend ? skipPend.ci : player.chapIdx;
  const text = state.cache.get(state.manifest.chapters[ci]?.file);
  const base = skipPend ? skipPend.off : state.off;
  let off = text === undefined ? null : ttsCore.skipTarget(text, base, d);
  let to = ci;
  if (off === null) {
    // off the end or the start of the chapter: the neighbouring chapter, from its top
    to = ci + (d < 0 ? -1 : 1);
    if (to < 0 || to >= state.manifest.chapters.length) return closePlayer();
    off = 0;
  }
  if (to === state.idx) {
    voiceAt = { ci: to, off };
    showOffset(off);
  }
  const run = () => {
    const prev = skipPend;
    if (prev) prev.timer = setTimeout(skipPendClear, SKIP_GIVE_UP_MS);
    const crossed = to !== player.chapIdx;
    if (useStream) return crossed ? streamPlayFrom(to, off) : streamSeekTo(to, off);
    if (!crossed) return playFrom(to, off);
    // chain engine: open the chapter on screen, then read from the target
    openChapter(to, off).then(() => { flush(); if (player.on) playFrom(to, off); });
  };
  const pending = skipPend !== null;
  clearTimeout(skipPend?.timer);
  skipPend = { ci: to, off, timer: 0 };
  if (!pending) return run();
  skipPend.timer = setTimeout(run, SKIP_SETTLE_MS);
  setStatus("loading");
}

function nextChapter() {
  const ci = player.chapIdx + 1;
  if (ci >= state.manifest.chapters.length) return closePlayer();
  const text = state.cache.get(state.manifest.chapters[ci].file);
  if (text !== undefined) {
    // the next chapter's text is prefetched in the common case — stay
    // synchronous inside the `ended` event: iOS refuses playback started
    // from an async continuation while the screen is off
    player.chapIdx = ci;
    player.chunks = chapterChunks(ci, text);
    playChunk(0);
    openChapter(ci, 0).then(() => flush());
    return;
  }
  openChapter(ci, 0).then(() => { flush(); if (player.on) playFrom(ci, 0); });
}

function playerPlayPause() {
  if (player.playing) {
    voiceEl().pause();
    flush();
    return;
  }
  if (player.status === "error") {
    return useStream ? streamPlayFrom(state.idx, state.off) : playChunk(Math.max(0, player.chunkIdx));
  }
  if (useStream || (player.chapIdx === state.idx && player.chunkIdx >= 0))
    voiceEl()?.play().catch(() => setStatus("error"));
  else playFrom(state.idx, pageStartOffset() ?? state.off); // navigated while paused: read the page on screen
}

export function closePlayer() {
  player.on = false;
  player.playing = false;
  player.chapIdx = -1;
  player.chunkIdx = -1;
  player.chunks = [];
  player.standbyKey = null;
  player.marks = null;
  chunkGen++;
  dropChunks();
  player.seekOff = null;
  alignForward = false;
  skipPendClear();
  setSleep(0);
  startFloor = -1; // ✕ ends the session; the next 🔊 is a fresh reading
  for (const a of [player.audio, player.standby])
    if (a) { a.pause(); a.removeAttribute("src"); }
  streamTeardown();
  highlightSentence(null); // pause keeps the mark; ✕ clears it
  voiceAt = null;
  paintReturn();
  $("#playerbar")?.remove();
  $("#audioBtn")?.classList.remove("active");
  flush();
}

// ---------- STREAM engine (ManagedMediaSource, Safari/iOS 17.1+) ----------
//
// One SourceBuffer("audio/mpeg", sequence mode); chunk mp3s are fetched and
// appended so playback is a single continuous timeline across chunk AND
// chapter boundaries. segs maps timeline spans back to (chapter, chunk,
// char range) for position sync. Playback behind currentTime is trimmed;
// a seek out of the buffered range rebuilds the stream at the target chunk.

const stream = {
  el: null,          // the single audio element
  ms: null, sb: null,
  segs: [],          // appended spans: {ci, k, start, chars, t0, t1}
  pendingSeg: null,  // seg of the append currently in flight
  chunksBy: new Map(), // ci -> chunkChapter(text)
  feedCi: -1, feedK: 0, // next chunk to append
  fetching: false,
  pendingOpen: false, // chapter crossed while hidden; DOM catches up on show
  gen: 0,            // rebuild generation — stale async work checks this
  seekOff: -1,       // one-shot: land the playhead at this char offset once
                     // the first chunk's timeline span is known
};

const bufferedEnd = (sb) => (sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 0);

function ensureStreamEl() {
  if (stream.el) return;
  const a = newAudio();
  // ManagedMediaSource only engages with remote playback disabled — giving
  // up AirPlay for narration that survives the lock screen
  a.disableRemotePlayback = true;
  a.addEventListener("timeupdate", onStreamTime);
  // the unlock silence (data: URI) also ends, or fails to decode — only a real
  // stream ending means the whole book finished
  a.addEventListener("ended", () => { if (!a.currentSrc.startsWith("data:")) closePlayer(); });
  a.addEventListener("error", () => {
    if (a.currentSrc.startsWith("data:")) return;
    player.playing = false; player.status = "error"; updatePlayerBar();
  });
  // WebKit engages ManagedMediaSource on elements in the document (audio
  // without [controls] renders nothing, so this has no layout effect)
  document.body.append(a);
  stream.el = a;
}

function streamTeardown() {
  stream.gen++;
  if (stream.el) { stream.el.pause(); stream.el.removeAttribute("src"); stream.el.load(); }
  stream.ms = null;
  stream.sb = null;
  stream.segs = [];
  stream.pendingSeg = null;
  stream.chunksBy.clear();
  stream.fetching = false;
  stream.pendingOpen = false;
  stream.seekOff = -1;
}

function streamPlayFrom(ci, off) {
  const ch = state.manifest.chapters[ci];
  if (!ch) return closePlayer();
  const text = state.cache.get(ch.file);
  if (text === undefined) {
    setStatus("loading");
    fetchChapter(ci)
      .then(() => { if (player.on) streamPlayFrom(ci, off); })
      .catch(() => setStatus("error"));
    return;
  }
  const chunks = ttsCore.chunkChapter(text);
  stream.chunksBy.set(ci, chunks);
  player.chapIdx = ci;
  player.chunks = chunks;
  off = sentenceAlign(chunks, off);
  const k = ttsCore.chunkIndexFor(chunks, off);
  startFloor = off;
  watchdogStart();
  streamStart(ci, k, off);
}

// (re)build the MediaSource and start playing at chunk k of chapter ci;
// off > the chunk's start seeks into it once its timeline span is known
function streamStart(ci, k, off = -1) {
  const gen = ++stream.gen;
  ensureStreamEl();
  stream.sb = null;
  stream.segs = [];
  stream.pendingSeg = null;
  stream.fetching = false;
  stream.seekOff = off;
  stream.feedCi = ci;
  stream.feedK = k;
  player.chunkIdx = k;
  const ms = new MMS();
  stream.ms = ms;
  const url = URL.createObjectURL(ms);
  ms.addEventListener("sourceopen", () => {
    URL.revokeObjectURL(url);
    if (gen !== stream.gen) return;
    const sb = ms.addSourceBuffer("audio/mpeg");
    sb.mode = "sequence";
    sb.addEventListener("updateend", () => onStreamUpdateEnd(gen));
    stream.sb = sb;
    feedStream(gen);
  });
  // the managed source tells us when it wants data (incl. from lock screen)
  ms.addEventListener("startstreaming", () => feedStream(gen));
  stream.el.src = url;
  stream.el.play().catch(() => setStatus("error"));
  setStatus("loading");
  setMediaSession();
}

// append the next chunk when the buffer runs low; kicked by sourceopen,
// updateend, startstreaming, and timeupdate
async function feedStream(gen) {
  const { sb, ms, el } = stream;
  if (gen !== stream.gen || !sb || sb.updating || stream.fetching) return;
  trimStream();
  if (sb.updating) return; // trim in progress; updateend re-kicks
  const ahead = bufferedEnd(sb) - el.currentTime;
  if (ahead > 150 || (ms.streaming === false && ahead > 45)) return;
  const next = nextFeedChunk(gen);
  if (next === "pending") return; // chapter text loading; re-kicked on arrival
  if (next === null) {
    // book finished: close the stream so `ended` can fire
    if (ms.readyState === "open") { try { ms.endOfStream(); } catch { /* mid-update */ } }
    return;
  }
  stream.fetching = true;
  try {
    const { blob, marks } = await fetchChunk(next.ci, next.k);
    const buf = await blob.arrayBuffer();
    if (gen !== stream.gen) return;
    stream.pendingSeg = { ci: next.ci, k: next.k, start: next.chunk.start, chars: next.chunk.chars, marks };
    stream.sb.appendBuffer(buf);
    stream.feedCi = next.ci;
    stream.feedK = next.k + 1;
  } catch {
    if (gen !== stream.gen) return;
    // synthesis hiccup: only alarm the user if we're about to run dry
    if (bufferedEnd(stream.sb) - stream.el.currentTime < 10) setStatus("error");
    setTimeout(() => feedStream(gen), 4000);
  } finally {
    // never clear a NEWER generation's flag: a rebuild mid-fetch starts its
    // own fetch, and this stale one must not unlock a concurrent append
    if (gen === stream.gen) stream.fetching = false;
  }
}

// next chunk to append, rolling into the following chapter (fetching its
// text on demand) — {ci, k, chunk}, "pending" while text loads, null at end
function nextFeedChunk(gen) {
  let ci = stream.feedCi, k = stream.feedK;
  let chunks = stream.chunksBy.get(ci);
  if (!chunks) return "pending";
  if (k >= chunks.length) {
    ci += 1;
    k = 0;
    if (ci >= state.manifest.chapters.length) return null;
    chunks = stream.chunksBy.get(ci);
    if (!chunks) {
      fetchChapter(ci)
        .then((text) => {
          if (gen !== stream.gen) return;
          stream.chunksBy.set(ci, ttsCore.chunkChapter(text));
          for (const old of stream.chunksBy.keys()) if (old < ci - 1) stream.chunksBy.delete(old);
          feedStream(gen);
        })
        .catch(() => setTimeout(() => { if (gen === stream.gen) feedStream(gen); }, 4000));
      return "pending";
    }
  }
  return { ci, k, chunk: chunks[k] };
}

function onStreamUpdateEnd(gen) {
  if (gen !== stream.gen || !stream.sb) return;
  const seg = stream.pendingSeg;
  if (seg) {
    stream.pendingSeg = null;
    const t1 = bufferedEnd(stream.sb);
    const t0 = stream.segs.length ? stream.segs[stream.segs.length - 1].t1 : 0;
    stream.segs.push({ ...seg, t0, t1 });
    // a reading started mid-chunk: land the playhead inside the first
    // appended chunk with the same proportional map onStreamTime reads by
    if (stream.seekOff >= 0) {
      const off = stream.seekOff;
      stream.seekOff = -1;
      if (off > seg.start && seg.chars > 0) {
        stream.el.currentTime = segTimeFor(stream.segs[stream.segs.length - 1], off);
        startFloor = -1; // landed: see the chain engine's loadedmetadata
      }
    }
  }
  feedStream(gen);
}

// the chain engine's current chunk as a span: its element holds that chunk alone
function chunkSeg() {
  const c = player.chunks[player.chunkIdx];
  return c && { ...c, marks: player.marks, t0: 0, t1: player.audio.duration };
}

// Playback position <-> chapter char offset inside one chunk, for both engines:
// the server's sentence marks when it sent them, else proportional to length.
function segTimeFor(seg, off) {
  if (seg.marks) return seg.t0 + Math.min(seg.t1 - seg.t0, ttsCore.markTimeFor(seg.marks, off - seg.start));
  return seg.t0 + Math.min(1, (off - seg.start) / seg.chars) * (seg.t1 - seg.t0);
}

function segOffsetAt(seg, now) {
  if (seg.marks) return seg.start + ttsCore.markOffsetAt(seg.marks, now - seg.t0);
  const frac = Math.min(1, Math.max(0, (now - seg.t0) / (seg.t1 - seg.t0 || 1)));
  return Math.min(seg.start + Math.floor(frac * seg.chars), seg.start + seg.chars - 1);
}

// keep ~30 s of already-heard audio, drop the rest so hours of listening
// can't hit the SourceBuffer quota (times don't shift on remove)
function trimStream() {
  const { sb, el } = stream;
  if (!sb || sb.updating || !sb.buffered.length) return;
  const start = sb.buffered.start(0);
  const cut = el.currentTime - 30;
  if (cut - start < 60) return; // trim in ~minute steps, not every pass
  try { sb.remove(start, cut); } catch { /* next pass */ }
  stream.segs = stream.segs.filter((s) => s.t1 > cut);
}

function onStreamTime() {
  if (!player.on) return;
  feedStream(stream.gen);
  if (!player.playing || !stream.segs.length) return;
  const now = stream.el.currentTime;
  const seg = stream.segs.find((s) => now >= s.t0 && now < s.t1) ?? stream.segs[stream.segs.length - 1];
  const off = segOffsetAt(seg, now);

  // pre-roll: the snapped-back sentence before the requested start — hold
  // the page and the bookmark until narration reaches the request
  if (startFloor >= 0) {
    if (off < startFloor) return;
    startFloor = -1;
  }

  const chapterCrossed = seg.ci !== player.chapIdx;
  if (chapterCrossed) {
    player.chapIdx = seg.ci;
    player.chunks = stream.chunksBy.get(seg.ci) ?? player.chunks;
  }
  if (player.chunkIdx !== seg.k) { player.chunkIdx = seg.k; updatePlayerBar(); }
  if (chapterCrossed) setMediaSession();

  if (seg.ci !== state.idx) {
    if (document.visibilityState === "hidden") {
      // screen off: keep position sync truthful without touching the DOM;
      // the visible chapter catches up on the next visibilitychange
      state.idx = seg.ci;
      state.off = off;
      stream.pendingOpen = true;
      savePos();
      return;
    }
    stream.pendingOpen = false;
    openChapter(seg.ci, off).then(() => flush());
    return;
  }
  reportOffset(off);
}

// ⏮/⏭ target `off`: seek inside the buffered timeline when that chunk's audio is
// still there (proportionally within the chunk, as the position mapping does),
// rebuild the stream at `off` otherwise
function streamSeekTo(ci, off) {
  const chunks = stream.chunksBy.get(ci) ?? player.chunks;
  const k = ttsCore.chunkIndexFor(chunks, off);
  const seg = stream.segs.find((s) => s.ci === ci && s.k === k);
  if (seg && stream.el) {
    stream.el.currentTime = segTimeFor(seg, off);
    stream.el.play().catch(() => { /* already playing or blocked; bar shows state */ });
    return;
  }
  player.chunks = chunks;
  streamPlayFrom(ci, off);
}

// The stall watchdog. Measured on device (2026-08-08, iOS 18.7): a lock-screen
// pause/resume cycle can leave the element claiming "playing" with
// currentTime frozen and 90 s buffered — for minutes, surviving further
// pause/play cycles and visibility changes. Ran-dry is not this (it has no
// buffer ahead); pause is not this. Two beats stuck = ~20 s: nudge the
// pipeline with a micro-seek first, rebuild the stream at the narration
// position if the nudge moved nothing.
let watchdog = 0, lastCt = -1, stuckBeats = 0;
function watchdogStart() {
  if (watchdog) return;
  lastCt = -1;
  stuckBeats = 0;
  watchdog = setInterval(() => {
    if (!player.on) { clearInterval(watchdog); watchdog = 0; return; }
    const onStream = !!stream.ms;
    const ct = onStream && stream.el ? stream.el.currentTime : -1;
    const ahead = onStream && stream.sb ? bufferedEnd(stream.sb) - ct : 0;
    if (player.playing && ct >= 0 && !stream.el.paused && Math.abs(ct - lastCt) < 0.05 && ahead > 2) {
      if (++stuckBeats === 1) {
        stream.el.currentTime = ct + 0.01;
        stream.el.play().catch(() => { /* bar shows state */ });
      } else {
        stuckBeats = 0;
        streamPlayFrom(state.idx, state.off);
      }
    } else stuckBeats = 0;
    lastCt = ct;
  }, 10000);
}

// ---------- player bar / MediaSession ----------

function buildPlayerBar() {
  $("#playerbar")?.remove();
  document.body.append(
    el("div", { id: "playerbar", class: "playerbar" },
      el("button", { class: "iconbtn", id: "ppBtn", title: t("player.playPause"), onclick: playerPlayPause }),
      el("button", { class: "iconbtn", id: "backBtn", title: t("player.back"), onclick: () => skipParagraph(-1) }, icon("back")),
      el("button", { class: "iconbtn", id: "fwdBtn", title: t("player.forward"), onclick: () => skipParagraph(1) }, icon("forward")),
      el("select", { id: "voiceSel", title: t("player.voice"), "aria-label": t("player.voice"), onchange: pickVoice },
        ttsCore.VOICES.map((v) => el("option", { value: v, selected: v === ttsVoice() }, t("voice." + v)))),
      el("button", { class: "iconbtn ratebtn", id: "rateBtn", title: t("player.rate", ttsRate()), onclick: cycleRate }, `${ttsRate()}×`),
      el("button", { class: "iconbtn ratebtn", id: "sleepBtn", onclick: cycleSleep }),
      el("div", { class: "player-status", id: "playerStatus" }, ""),
      el("button", { class: "iconbtn", title: t("player.stop"), onclick: closePlayer }, icon("close"))),
  );
  paintSleep();
  updatePlayerBar();
}

function setStatus(status) {
  player.status = status;
  updatePlayerBar();
}

function updatePlayerBar() {
  if (!$("#playerbar")) return;
  $("#ppBtn").replaceChildren(icon(player.playing ? "pause" : "play"));
  let label = "";
  const recorded = recording(player.chapIdx);
  $("#voiceSel").hidden = !!recorded;
  if (player.status === "loading") label = t(recorded ? "ui.loading" : "player.generating");
  else if (player.status === "error") label = t("player.error");
  else if (recorded) label = t("player.recorded");
  else if (player.chunks.length && player.chunkIdx >= 0)
    label = t("player.chunk", player.chunkIdx + 1, player.chunks.length);
  $("#playerStatus").textContent = label;
  paintReturn();
}

// The way back to the voice, shown while it reads out of the reader's sight
export function paintReturn() {
  const away = player.playing && voiceAt?.ci === state.idx && isOffScreen(voiceAt.off);
  if (!away) return void $("#toVoice")?.remove();
  if ($(".jumpnote")) return; // already there, or a notice has the spot
  document.body.append(el("button", {
    id: "toVoice",
    class: "jumpnote",
    onclick: () => { showOffset(voiceAt.off); paintReturn(); },
  }, t("player.return")));
}

// Where both engines (chain, stream) end up: the voice is at
// `off` in the chapter on screen. One place for what the reader does about it —
// move the bookmark, mark the sentence, turn the page — so the engines can
// only differ in HOW they find `off`, not in what they do with it.
function reportOffset(off) {
  // the voice has arrived at (or just past) the skip target: the next skip
  // steps from the real position again
  if (skipPend && player.chapIdx === skipPend.ci && off >= skipPend.off && off < skipPend.off + 400) skipPendClear();
  const from = voiceAt?.ci === player.chapIdx ? voiceAt.off : null;
  voiceAt = { ci: player.chapIdx, off };
  if (off === state.off) {
    // the position did not move, but a (re)started session has no wash yet
    if (!$("#ttsHl")) markSpoken(off);
    return;
  }
  state.off = off;
  updateProgress();
  savePos();
  markSpoken(off);
  followVoice(from, off);
  paintReturn();
}

// A reading always starts on the first character of a sentence — the one
// holding the requested char — whichever engine plays it: seeking to the exact
// character would begin mid-word. The sentence is marked and the bookmark
// moves from its first character on.
//
// A reading opened from the page on screen (🔊, Space) aligns FORWARD: if the
// first visible char sits mid-sentence, the sentence starts above the screen,
// so the reading begins at the next sentence start instead. One-shot.
let alignForward = false;

function sentenceAlign(chunks, off) {
  const forward = alignForward;
  alignForward = false;
  const k = ttsCore.chunkIndexFor(chunks, off);
  const c = chunks[k];
  if (!c) return off;
  const i = Math.max(0, Math.min(off - c.start, c.chars - 1));
  let a = ttsCore.sentenceStartFor(c.text, i);
  if (forward && c.start + a < off) {
    const b = ttsCore.sentenceEndFor(c.text, i);
    if (b < c.chars) a = b;
    else if (chunks[k + 1]) return chunks[k + 1].start;
    else return off;
  }
  while (a < c.chars - 1 && !c.text[a].trim()) a++; // the paragraph indent is not ink
  return c.start + a;
}

// Paint the sentence containing the char the voice is on. Bounds come from
// the chunk's own text via the shared ENDERS/CLOSERS walk, so the mark and
// the audio can never disagree about where a sentence is. A force-split
// run-on sentence has no ender inside its chunk, so its whole chunk-sized
// piece marks — exactly the span being spoken.
function markSpoken(off) {
  const c = player.chunks[ttsCore.chunkIndexFor(player.chunks, off)];
  if (!c) return;
  const i = Math.max(0, Math.min(off - c.start, c.chars - 1));
  let a = ttsCore.sentenceStartFor(c.text, i);
  const b = ttsCore.sentenceEndFor(c.text, i);
  // a paragraph's first sentence begins right after the previous \n — on the
  // 段首 indent, which the rendered paragraph does not hold (data-off starts
  // at ink). Advance to ink so the wash maps onto the trimmed node; a span
  // that is ALL whitespace (the tick between lines) keeps the current mark.
  while (a < b && !c.text[a].trim()) a++;
  if (a >= b) return;
  highlightSentence(c.start + a, c.start + b);
}

function onAudioTime() {
  if (!player.playing || player.chapIdx !== state.idx) return;
  const seg = chunkSeg();
  if (!seg) return;
  const off = segOffsetAt(seg, player.audio.currentTime);
  // pre-roll before the requested start: hold the page and the bookmark
  if (startFloor >= 0) {
    if (off < startFloor) return;
    startFloor = -1;
  }
  reportOffset(off);
}

function setMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({
    title: state.manifest.chapters[player.chapIdx]?.title ?? "",
    artist: state.manifest.title,
    album: "dogear",
  });
  ms.setActionHandler("play", playerPlayPause);
  ms.setActionHandler("pause", playerPlayPause);
  ms.setActionHandler("previoustrack", () => skipParagraph(-1));
  ms.setActionHandler("nexttrack", () => skipParagraph(1));
}

// debug handle for the remote inspector
globalThis.dogearPlayer = { player, stream, useStream };
