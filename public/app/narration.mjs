// The reader's side of the audiobook player, which lives in /player.mjs.
//
// Preloaded at reader init so the listen tap can start playback synchronously
// inside the gesture (iOS requirement). If a cold-cache tap beats the
// preload, playback starts gesture-less once the import lands — iOS may
// then need one ▶ tap on the player bar.

export let playerMod = null;

export function loadPlayer() {
  return import("/player.mjs").then((m) => (playerMod = m));
}

export function toggleAudio() {
  if (playerMod) return playerMod.togglePlayer();
  loadPlayer().then((m) => m.togglePlayer()).catch(() => {});
}

// Space: start the narration, or pause / resume it while it is on
export function togglePlayPause() {
  if (playerMod) return playerMod.playPause();
  loadPlayer().then((m) => m.playPause()).catch(() => {});
}

// When the reader last moved the page by hand: the player's auto-follow holds
// off for a few seconds after it.
export let lastUserScroll = 0;
export function noteUserScroll() {
  lastUserScroll = Date.now();
}
