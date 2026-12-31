// Speech from our own NeuTTS server (azure/void/tts in the keel repo), which sits
// behind Cloudflare Access and lets in only the service token this worker holds.

// synthesis takes ~5 s, and a request may wait for the one before it
const TIMEOUT_MS = 15_000;

// text → { audio: Uint8Array of MP3 bytes, sentences: [{ t0, text }] }, like edgeSynthesize
export async function neuttsSynthesize(text, voice, env) {
  const res = await fetch(`${env.TTS_URL}?voice=${voice}`, {
    method: "POST",
    body: text,
    headers: {
      "CF-Access-Client-Id": env.TTS_CLIENT_ID ?? "",
      "CF-Access-Client-Secret": env.TTS_CLIENT_SECRET ?? "",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`neutts: HTTP ${res.status}`);
  const sentences = JSON.parse(res.headers.get("x-sentences")).map(([t0, text]) => ({ t0, text }));
  return { audio: new Uint8Array(await res.arrayBuffer()), sentences };
}
