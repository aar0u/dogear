// 書衣: the cloth tone is keyed on the permanent id, so a re-slug keeps its
// cover; a real cover image (books/<id>/cover.jpg) paints over the cloth when
// the book has one, and the <img>'s error handler removes it, so the cloth is
// also what offline and cover-less books wear.

import { assetUrl } from "./book.mjs";
import { el } from "./ui.mjs";

function clothTone(id) {
  let h = 0;
  for (const c of String(id)) h = (h + c.charCodeAt(0)) % 4;
  return h;
}

// `src` shows an image that is not saved yet
export function coverInto(node, b, loading = "lazy", src = null) {
  const { id } = b;
  let changed = null; // when this device last set the cover (uploadCover)
  try { changed = localStorage.getItem(`dogear_cover_${id}`); } catch { /* private mode */ }
  node.className = `cover cloth-${clothTone(id)}`;
  node.setAttribute("aria-hidden", "true");
  const slip = el("span", { class: "slip" }, el("span", {}, b.title),
    b.author ? el("span", { class: "slip-author" }, b.author) : null);
  node.replaceChildren(slip, el("img", {
    class: "coverimg", alt: "", loading,
    onload: () => { slip.hidden = true; },
    onerror: (e) => e.target.remove(),
    src: src ?? assetUrl(id, "cover.jpg") + (changed ? `?v=${changed}` : ""),
  }));
  return node;
}
