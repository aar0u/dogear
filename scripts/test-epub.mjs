// parseEpub on a small synthetic EPUB: titles from the NCX, contents page and cover
// skipped, heading line replaced by the TOC title, entities decoded, indent kept.
import assert from "node:assert/strict";
import { strToU8, unzipSync, zipSync } from "fflate";
import { decodeEntities, parseEpub } from "../public/epub-core.mjs";
import { parseBook } from "../public/import-core.mjs";
import { buildManifest, piecesToEntries } from "../public/split-core.mjs";

const page = (body) => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>\n${body}\n</body></html>`;
const epub = zipSync({
  "META-INF/container.xml": strToU8(`<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
  "OEBPS/content.opf": strToU8(`<package><metadata xmlns:dc="x"><dc:title>测试&amp;书</dc:title><dc:creator>某人</dc:creator><meta name="cover" content="img"/></metadata>
    <manifest>
      <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
      <item id="cover" href="cover.html" media-type="application/xhtml+xml"/>
      <item id="toc" href="book-toc.html" media-type="application/xhtml+xml"/>
      <item id="c1" href="text/c1.html" media-type="application/xhtml+xml"/>
      <item id="c2" href="text/c2.html" media-type="application/xhtml+xml"/>
      <item id="c3" href="text/c3.html" media-type="application/xhtml+xml"/>
      <item id="css" href="a.css" media-type="text/css"/>
      <item id="img" href="cover.jpg" media-type="image/jpeg"/>
    </manifest>
    <spine toc="ncx"><itemref idref="cover" linear="no"/><itemref idref="toc"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine></package>`),
  "OEBPS/toc.ncx": strToU8(`<ncx><navMap>
    <navPoint><navLabel><text>第一章 开始</text></navLabel><content src="text/c1.html"/></navPoint>
    <navPoint><navLabel><text>第二章 继续</text></navLabel><content src="text/c2.html#a"/></navPoint>
  </navMap></ncx>`),
  "OEBPS/a.css": strToU8(`/* x */ .thin { font-weight: normal } span.hei, .hei2 { color: red; font-weight: bold }`),
  "OEBPS/cover.jpg": strToU8("image bytes"),
  "OEBPS/cover.html": strToU8(page(`<img src="cover.jpg"/>`)),
  "OEBPS/book-toc.html": strToU8(page(`<h2>目录</h2>` + Array.from({ length: 12 }, (_, i) => `<p><a href="text/c1.html">章${i}</a></p>`).join(""))),
  "OEBPS/text/c1.html": strToU8(page(`<h2 id="title">第一章　开始</h2>\n<p class="a">　　他说：&ldquo;你好&rdquo;。&amp;</p>\n<p>第二段<br/>换行</p>`)),
  "OEBPS/text/c2.html": strToU8(page(`<p>没有标题的章节正文。</p>`)),
  "OEBPS/text/c3.html": strToU8(page(`<h2>只有标题</h2>`)),
});

const book = parseEpub(unzipSync(epub));

assert.equal(book.title, "测试&书");
assert.equal(book.author, "某人");
assert.deepEqual(book.cover, strToU8("image bytes"));
assert.equal(book.chapters.length, 2, "cover, contents page and the heading-only page are skipped");

const [c1, c2] = book.chapters;
assert.equal(c1.title, "第一章　开始", "TOC title wins, spaced like TXT headings");
assert.equal(c1.body.split("\n")[0], c1.title, "first line of body is the title");
assert.deepEqual(c1.body.split("\n").slice(1), ["　　他说：“你好”。&", "第二段", "换行"]);
assert.equal(c2.title, "第二章　继续", "fragment in the NCX src still maps to the file");
assert.equal(c2.body, "第二章　继续\n没有标题的章节正文。");

// every heading that opens a page is its title, none of them a paragraph
{
  const files = unzipSync(epub);
  const first = (html) => {
    files["OEBPS/text/c1.html"] = strToU8(page(html + "<p>正文</p><h3>小节</h3>"));
    return parseEpub(files).chapters[0];
  };
  assert.deepEqual(first(`<div><img src="top.png"/></div><h2><span>第一章</span><br/>　开 始</h2>`),
    { title: "第一章　开始", body: "第一章　开始\n正文\n小节" });
  assert.equal(first("<p><b>第一章 开始</b></p>").body, "第一章　开始\n正文\n小节", "a title that is not a heading");
  assert.deepEqual(first("<h1>第一卷 天都</h1><h1>第一章 开始</h1>"),
    { title: "第一卷　天都 第一章 开始", body: "第一卷　天都 第一章 开始\n正文\n小节" });

  // a volume title on a page of its own opens the next chapter the same way
  files["OEBPS/text/c1.html"] = strToU8(page("<h1>第一章 开始</h1>"));
  assert.deepEqual(parseEpub(files).chapters,
    [{ title: "第一章　开始 第二章 继续", body: "第一章　开始 第二章 继续\n没有标题的章节正文。" }]);
}

// bold runs leave the text and come back as offsets into the stored body
{
  const files = unzipSync(epub);
  files["OEBPS/text/c2.html"] = strToU8(page(
    `<p>　　甲<span class="x hei">乙&amp;<b>丙</b><br/>丁</span>戊<span class="thin">己</span></p>` +
    `<div class="hei2"><p>庚</p><p> </p><p>辛</p></div><p>壬<strong> </strong><sup>[1]</sup></p>`));
  const [plain, entry] = piecesToEntries(parseEpub(files).chapters);
  assert.equal(entry.body, "第二章　继续\n　　甲乙&丙\n丁戊己\n庚\n辛\n壬 [1]\n");
  assert.equal(entry.format.bold.map(([a, b]) => entry.body.slice(a, b)).join("|"), "乙&|丙|丁|庚|辛");
  assert.equal(entry.chars, entry.body.length);
  const saved = JSON.parse(JSON.stringify(buildManifest({ id: "b1", slug: "s", title: "t", entries: [plain, entry] })));
  assert.deepEqual(saved.chapters[1].bold, entry.format.bold);
  assert.ok(!("bold" in saved.chapters[0]), "a chapter without bold says nothing about it");
}

// alignment, scene breaks and pictures leave the text the same way
{
  const files = unzipSync(epub);
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, ...Array(12).fill(0), 0, 0, 1, 44, 0, 0, 0, 200]);
  for (const name of ["map", "top", "part", "icon"]) files[`OEBPS/images/${name}.png`] = png;
  files["OEBPS/a.css"] = strToU8(".mid { text-align: center } p.end { text-align: right } h2.end { text-align: center }");
  const img = (name) => `<img src="../images/${name}.png" alt=""/>`;
  files["OEBPS/text/c1.html"] = strToU8(page(`<div>${img("part")}</div>`));
  files["OEBPS/text/c2.html"] = strToU8(page(
    `${img("top")}<h2>二</h2><p>&nbsp;</p><p>甲</p><p><br class="x"/></p><p> </p><div class="mid"><p>　乙</p><p style="text-align:left">丙</p></div>` +
    `<div>${img("map")}<p class="end">丁<br class="x"/>戊${img("icon")}</p></div><p>己</p><p>庚</p><p>辛</p><p></p>`));
  files["OEBPS/text/c3.html"] = strToU8(page(`${img("top")}<h2>三</h2><p>正文</p>`));
  const read = () => {
    const { chapters, images } = parseEpub(files);
    return { images, entry: piecesToEntries(chapters)[0] };
  };
  const { images, entry: { body, format } } = read();
  assert.equal(body, "第二章　继续\n甲\n乙\n丙\n丁\n戊\n己\n庚\n辛\n");
  const at = (c) => body.indexOf(c);
  assert.deepEqual(format, {
    align: [[at("乙"), "center"], [at("丁"), "right"], [at("戊"), "right"]],
    gaps: [at("乙")],
    images: [[at("甲"), "image-0001.jpg", 300, 200], [at("丁"), "image-0002.jpg", 300, 200]],
  });
  assert.equal(images.length, 2, "a picture shown twice or inside a sentence is left out");

  files["OEBPS/text/c2.html"] = strToU8(page(`<p>甲</p>${"<p>&nbsp;</p><p>乙</p>".repeat(40)}`));
  assert.ok(!read().entry.format.gaps, "empty paragraphs between all the others are spacing");
}

assert.equal(decodeEntities("&#x4e2d;&#25991;&nbsp;&unknown;"), "中文 &unknown;");

// The browser uploader parses both EPUB and TXT through parseBook.
const viaEpub = parseBook({ name: "测试.epub", bytes: epub, unzipSync });
assert.deepEqual([viaEpub.title, viaEpub.author, viaEpub.pieces.length], ["测试&书", "某人", 2]);
const txt = "第一章 开始\n正文一\n第二章 继续\n正文二\n第三章 结束\n正文三\n";
const viaTxt = parseBook({ name: "我的书.txt", bytes: strToU8(txt), unzipSync });
assert.deepEqual([viaTxt.title, viaTxt.pieces.length, viaTxt.headingCount], ["我的书", 3, 3]);
const joinedLines = [
  "第一卷 第二十四章 猛将牵马",
  "第二十五章在这里被提到了。",
  "第一卷 第二十五章 都虞候　　郭绍等随大军继续班师回朝。",
  "第一卷 第二十六章 母仪天下　　“回朝了！”",
  "第二十七章　　出发！",
  "正文四",
];
const joined = parseBook({ name: "x.txt", bytes: strToU8(joinedLines.join("\r\n")), unzipSync });
assert.deepEqual(joined.pieces.map((p) => p.title), [
  "第一卷　第二十四章 猛将牵马", "第一卷　第二十五章 都虞候",
  "第一卷　第二十六章 母仪天下", "第二十七章　出发！",
]);
assert.deepEqual(joined.pieces.map(({ title, body }) => {
  const [heading, ...paragraphs] = body.trimEnd().split(/\r?\n/);
  assert.equal(heading, title);
  return paragraphs;
}), [[joinedLines[1]], ["　　郭绍等随大军继续班师回朝。"], ["　　“回朝了！”"], ["正文四"]]);
assert.equal(parseBook({ name: "x.txt", bytes: strToU8("没有章节标题的文字\n"), unzipSync }).headingCount, 0);
assert.throws(() => parseEpub({}), /not an EPUB/);
console.log("test-epub ok");
