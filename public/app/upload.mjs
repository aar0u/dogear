// Manage books: upload, replace, edit, delete, set a cover.
//
// The browser does the slow parts: it reads the file, splits it into chapters,
// and PUTs them one request each (4 at a time) to /api/upload, the manifest
// LAST — until the manifest is there the shelf cannot see the book. A WebDAV
// write takes seconds, so a long book takes minutes and the page must stay
// open; that is said on screen and the browser asks before closing it.
// An interrupted upload leaves a folder with no manifest. The next upload
// first asks the server to clear such leftovers, and a failed run drops its
// own folder before starting over — clearing is simpler than resuming.

import { t } from "/i18n.js";
import { coverInto } from "./cover.mjs";
import { $, el, formDialog, showScreen } from "./ui.mjs";

let uploading = false;
let pendingBook = null; // parsed, waiting for the reader to press start
let failedUploadId = null;

export function openUpload() {
  showScreen("uploadScreen");
  pendingBook = null;
  $("#upFile").value = "";
  $("#upFile").disabled = false;
  $("#upForm").hidden = true;
  $("#upRun").hidden = true;
  $("#upMsg").textContent = "";
  $("#upStart").textContent = t("up.start");
  $("#upReplaceRow").hidden = true;
  renderUpBooks();
}

// The books on the shelf, each with its actions (from the shelf this device last
// saw). Deleting is two presses: the first asks, the second does it.
const knownBooks = () => {
  try { return JSON.parse(localStorage.getItem("dogear_books")) ?? []; } catch { return []; }
};

function renderUpBooks() {
  const books = knownBooks();
  $("#upBooks").replaceChildren(...books.map((b) => {
    const btn = el("button", { class: "quiet" }, t("up.delete"));
    let armed = 0;
    btn.onclick = async () => {
      if (!armed) {
        armed = setTimeout(() => {
          armed = 0;
          btn.classList.remove("armed");
          btn.textContent = t("up.delete");
        }, 4000);
        btn.classList.add("armed");
        btn.textContent = t("up.confirmDelete");
        return;
      }
      clearTimeout(armed);
      btn.disabled = true;
      btn.textContent = t("up.deleting");
      try {
        await deleteBookOnServer(b.id);
        $("#upMsg").textContent = "";
      } catch (err) {
        $("#upMsg").textContent = t("up.deleteFail", err.message);
      }
      renderUpBooks();
    };
    return el("li", {}, coverInto(el("div"), b),
      el("div", {},
        el("span", { class: "book-title", title: b.title }, b.title),
        el("span", { class: "book-meta" }, t("lib.meta", b.chapters, b.totalChars))),
      el("div", { class: "up-actions" },
        el("button", { class: "quiet", onclick: () => editBook(b) }, t("up.edit")), btn));
  }));
}

// Title, author and cover of a published book, without uploading its chapters
// again. A new cover comes from an image or from the one inside an EPUB; it is
// only previewed until the form is saved.
function editBook(b) {
  let jpeg = null; // promise of the new cover, so saving waits for a slow EPUB
  const cover = coverInto(el("div"), b, "eager");
  const pickError = el("p", { class: "form-error small", role: "alert" });
  const input = el("input", { type: "file", accept: "image/*,.epub,application/epub+zip" });
  const pick = el("button", { class: "quiet", type: "button", onclick: () => input.click() }, t("up.cover"));
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    const before = jpeg;
    pick.disabled = true;
    pick.textContent = t("up.parsing");
    pickError.textContent = "";
    try {
      jpeg = coverFromFile(file);
      const url = URL.createObjectURL(await jpeg);
      coverInto(cover, b, "eager", url);
      $("img", cover).addEventListener("load", () => URL.revokeObjectURL(url));
    } catch (err) {
      jpeg = before;
      pickError.textContent = err.message;
    }
    input.value = ""; // the same file can be picked again
    pick.disabled = false;
    pick.textContent = t("up.cover");
  };
  formDialog({
    title: t("up.editTitle"),
    aside: [cover, pick, pickError],
    fields: [
      { label: t("up.titleLabel"), value: b.title, required: true, maxlength: 200 },
      { label: t("up.authorLabel"), value: b.author ?? "", maxlength: 100 },
    ],
    extra: b.source ? sourceLink(b) : null,
    onsubmit: async (title, author) => {
      const image = await jpeg;
      if (image) {
        await uploadCover(b.id, image).catch((err) => { throw new Error(t("up.editFail", err.message)); });
        jpeg = null; // a retry after a failed rename need not send it again
        renderUpBooks();
      }
      if (title === b.title && author === (b.author ?? "")) return;
      const res = await fetch(`/api/books/${encodeURIComponent(b.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, author }),
      }).catch((err) => ({ ok: false, status: err.message }));
      if (!res.ok) throw new Error(t("up.editFail", res.status));
      try {
        localStorage.setItem("dogear_books",
          JSON.stringify(knownBooks().map((k) => (k.id === b.id ? { ...k, title, author: author || undefined } : k))));
      } catch { /* full: the next shelf load corrects it */ }
      renderUpBooks();
    },
  });
}

function sourceLink(b) {
  const ext = b.source.split(".").pop();
  return el("p", { class: "small" }, el("a", {
    class: "linklike", href: `/books/${encodeURIComponent(b.id)}/${b.source}`, download: `${b.title}.${ext}`,
  }, t("up.source", ext.toUpperCase())));
}

async function coverFromFile(file) {
  const image = /\.epub$/i.test(file.name) ? (await readBook(file)).cover : file;
  if (!image) throw new Error(t("up.noCover"));
  return coverJpeg(image);
}

const coverJpeg = (image) => toJpeg(image, 800, 1200);

// `image` is a file or bytes from an EPUB, in any format this browser can draw.
async function toJpeg(image, maxWidth, maxHeight) {
  const bitmap = await createImageBitmap(new Blob([image])).catch(() => { throw new Error(t("up.badCover")); });
  const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
  const canvas = el("canvas", { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
}

async function uploadCover(id, jpeg) {
  await upPut(`/api/upload/${encodeURIComponent(id)}/cover.jpg`, jpeg, "image/jpeg");
  // covers are cached for a day: a new URL shows this device its change at once
  try { localStorage.setItem(`dogear_cover_${id}`, Date.now()); } catch { /* the cache expires on its own */ }
}

async function deleteBookOnServer(id) {
  const res = await fetch(`/api/books/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  try {
    localStorage.setItem("dogear_books", JSON.stringify(knownBooks().filter((b) => b.id !== id)));
    localStorage.removeItem(`dogear_prog_${id}`);
    localStorage.removeItem(`dogear_cover_${id}`);
    const recent = JSON.parse(localStorage.getItem("dogear_uploaded")) ?? [];
    localStorage.setItem("dogear_uploaded", JSON.stringify(recent.filter((b) => b.id !== id)));
  } catch { /* private mode or full: the next shelf load corrects it */ }
}

// "Replace which book?": the reader picks from the shelf, so a title that differs
// a little (a file renamed, a "(精校版)" suffix) can still replace its old
// version. The list starts on the book whose title matches best, so the usual
// case needs no choice; touching the list stops it following the title field.
let replaceTouched = false;

function fillReplaceOptions(title) {
  const books = knownBooks();
  const sel = $("#upReplace");
  sel.replaceChildren(
    el("option", { value: "" }, t("up.replaceNone")),
    ...books.map((b) => el("option", { value: b.id }, t("up.replaceOption", b.title, b.chapters))));
  const norm = (s) => s.replace(/[\s（）()【】[\]《》]/g, "").toLowerCase();
  const want = norm(title);
  const similar = (b) => {
    const have = norm(b.title);
    return want.length >= 2 && have.length >= 2 && (have.includes(want) || want.includes(have));
  };
  sel.value = (books.find((b) => norm(b.title) === want) ?? books.find(similar))?.id ?? "";
  $("#upReplaceRow").hidden = !books.length;
}

async function readBook(file) {
  const [{ parseBook }, { unzipSync }] = await Promise.all([
    import("/import-core.mjs"), import("/vendor/fflate.js"),
  ]);
  return parseBook({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), unzipSync });
}

async function onUploadFile(e) {
  const file = e.target.files[0];
  if (!file || uploading) return;
  $("#upForm").hidden = true;
  $("#upMsg").textContent = t("up.parsing");
  try {
    const book = await readBook(file);
    if (!book.pieces.length) throw new Error(t("up.noChapters"));
    pendingBook = { ...book, file };
    failedUploadId = null;
    $("#upTitle").value = book.title;
    $("#upAuthor").value = book.author ?? "";
    const chars = book.pieces.reduce((n, p) => n + p.body.length, 0);
    $("#upSummary").textContent = [
      t("up.summary", book.pieces.length, chars),
      book.headingCount < 3 ? t("up.noHeadings") : "",
    ].filter(Boolean).join(" ");
    replaceTouched = false;
    fillReplaceOptions(book.title);
    $("#upMsg").textContent = "";
    $("#upForm").hidden = false;
  } catch (err) {
    $("#upMsg").textContent = t("up.parseFail", err.message);
  }
}

// A server on another isolate may still serve a shelf from before the upload
// (a 20 s cache), which would make a just-finished book vanish. Keep it for 2 minutes.
export function withRecentUploads(books) {
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem("dogear_uploaded")) ?? []; } catch { /* ignore */ }
  recent = recent.filter((b) => Date.now() - b.at < 120_000);
  try { localStorage.setItem("dogear_uploaded", JSON.stringify(recent)); } catch { /* full */ }
  return [...books, ...recent.filter((r) => !books.some((b) => b.id === r.id)).map(({ at, ...b }) => b)];
}

// one PUT, retried on a network error, 429 or 5xx
async function upPut(url, body, type) {
  let lastErr = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    try {
      const res = await fetch(url, { method: "PUT", headers: { "content-type": type }, body });
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break; // a client error will not fix itself
    } catch (err) {
      lastErr = err?.message ?? String(err);
    }
  }
  throw new Error(lastErr);
}

// Stops at the first failure, once the calls already running are over
async function fourAtATime(items, fn) {
  let next = 0;
  let error = null;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (!error && next < items.length) {
      try { await fn(items[next++]); } catch (err) { error ??= err; }
    }
  }));
  if (error) throw error;
}

const warnLeave = (e) => { e.preventDefault(); e.returnValue = ""; };

async function startUpload() {
  if (uploading || !pendingBook) return;
  uploading = true;
  const book = pendingBook;
  const title = $("#upTitle").value.trim() || book.title;
  const author = $("#upAuthor").value.trim();
  $("#upFile").disabled = true;
  $("#upForm").hidden = true;
  $("#upMsg").textContent = "";
  $("#upMsg").classList.remove("updone");
  $("#upRun").hidden = false;
  $("#upFill").style.width = "0%";
  $("#upStatus").textContent = t("up.preparing");
  addEventListener("beforeunload", warnLeave);
  let wake = null;
  try { wake = await navigator.wakeLock?.request("screen"); } catch { /* denied: the warning still stands */ }
  try {
    if (failedUploadId) {
      await fetch(`/api/upload/${failedUploadId}`, { method: "DELETE" }).catch(() => {});
      failedUploadId = null;
    }
    await fetch("/api/upload-cleanup", { method: "POST" }).catch(() => {}); // best effort
    const { piecesToEntries, buildManifest, newBookId, shortSlug } = await import("/split-core.mjs");
    const entries = piecesToEntries(book.pieces);
    const known = knownBooks();
    // Replacing: the old versions go only AFTER the new one is complete, and the
    // new one takes over their address (slug), so a link to the book keeps working.
    const replaceIds = !$("#upReplaceRow").hidden && $("#upReplace").value ? [$("#upReplace").value] : [];
    const id = newBookId();
    failedUploadId = id; // cleared again on success
    const manifest = {
      ...buildManifest({
        id, title, entries,
        slug: shortSlug(title, known.filter((b) => !replaceIds.includes(b.id)).map((b) => b.slug)),
      }),
      ...(author ? { author } : {}),
    };
    const put = (file, body, type) => upPut(`/api/upload/${id}/${encodeURIComponent(file)}`, body, type);

    // Before the chapters, while the browser can surely still read the picked file.
    // The book is complete without it, so a failure is only reported.
    let sourceError = "";
    $("#upStatus").textContent = t("up.savingSource");
    const source = /\.epub$/i.test(book.file.name) ? "source.epub" : "source.txt";
    try {
      await put(source, book.file, "application/octet-stream");
      manifest.source = source;
    } catch (err) { sourceError = err.message; }

    const t0 = Date.now();
    let done = 0;
    const report = () => {
      $("#upFill").style.width = `${(done / entries.length) * 100}%`;
      const mins = done >= 5 ? Math.ceil(((entries.length - done) * (Date.now() - t0)) / done / 60000) : null;
      $("#upStatus").textContent =
        t("up.progress", done, entries.length) + (mins === null ? "" : ` · ${t("up.eta", mins)}`);
    };
    // the first file alone: it creates the folders, which parallel requests would race to create
    await put(entries[0].file, entries[0].body, "text/plain; charset=utf-8");
    done = 1;
    report();
    await fourAtATime(entries.slice(1), async (e) => {
      await put(e.file, e.body, "text/plain; charset=utf-8");
      done++;
      report();
    });
    // pictures are not worth failing a long upload for, and a cover can be set afterwards
    let picturesLost = 0;
    let picturesDone = 0;
    await fourAtATime(book.images, async ({ file, bytes }) => {
      try { await put(file, await toJpeg(bytes, 1600, 2400), "image/jpeg"); } catch { picturesLost++; }
      $("#upStatus").textContent = t("up.pictures", ++picturesDone, book.images.length);
    });
    let coverError = "";
    if (book.cover) {
      try { await uploadCover(id, await coverJpeg(book.cover)); } catch (err) { coverError = err.message; }
    }
    await put("manifest.json", JSON.stringify(manifest), "application/json");

    // show the book on the shelf at once instead of waiting for the next list
    const added = {
      id, slug: manifest.slug, title, ...(author ? { author } : {}), source: manifest.source,
      chapters: entries.length, totalChars: manifest.totalChars,
    };
    let replaceError = "";
    for (const oldId of replaceIds) {
      try { await deleteBookOnServer(oldId); } catch (err) { replaceError = err.message; }
    }
    try {
      localStorage.setItem("dogear_books", JSON.stringify([...knownBooks(), added]));
      localStorage.setItem(`dogear_book_${manifest.slug}`, id);
      localStorage.setItem("dogear_uploaded", JSON.stringify([{ ...added, at: Date.now() }]));
    } catch { /* full */ }
    failedUploadId = null;
    pendingBook = null;
    $("#upFile").value = ""; // picking the same file again fires no change event otherwise
    // finished: the "do not leave" warning and the bar go away, so the only
    // thing left on screen says it is done
    $("#upRun").hidden = true;
    $("#upMsg").classList.add("updone");
    $("#upMsg").textContent = [
      t("up.done", title),
      replaceError && t("up.replaceFail", replaceError),
      picturesLost && t("up.picturesFail", picturesLost),
      coverError && t("up.coverFail", coverError),
      sourceError && t("up.sourceFail", sourceError),
    ].filter(Boolean).join(" ");
    renderUpBooks();
  } catch (err) {
    $("#upRun").hidden = true;
    $("#upForm").hidden = false;
    $("#upStart").textContent = t("up.retry");
    $("#upMsg").textContent = t("up.fail", err.message);
  } finally {
    uploading = false;
    removeEventListener("beforeunload", warnLeave);
    wake?.release().catch(() => {});
    $("#upFile").disabled = false;
  }
}

$("#upFile").onchange = onUploadFile;
$("#upReplace").onchange = () => { replaceTouched = true; };
$("#upTitle").oninput = () => { if (!replaceTouched) fillReplaceOptions($("#upTitle").value); };
$("#upStart").onclick = () => startUpload();
