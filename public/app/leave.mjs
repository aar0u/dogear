// Leaving the reader for the shelf.

import { t } from "/i18n.js";
import { state } from "./book.mjs";
import { trackScroll } from "./chapter.mjs";
import { pushMarks, readMarks } from "./marks.mjs";
import { flush } from "./position.mjs";
import { flushSettings, settingsDirty } from "./settings.mjs";
import { $, el } from "./ui.mjs";

// Back to the shelf leaves the reader, so the position, settings and bookmarks
// are pushed to the server NOW (the corner chip shows it) instead of waiting
// for the 10 s timer or a beacon. Capped: an unreachable server must not trap
// the reader — local progress is already saved and the shelf shows it.
export async function leaveReader() {
  if (!$("#content")) { // not reading: nothing to save
    if ($("#shelfScreen").hidden) location.href = "/?shelf";
    return;
  }
  if ($("#leavenote")) return; // already on the way out
  for (const note of document.querySelectorAll(".jumpnote")) note.remove(); // same spot on screen
  document.body.append(el("div", { id: "leavenote", class: "jumpnote", role: "status" }, t("ui.leaving")));
  trackScroll(); // the 400 ms scroll throttle may not have caught the last move
  if (state.dirty || settingsDirty || readMarks(state.id).dirty) {
    const cap = new Promise((resolve) => setTimeout(resolve, 6000));
    await Promise.race([Promise.allSettled([flush(), flushSettings(), pushMarks(state.id)]), cap]);
  }
  location.href = "/?shelf";
}

// the shelf button: a plain click leaves through leaveReader, a modified one
// (new tab, new window) is left to the browser
export function leaveToShelf(e) {
  if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  return leaveReader();
}
