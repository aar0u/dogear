// The network cap.
//
// A dying cellular connection does not FAIL fetches, it hangs them for 60+ s.
// Every boot-path request that has something local to fall back on is capped
// here instead of waiting that out: past the cap the local copy wins and the
// next flush (or the next boot) reconciles. That is what "the app takes
// forever to open on bad signal" actually is — not a slow answer, but a
// question nobody was ever going to answer.
//
// The rule for using it: cap a request only when losing it costs nothing.
// A request with no local fallback (a book never cached, a shelf never seen)
// is deliberately left uncapped — there the network is the only answer, and
// cutting it short turns merely slow into broken. The service worker draws
// the same line with the same number (NET_MS in sw.js).
const NET_MS = 1000;
export const capped = (ms = NET_MS) => ({ signal: AbortSignal.timeout(ms) });
