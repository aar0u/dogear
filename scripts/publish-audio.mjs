#!/usr/bin/env node
// Attach a human narration to a book that is already in the library.
//
//   uv run scripts/transcribe.py <audio folder> <transcripts> --model <model folder>
//   node scripts/publish-audio.mjs <slug> <audio folder> <transcripts> [--dry-run]
//
// The narration is matched to the book by its words, so the files may be cut
// anywhere, as long as their names begin with the episode number, zero-padded so
// that they sort in reading order. Each chapter gets one
// recording, cut without re-encoding, and the time each of its sentences starts.
// A chapter that an episode is missing from gets none, and the reader synthesizes it.
//
// Per chapter: books/<id>/<audio>.opus and <audio>.json ([[ms, char offset], ...]),
// named in the manifest as the chapter's `audio`. Needs ffmpeg.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { extname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeDav } from "../src/dav.js";
import { sentenceEndFor } from "../public/tts-core.mjs";
import { loadDevVars } from "./publish-book.mjs";

const run = promisify(execFile);
const INK = /[\p{Script=Han}\p{L}\p{N}]/u;

// ---------- matching the two texts ----------

// Index pairs [i, j] with a[i] === b[j], increasing in both: n-grams that occur
// once on each side anchor the match, and the stretches between two anchors are
// matched the same way with shorter ones.
export function matchTexts(a, b, n = 6) {
  const pairs = [];
  const within = (a0, a1, b0, b1, n) => {
    if (n < 1 || a1 - a0 < n || b1 - b0 < n) return;
    let [i, j] = [a0, b0];
    for (const [x, y] of [...increasing(uniqueGrams(a, a0, a1, b, b0, b1, n)), [a1, b1]]) {
      if (x < i || y < j) continue; // inside the run the previous anchor grew into
      let [s, t] = [x, y];
      while (s > i && t > j && a[s - 1] === b[t - 1]) { s--; t--; }
      within(i, s, j, t, n - 1);
      while (s < a1 && t < b1 && a[s] === b[t]) pairs.push([s++, t++]);
      [i, j] = [s, t];
    }
  };
  within(0, a.length, 0, b.length, n);
  return pairs;
}

function uniqueGrams(a, a0, a1, b, b0, b1, n) {
  const once = (s, from, to) => {
    const at = new Map();
    for (let i = from; i + n <= to; i++) {
      const gram = s.slice(i, i + n);
      at.set(gram, at.has(gram) ? -1 : i);
    }
    return at;
  };
  const inA = once(a, a0, a1);
  const out = [];
  for (const [gram, j] of once(b, b0, b1)) {
    const i = inA.get(gram) ?? -1;
    if (i >= 0 && j >= 0) out.push([i, j]);
  }
  return out.sort((p, q) => p[1] - q[1]);
}

// the longest run of pairs (sorted by j) whose i increases too
function increasing(pairs) {
  const tails = [];
  const before = new Array(pairs.length);
  pairs.forEach(([i], k) => {
    let [lo, hi] = [0, tails.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][0] < i) lo = mid + 1;
      else hi = mid;
    }
    before[k] = tails[lo - 1];
    tails[lo] = k;
  });
  const out = [];
  for (let k = tails.at(-1); k !== undefined; k = before[k]) out.push(pairs[k]);
  return out.reverse();
}

// ---------- when each sentence is read ----------

const PAUSE_MS = 600;
const LEAD_MS = 250;

// a time in the pause before a character that comes `gap` after the one before it
const justBefore = (ms, gap) => Math.max(0, Math.round(ms - Math.min(LEAD_MS, gap / 2)));

// texts: the chapters; transcripts: [{ episode, dur, tokens }] in reading order.
// Every sentence with words in it: { ci, off, ink, hits, file, ms }, file and ms
// only when most of it was heard.
export function timeSentences(texts, transcripts) {
  const book = [];
  texts.forEach((text, ci) => {
    for (let at = 0; at < text.length; at++) if (INK.test(text[at])) book.push({ ci, at, ch: text[at].toLowerCase() });
  });
  const heard = [];
  transcripts.forEach(({ tokens }, file) => {
    for (const [ms, token] of tokens) for (const ch of token) if (INK.test(ch)) heard.push({ file, ms, ch: ch.toLowerCase() });
  });
  const inBook = new Map();
  const inAudio = new Set();
  for (const [i, j] of matchTexts(book.map((c) => c.ch).join(""), heard.map((c) => c.ch).join(""))) {
    inBook.set(i, j);
    inAudio.add(j);
  }

  const gapBefore = (j) => (j > 0 && heard[j - 1].file === heard[j].file ? heard[j].ms - heard[j - 1].ms : Infinity);
  const sentences = [];
  let i = 0;
  texts.forEach((text, ci) => {
    for (let s = 0, e; s < text.length; s = e) {
      e = sentenceEndFor(text, s);
      const first = i;
      while (i < book.length && book[i].ci === ci && book[i].at < e) i++;
      if (i === first) continue;
      const hits = [];
      for (let k = first; k < i; k++) if (inBook.has(k)) hits.push(k);
      const sentence = { ci, off: s + text.slice(s, e).search(/\S/), ink: i - first, hits: hits.length };
      if (hits.length * 2 >= sentence.ink) {
        // step back over the misheard characters before the first one that matched
        let j = inBook.get(hits[0]);
        for (let k = hits[0]; k > first && !inAudio.has(j - 1) && gapBefore(j) < PAUSE_MS; k--) j--;
        sentence.file = heard[j].file;
        sentence.ms = justBefore(heard[j].ms, gapBefore(j));
      }
      sentences.push(sentence);
    }
  });
  return { sentences, matched: inAudio.size / heard.length };
}

// ---------- one recording per chapter ----------

const FRAME_MS = 20; // an Opus packet: cuts fall between two of them
const MAX_UNREAD = 300; // characters

// The chapters that lose a long passage where an episode is missing. A passage
// left out between two episodes that are both here is the narrator's own choice.
function missingEpisodes(sentences, transcripts) {
  const chapters = new Set();
  const unread = new Map(); // chapter -> characters, since the last sentence read
  let last;
  for (const s of [...sentences, { file: null }]) {
    if (s.file === undefined) {
      unread.set(s.ci, (unread.get(s.ci) ?? 0) + s.ink);
      continue;
    }
    const episode = transcripts[s.file]?.episode;
    if (!(episode - last <= 1)) for (const [ci, ink] of unread) if (ink > MAX_UNREAD) chapters.add(ci);
    unread.clear();
    last = episode;
  }
  return chapters;
}

// Where a file's own text begins: after the "episode N" it opens with, if it does.
const ANNOUNCEMENT = /^.{0,80}?第[零〇一二两三四五六七八九十百千\d]+[集章]/u;

function openingMs({ tokens }) {
  const said = ANNOUNCEMENT.exec(tokens.slice(0, 100).map(([, token]) => token).join(""))?.[0].length;
  if (!said) return 0;
  let length = 0;
  const k = tokens.findIndex(([, token]) => (length += token.length) > said);
  return k > 0 ? justBefore(tokens[k][0], tokens[k][0] - tokens[k - 1][0]) : 0;
}

// [{ ci, cuts: [{ file, from, to }], marks: [[ms, off], ...] }] for the chapters
// that have all their episodes
export function planChapters(sentences, transcripts) {
  const byChapter = Map.groupBy(sentences, (s) => s.ci);
  const read = sentences.filter((s) => s.file !== undefined);
  const starts = read.filter((s, k) => s.file !== read[k - 1]?.file || s.ci !== read[k - 1].ci);
  const floor = (ms) => ms - (ms % FRAME_MS);
  const cuts = starts.map((s, k) => ({
    ci: s.ci, file: s.file,
    from: floor(starts[k - 1]?.file === s.file ? s.ms : Math.min(s.ms, openingMs(transcripts[s.file]))),
    to: floor(starts[k + 1]?.file === s.file ? starts[k + 1].ms : transcripts[s.file].dur),
  }));
  const cutShort = missingEpisodes(sentences, transcripts);
  const plans = [];
  for (const [ci, cutsHere] of Map.groupBy(cuts, (c) => c.ci)) {
    if (cutShort.has(ci)) continue;
    const begins = new Map();
    let length = 0;
    for (const c of cutsHere) {
      begins.set(c.file, length - c.from);
      length += c.to - c.from;
    }
    // a sentence that was not read shares the time of the next one that was, so
    // a jump to it goes on from there
    let next = length - FRAME_MS;
    const marks = byChapter.get(ci).toReversed().map((s) => {
      if (s.file !== undefined) next = Math.max(0, begins.get(s.file) + s.ms);
      return [next, s.off];
    }).reverse();
    plans.push({ ci, cuts: cutsHere, marks });
  }
  return plans;
}

async function cutAudio(plan, files, parent) {
  const dir = mkdtempSync(join(parent, "chapter-"));
  const ffmpeg = (...args) => run("ffmpeg", ["-v", "error", ...args]);
  const parts = [];
  // cut first, then join: the concat demuxer's own inpoint is off by up to a second
  for (const [k, { file, from, to }] of plan.cuts.entries()) {
    parts.push(`${k}.opus`);
    await ffmpeg("-i", files[file], "-map", "0:a", "-ss", `${from}ms`, "-to", `${to}ms`, "-c", "copy", join(dir, parts[k]));
  }
  const list = join(dir, "parts.txt");
  const out = join(dir, "chapter.opus");
  writeFileSync(list, parts.map((part) => `file ${part}\n`).join(""));
  // bitexact: the same cuts give the same bytes, and so the same name, on every run
  await ffmpeg("-f", "concat", "-i", list, "-c", "copy", "-map_metadata", "-1", "-fflags", "+bitexact", out);
  const bytes = readFileSync(out);
  rmSync(dir, { recursive: true });
  return bytes;
}

// ---------- the command ----------

async function inParallel(limit, items, fn) {
  let next = 0;
  const work = async () => { while (next < items.length) { const k = next++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: limit }, work));
}

async function findBook(dav, slug) {
  for (const { name, isDir } of await dav.list("books")) {
    const manifest = isDir ? await dav.getJson(`books/${name}/manifest.json`) : null;
    if (manifest?.slug === slug) return manifest;
  }
  throw new Error(`no book with the slug ${slug}`);
}

export async function publishAudio(dav, slug, audioDir, textDir, { dryRun = false } = {}) {
  const { id, chapters } = await findBook(dav, slug);
  const texts = [];
  await inParallel(6, chapters, async ({ file }, ci) => {
    const res = await dav.get(`books/${id}/${file}`);
    if (!res.ok) throw new Error(`GET ${file}: ${res.status}`);
    texts[ci] = await res.text();
  });
  const names = readdirSync(textDir).filter((f) => extname(f) === ".json").sort();
  const audio = new Map(readdirSync(audioDir).map((f) => [parse(f).name, join(audioDir, f)]));
  const files = names.map((f) => audio.get(parse(f).name));
  const transcripts = names.map((f) => ({
    ...JSON.parse(readFileSync(join(textDir, f), "utf8")), episode: Number(/\d+/.exec(f)?.[0]),
  }));

  // before the matching, which blocks for so long that open connections die
  const present = new Set((await dav.list(`books/${id}`)).map((e) => e.name));

  const { sentences, matched } = timeSentences(texts, transcripts);
  const plans = planChapters(sentences, transcripts);
  const partial = new Set(sentences.filter((s) => s.file !== undefined).map((s) => s.ci));
  for (const { ci } of plans) partial.delete(ci);
  console.log(`${Math.round(matched * 100)}% of the narration is in the book; ${plans.length} chapters get a recording`);
  if (partial.size) console.log(`an episode is missing, left out: ${[...partial].map((ci) => chapters[ci].title).join(", ")}`);
  if (matched < 0.6) throw new Error("this narration reads another text");
  if (dryRun) return { plans, sentences };

  const recordings = new Map();
  const dir = mkdtempSync(join(tmpdir(), "dogear-audio-"));
  try {
    await inParallel(Math.min(4, availableParallelism()), plans, async (plan) => {
      const bytes = await cutAudio(plan, files, dir);
      const marks = JSON.stringify(plan.marks);
      const name = `narration-${createHash("sha256").update(bytes).update(marks).digest("hex").slice(0, 16)}`;
      if (!present.has(`${name}.json`)) {
        await dav.put(`books/${id}/${name}.opus`, bytes, "audio/ogg");
        await dav.put(`books/${id}/${name}.json`, marks, "application/json");
      }
      recordings.set(plan.ci, name);
      if (recordings.size % 25 === 0) console.log(`uploaded ${recordings.size}/${plans.length}`);
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
  // read again: the book may have been renamed or given a cover meanwhile
  const manifest = await dav.getJson(`books/${id}/manifest.json`);
  manifest.chapters.forEach((c, ci) => { c.audio = recordings.get(ci); });
  await dav.putJson(`books/${id}/manifest.json`, manifest);
  const current = new Set(recordings.values());
  for (const name of present)
    if (name.startsWith("narration-") && !current.has(parse(name).name)) await dav.remove(`books/${id}/${name}`);
  return { plans, sentences };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadDevVars();
  const dryRun = process.argv.includes("--dry-run");
  const [slug, audioDir, textDir] = process.argv.slice(2).filter((a) => a !== "--dry-run");
  if (!textDir) {
    console.error("usage: publish-audio.mjs <slug> <audio folder> <transcripts> [--dry-run]");
    process.exit(2);
  }
  await publishAudio(makeDav(process.env), slug, audioDir, textDir, { dryRun });
}
