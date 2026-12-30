// EPUB -> chapters, as pure functions over the unzipped archive ({path: Uint8Array}).
// No I/O and no DOM, so the publish script (node) and the browser uploader share
// it; the caller supplies the unzip step (fflate's unzipSync).
//
// Each chapter comes back as { title, body } where the first line of body IS the
// title, the same contract split-core.mjs gives TXT chapters (the reader shows
// that line as the heading and skips it as a paragraph). Formatting is written
// into the body as split-core's marks.

import {
  BOLD_OFF, BOLD_ON, CENTER, GAP, IMAGE, RIGHT, spaceHeading, spaceHeadingLine,
} from "./split-core.mjs";

const decoder = new TextDecoder("utf-8");

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeEntities(m[1] ?? m[2]) : null;
};

const stripTags = (s) => decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

// "OEBPS/text" + "../images/a.jpg" -> "OEBPS/images/a.jpg"
function resolvePath(baseDir, href) {
  const out = baseDir ? baseDir.split("/") : [];
  for (const part of decodeURIComponent(href.split("#")[0]).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

const dirOf = (path) => path.split("/").slice(0, -1).join("/");

const readText = (files, path) => (files[path] ? decoder.decode(files[path]) : null);

const LEFT = "\ufdd6"; // the default; only used in here, to end CENTER or RIGHT
const ALIGN = { center: CENTER, right: RIGHT, end: RIGHT, left: LEFT, start: LEFT, justify: LEFT };

const readRules = (css) => ({
  bold: /font-weight\s*:\s*(?:bold|[6-9]00)/i.test(css),
  align: ALIGN[css.match(/text-align\s*:\s*(\w+)/i)?.[1].toLowerCase()],
});

// Selector -> { bold, align }. Only plain ".name" and "tag.name" selectors count,
// which is what book converters write.
function readStyles(css) {
  const styles = new Map();
  for (const [, selectors, rules] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const { bold, align } = readRules(rules);
    if (!bold && !align) continue;
    for (const s of selectors.split(",").map((x) => x.trim()).filter((x) => /^[\w-]*\.[\w-]+$/.test(x))) {
      const before = styles.get(s);
      styles.set(s, { bold: bold || before?.bold, align: align ?? before?.align });
    }
  }
  return styles;
}

function styleOf(tag, name, styles) {
  const rules = [readRules(attr(tag, "style") ?? "")];
  for (const c of (attr(tag, "class") ?? "").split(/\s+/)) rules.push(styles.get(`${name}.${c}`), styles.get(`.${c}`));
  return {
    bold: name === "b" || name === "strong" || rules.some((r) => r?.bold),
    align: rules.find((r) => r?.align)?.align
      ?? (name === "center" ? CENTER : ALIGN[attr(tag, "align")?.toLowerCase()]),
  };
}

// Puts BOLD_ON … BOLD_OFF inside the elements that show bold, and CENTER, RIGHT
// or LEFT where the alignment changes
function markStyles(html, styles) {
  const open = []; // { name, bold, outer: the alignment around it, when it sets its own }
  let align = LEFT;
  return html.replace(/<(\/?)([a-z][\w:-]*)([^>]*)>/gi, (tag, close, name, rest) => {
    if (rest.endsWith("/")) return tag;
    name = name.toLowerCase();
    if (!close) {
      const own = styleOf(tag, name, styles);
      open.push({ name, bold: own.bold, outer: own.align && align });
      align = own.align ?? align;
      return tag + (own.align ?? "") + (own.bold ? BOLD_ON : "");
    }
    const at = open.findLastIndex((e) => e.name === name);
    if (at < 0) return tag;
    // whatever was left open inside it (a bare <br>) ends with it
    const ended = open.splice(at);
    const outer = ended.find((e) => e.outer)?.outer;
    align = outer ?? align;
    return ended.filter((e) => e.bold).map(() => BOLD_OFF).join("") + (outer ?? "") + tag;
  });
}

// [width, height] of a JPEG or PNG, null for anything else
function imageSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) return [view.getUint32(16), view.getUint32(20)];
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  // the size is in the frame header: a C0-CF segment, except the three that are tables
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; at += 2 + view.getUint16(at + 2)) {
    const type = bytes[at + 1];
    if (type >= 0xc0 && type <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(type))
      return [view.getUint16(at + 7), view.getUint16(at + 5)];
  }
  return null;
}

const bare = (s) => s.replace(/[\s\ufdd0-\ufdd6]/g, "");
const isText = (line) => line[0] !== GAP && line[0] !== IMAGE;
const EMPTY_P = /<p\b[^>]*>(?:\s|&nbsp;|&#160;|&#xa0;|<br\b[^>]*>|<\/?span\b[^>]*>)*<\/p>/gi;
const HEADING = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i;

// Cuts the h1-h3 that open a page out of it. There are several when a volume
// title stands above its first chapter.
function takeHeadings(html) {
  const headings = [];
  for (let m; (m = html.match(HEADING)) && !stripTags(html.slice(0, m.index));) {
    headings.push(stripTags(m[2].replace(/<br\b[^>]*>/gi, " ")));
    html = html.slice(0, m.index) + html.slice(m.index + m[0].length);
  }
  return { headings, rest: html };
}

// One chapter page -> { headings, lines, links }: headings are the titles that open the
// page, lines the visible paragraphs below them, one per line (a paragraph's own
// full-width indent is kept). Each line closes its own bold runs. An empty
// paragraph is a GAP line, and a picture with no text beside it is IMAGE + its
// path; one inside a sentence is a glyph or an icon, and is left out.
function pageToLines(html, styles, dir) {
  const page = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  const { headings, rest: body } = takeHeadings(page);
  const links = (body.match(/<a\b/gi) ?? []).length;
  let bold = 0;
  let align = LEFT;
  const styleLine = (line) => {
    let text = "";
    let own; // the alignment where the line's first character stands
    for (const part of line.split(/([\ufdd0-\ufdd3\ufdd6])/)) {
      if (part === BOLD_ON) bold++;
      else if (part === BOLD_OFF) bold--;
      else if (part === CENTER || part === RIGHT || part === LEFT) align = part;
      else if (part.trim()) {
        own ??= align;
        text += bold ? BOLD_ON + part + BOLD_OFF : part;
      } else text += part;
    }
    if (!own) return "";
    return own === LEFT ? text.replace(/^ +| +$/g, "") : own + text.trim();
  };
  const lines = decodeEntities(
    markStyles(body.replace(EMPTY_P, `<p>${GAP}</p>`), styles)
      .replace(/[ \t\r\n\f]+/g, " ") // source indentation is not content; \s would also eat the U+3000 paragraph indent
      .replace(/<(?:img|image)\b[^>]*>/gi, (tag) =>
        IMAGE + resolvePath(dir, attr(tag, "src") ?? attr(tag, "href") ?? "") + IMAGE)
      .replace(/<br\b[^>]*>/gi, "\n")
      .replace(/<\/?(p|div|h[1-6]|li|dt|dd|tr|blockquote|section|center)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .flatMap((l) => {
      if (l.trim() === GAP) return [GAP];
      const pictures = [];
      const text = styleLine(l.replace(/\ufdd5(.*?)\ufdd5/g, (_, path) => (pictures.push(IMAGE + path), "")));
      return text ? [text] : pictures;
    });
  return { headings, lines, links };
}

// One GAP at most between two lines, and none at either end
const tidyGaps = (lines) => lines.filter((l, i) =>
  l !== GAP || ((lines[i + 1] ?? GAP) !== GAP && lines.slice(0, i).some((before) => before !== GAP)));

// href-path -> chapter title, from the NCX or the EPUB 3 nav document
function readToc(files, items, opfDir) {
  const titles = new Map();
  const add = (dir, href, label) => {
    const key = resolvePath(dir, href);
    const title = stripTags(label);
    if (title && !titles.has(key)) titles.set(key, title);
  };
  const ncx = items.find((i) => i.type === "application/x-dtbncx+xml");
  const ncxText = ncx && readText(files, resolvePath(opfDir, ncx.href));
  if (ncxText) {
    const re = /<navLabel[^>]*>\s*<text[^>]*>([\s\S]*?)<\/text>\s*<\/navLabel>\s*<content[^>]*\bsrc\s*=\s*"([^"]*)"/gi;
    for (const m of ncxText.matchAll(re)) add(opfDir, m[2], m[1]);
  }
  if (!titles.size) {
    const nav = items.find((i) => /\bnav\b/.test(i.properties ?? ""));
    const navText = nav && readText(files, resolvePath(opfDir, nav.href));
    if (navText) {
      const navDir = dirOf(resolvePath(opfDir, nav.href));
      for (const m of navText.matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) add(navDir, m[1], m[2]);
    }
  }
  return titles;
}

// Two rules that only the whole book can tell: a picture shown more than once is
// decoration, and empty paragraphs between nearly all the others are spacing, not
// scene breaks. Drops both from the pages' lines, puts the stored file and size in
// the IMAGE lines that stay, and returns those pictures as [{ file, bytes }].
function applyBookRules(pages, files, coverPath) {
  const shown = new Map(); // IMAGE line -> times
  let texts = 0;
  let gaps = 0;
  for (const line of pages.flatMap((p) => p.lines)) {
    if (line === GAP) gaps++;
    else if (isText(line)) texts++;
    else shown.set(line, (shown.get(line) ?? 0) + 1);
  }
  const images = [];
  const settle = (line) => {
    if (isText(line)) return [line];
    if (line === GAP) return gaps * 2 < texts ? [line] : [];
    const path = line.slice(1);
    const size = shown.get(line) === 1 && path !== coverPath && files[path] && imageSize(files[path]);
    if (!size) return [];
    const file = `image-${String(images.length + 1).padStart(4, "0")}.jpg`;
    images.push({ file, bytes: files[path] });
    return [`${IMAGE}${file} ${size.join(" ")}`];
  };
  for (const page of pages) page.lines = page.lines.flatMap(settle);
  return images;
}

export function parseEpub(files) {
  const container = readText(files, "META-INF/container.xml");
  const opfPath = container && attr(container.match(/<rootfile\b[^>]*>/i)?.[0] ?? "", "full-path");
  const opf = opfPath && readText(files, opfPath);
  if (!opf) throw new Error("not an EPUB: no package document");
  const opfDir = dirOf(opfPath);

  const items = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => ({
    id: attr(m[0], "id"), href: attr(m[0], "href"), type: attr(m[0], "media-type"), properties: attr(m[0], "properties"),
  }));
  const byId = new Map(items.map((i) => [i.id, i]));
  const spine = [...opf.matchAll(/<itemref\b[^>]*>/gi)]
    .map((m) => ({ item: byId.get(attr(m[0], "idref")), linear: attr(m[0], "linear") }))
    .filter((s) => s.item && s.linear !== "no" && /x?html/.test(s.item.type ?? ""));

  const meta = (tag) => {
    const m = opf.match(new RegExp(`<dc:${tag}\\b[^>]*>([\\s\\S]*?)</dc:${tag}>`, "i"));
    return m ? stripTags(m[1]) : "";
  };
  // EPUB 3 marks the cover image in the manifest, EPUB 2 names its id in a <meta>
  const coverId = attr(opf.match(/<meta\b[^>]*\bname\s*=\s*["']cover["'][^>]*>/i)?.[0] ?? "", "content");
  const coverItem = items.find((i) => /\bcover-image\b/.test(i.properties ?? "")) ?? byId.get(coverId);
  const coverPath = /^image\//.test(coverItem?.type ?? "") ? resolvePath(opfDir, coverItem.href) : null;
  const cover = files[coverPath] ?? null;
  const toc = readToc(files, items, opfDir);

  const styles = readStyles(items.filter((i) => i.type === "text/css")
    .map((i) => readText(files, resolvePath(opfDir, i.href)) ?? "").join("\n"));

  const pages = [];
  for (const { item } of spine) {
    const path = resolvePath(opfDir, item.href);
    const html = readText(files, path);
    if (!html) continue;
    const { headings, lines, links } = pageToLines(html, styles, dirOf(path));
    // a contents page: many links, little text around each
    if (links >= 10 && lines.join("").length / links < 80) continue;
    pages.push({ path, headings, lines });
  }
  const images = applyBookRules(pages, files, coverPath);

  const chapters = [];
  const titles = []; // of the pages since the last chapter, and their pictures
  const pictures = [];
  for (const { path, headings, lines } of pages) {
    const first = lines.findIndex(isText);
    if (headings.length || first >= 0) {
      // the contents list links a page to only one of its headings
      const pageTitle = headings.length > 1 ? headings.join(" ")
        : toc.get(path) ?? headings[0] ?? `第 ${chapters.length + 1} 章`;
      titles.push(pageTitle);
      // books converted from MOBI write the title as a bold paragraph, not a heading
      if (first >= 0 && bare(lines[first]) === bare(pageTitle)) lines.splice(first, 1);
    }
    if (!lines.some(isText)) { // a volume's own page or a picture's: it opens the next chapter
      pictures.push(...lines.filter((l) => l !== GAP));
      continue;
    }
    const title = titles.splice(0).join(" ");
    const body = [title, ...pictures.splice(0), ...tidyGaps(lines)].join("\n");
    chapters.push({ title: spaceHeading(title), body: spaceHeadingLine(body) });
  }
  if (pictures.length && chapters.length) chapters.at(-1).body += "\n" + pictures.join("\n");
  return { title: meta("title"), author: meta("creator"), cover, images, chapters };
}
