// The entry point: applies the settings, then shows the shelf or a book. The
// parts live in /app/*.mjs, the audiobook player in /player.mjs.

import { applyI18n, t } from "/i18n.js";
import { swallowKey } from "./app/auth.mjs";
import { lastBook } from "./app/book.mjs";
import { onKey } from "./app/input.mjs";
import { persistStorage } from "./app/offline.mjs";
import { initReader } from "./app/reader.mjs";
import { applySettings } from "./app/settings.mjs";
import { renderLibrary } from "./app/shelf.mjs";
import { $, el, isStandalone, renderMessage, showScreen } from "./app/ui.mjs";
import { openUpload } from "./app/upload.mjs";

// The route dispatch, async so enrolling (a /?key=… link) finishes before
// the first render, which already needs the key.
async function boot() {
  const enrolledNow = await swallowKey();
  const segs = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const wantShelf = new URLSearchParams(location.search).has("shelf");
  const dispatch = () => {
    // "/" is the installed app's start_url — what a phone reopens at — so it
    // continues the open book: everything it needs is already on the device,
    // where the shelf would ask the network first. /?shelf (the reader's
    // brand button) is the explicit way to the library, and enrolling ends
    // there too: a key link is device setup, not reading.
    if (segs.length === 0) {
      const last = enrolledNow || wantShelf ? null : lastBook();
      if (last) initReader(last);
      else renderLibrary();
    }
    else if (segs.length === 1) initReader(segs[0]);
    else renderMessage(t("err.badUrl"), [t("err.expected"), "<book>", " — ", el("a", { class: "linklike", href: "/?shelf" }, t("err.toLibrary"))]);
  };
  // Enrolling is the device-setup moment, so it is the one time the install
  // guide offers itself: iOS has no install-prompt API, and a guide shown
  // exactly when someone is setting a phone up is as automatic as 加入主畫面
  // ever gets. Once — the flag, not the guide, is what remembers.
  if (enrolledNow && installGuideDue()) return renderInstallGuide(dispatch);
  dispatch();
}

// ---------- the install guide ----------

function installGuideDue() {
  try {
    return !isStandalone() && localStorage.getItem("dogear_install_seen") !== "1";
  } catch {
    return false; // private mode: a guide that would nag every open stays away
  }
}

// The way into the installed app, spelled out for the platform at hand.
// Also reachable any time from the library footer — isStandalone() cannot
// tell "not installed" from "installed but opened in a Safari tab", so the
// one-time auto-offer errs quiet and the footer link stays.
function renderInstallGuide(next) {
  try { localStorage.setItem("dogear_install_seen", "1"); } catch { /* private mode */ }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  $("#guideIos").hidden = !ios;
  $("#guideOther").hidden = ios;
  $("#guideContinue").onclick = next;
  showScreen("guideScreen");
}

// ---------- start ----------

applySettings();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
// installed app: ask for durable storage up front — the shell + font caches
// deserve evict-last even before any offline book (the offline toggle also
// calls persistStorage, so browser-tab reading is covered there)
if (isStandalone()) persistStorage();

// zh ships in the markup; a device that picked English gets its sweep here,
// before boot()'s first paint lands in the microtask queue
applyI18n();

// the buttons that lead from one screen to another; the rest are wired by the
// module that owns their screen
$("#uploadBtn").onclick = () => openUpload();
// a browser tab on a phone: the installed app is the product, so the way
// in stays one tap away (the guide auto-offers only once, at enrollment)
$("#installBtn").onclick = () => renderInstallGuide(renderLibrary);
addEventListener("keydown", onKey);

boot();
