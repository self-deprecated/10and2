// ElevenLabs' text-to-speech, the preferred reading voice while the server has its key and the plan's monthly credits
// last (docs/launch/reading-engine.md, "S1: ElevenLabs"): Turbo, half v4's credits, as good to Jordan's ear, and its
// first audio in about 0.1 s. A text-to-speech model only reads, so it needs no word-for-word check. Its PCM is encoded
// to AAC as the Realtime engine's is, so the phones, their caches and `audio/aac` stay as they are.
import { ELEVEN_READER, ELEVEN_RESERVE_CREDITS } from "../models.ts";
import { describe } from "../util.ts";
import { aacEncoder } from "./aac/aac.ts";
import { elevenVoice } from "./voices.ts";
import type { SpeechUsed } from "./speech.ts";

/** ElevenLabs' API, or `ELEVENLABS_BASE_URL`: tests point it at a stand-in, as `OPENAI_BASE_URL` does for the provider. */
const api = () => process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io/v1";

/** Reads `text` in the ElevenLabs voice of `voice`'s sex, as AAC. */
export type ElevenSynthesize = (text: string, voice: string) => Promise<Buffer>;

/**
 * `aac`: the AAC encoder's module (aac/aac.wasm). `spent`: what each reading made (spend.ts prices it by characters, as
 * ElevenLabs bills). `fetcher`: tests swap in a stand-in.
 */
export function elevenLabsSpeech(apiKey: string, aac: WebAssembly.Module, spent?: (u: SpeechUsed) => void, fetcher: typeof fetch = fetch): ElevenSynthesize {
  return async (text, voice) => {
    const res = await fetcher(`${api()}/text-to-speech/${elevenVoice(voice).id}?output_format=pcm_24000`, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({ text, model_id: ELEVEN_READER }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let quotaExceeded = false;
      let detail = body.slice(0, 200);
      try {
        const d = JSON.parse(body)?.detail;
        quotaExceeded = d?.status === "quota_exceeded";
        detail = typeof d === "string" ? d : (d?.message ?? d?.status ?? detail);
      } catch {}
      throw Object.assign(new Error(`the ElevenLabs reading voice failed (${res.status}: ${detail})`), { status: res.status, quotaExceeded, retryAfter: res.headers.get("retry-after") });
    }
    const pcm = Buffer.from(await res.arrayBuffer());
    if (!pcm.length) throw new Error("the ElevenLabs reading voice made no audio");
    // It's billed by characters, made or not; the seconds are the audio's.
    try {
      spent?.({ model: ELEVEN_READER, chars: text.length, seconds: pcm.length / 48_000, retries: 0 });
    } catch {}
    const encoder = aacEncoder(aac);
    try {
      encoder.push(pcm);
      return Buffer.from(encoder.finish());
    } catch (e) {
      encoder.close();
      throw e;
    }
  };
}

const RESERVE = ELEVEN_RESERVE_CREDITS;
/** How long what the account has left is trusted before asking again. */
const FRESH_MS = 60_000;

type Budget = { left: number | null; at: number; asking: Promise<void> | null };
/** One per key in an isolate, so every account's brain in it asks at most once a minute. */
const budgets = new Map<string, Budget>();

/**
 * Whether the ElevenLabs account has credits to read with: its subscription's monthly credits less what's used, above
 * `RESERVE`, asked at most once a minute. Unknown (never asked, or it couldn't say): yes, and a failed reading falls
 * back to today's engine. The key needs the User permission (read).
 */
export async function elevenLabsHasCredits(apiKey: string, log: (m: string) => void = () => {}, fetcher: typeof fetch = fetch, now = Date.now()): Promise<boolean> {
  let b = budgets.get(apiKey);
  if (!b) budgets.set(apiKey, (b = { left: null, at: 0, asking: null }));
  if (now - b.at >= FRESH_MS && !b.asking) {
    const budget = b;
    budget.asking = (async () => {
      try {
        const res = await fetcher(`${api()}/user/subscription`, { headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(5_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const s = await res.json() as { character_count?: number; character_limit?: number };
        if (typeof s.character_count !== "number" || typeof s.character_limit !== "number") throw new Error("no credit count");
        budget.left = s.character_limit - s.character_count;
      } catch (e) {
        log(`speech: couldn't read the ElevenLabs credits left (${describe(e)})`);
      } finally {
        budget.at = now;
        budget.asking = null;
      }
    })();
  }
  // The first ask is waited for; later ones refresh behind the last answer.
  if (b.left === null && b.asking) await b.asking;
  return b.left === null || b.left > RESERVE;
}

/** Tests: forget what every key had left. */
export const forgetElevenLabsCredits = () => budgets.clear();
