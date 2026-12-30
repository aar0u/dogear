// The reader key (the door).
//
// One library, one key. It rides as a server-set cookie (POST /api/auth),
// which is what lets <audio src>, sendBeacon and the service worker's fetches
// authenticate untouched; the copy in localStorage exists to re-earn that
// cookie when the browser evicts it, and to survive Safari's 7-day cookie caps.

import { t } from "/i18n.js";
import { $, showScreen } from "./ui.mjs";

// A /?key=… link is how a device is enrolled: adopt the key and scrub it out
// of the address bar — it must not sit where a screenshot or a share sheet
// would leak it. A key that fails here (offline, revoked) is simply dropped:
// the 401 path asks again.
export async function swallowKey() {
  const q = new URLSearchParams(location.search);
  const key = q.get("key");
  if (!key) return false;
  let adopted = false;
  try { await adoptKey(key); adopted = true; } catch { /* the gate will ask */ }
  q.delete("key");
  history.replaceState(null, "",
    location.pathname + (q.size ? "?" + q : "") + location.hash);
  return adopted;
}

// Validate a key against the server: the response sets the cookie, we keep the key.
export async function adoptKey(key) {
  const res = await fetch("/api/auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  try { localStorage.setItem("dogear_key", key); } catch { /* private mode: this session only */ }
  reauthTried = false; // a fresh success re-arms the self-heal
}

// People paste whatever they have — the full enroll link, its query, or the
// bare key — and an iPhone paste of a link (iMessage, Notes) can smuggle in
// invisible characters: bidi isolate marks, non-breaking spaces, a trailing
// 。 from the sentence around it. Those survive URL parsing and end up
// INSIDE the extracted key, which then 401s while looking perfectly right.
// The key and its link are plain visible ASCII, so keep only that, then
// hunt for key= rather than trusting the paste to parse as a URL.
export function extractKey(s) {
  const raw = String(s).replace(/[^\x21-\x7E]/g, "");
  const m = raw.match(/key=([^&#?]+)/);
  const key = m ? m[1] : raw;
  try { return decodeURIComponent(key); } catch { return key; }
}

export function getKey() {
  try { return localStorage.getItem("dogear_key"); } catch { return null; }
}

// A 401 with a stored key means the cookie is missing or evicted — re-post
// the key to repair it silently. Only one attempt until something succeeds
// again: a revoked key must fail into the gate, not into a request loop.
let reauthTried = false;
export async function reauth() {
  const key = getKey();
  if (!key || reauthTried) return false;
  reauthTried = true;
  try { await adoptKey(key); return true; } catch { return false; }
}

// The locked door: no valid key reached the server, so nothing beyond the
// shell can load. Reached only after reauth() failed — by then the stored
// key (if any) is genuinely dead, not merely a lost cookie.
export function renderKeyGate(retry, failed = false) {
  document.title = "dogear";
  $("#gateLead").textContent = t(failed ? "auth.bad" : "auth.need");
  $("#keyInput").placeholder = t("auth.placeholder");
  $("#keyMsg").textContent = "";
  $("#keyForm").onsubmit = async (e) => {
    e.preventDefault();
    const raw = $("#keyInput").value;
    if (!raw.trim()) return;
    try {
      await adoptKey(extractKey(raw));
      retry();
    } catch {
      $("#keyMsg").textContent = t("auth.bad");
    }
  };
  showScreen("gateScreen");
}
