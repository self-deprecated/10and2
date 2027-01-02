// The models a call can run on, for 10 & 2 Ops' settings (docs/launch/ops-app.md §4.1): an allowlist, the first of each
// the default (config.ts reads them, the environment may override the default). Pure, so Ops checks against the same
// list. Offering another model is a change here, in git, after it has run the eval. Model ids, so the user-text lint
// allows this file (scripts/lint-user-text.mjs ALLOWED).
// gpt-live-1.1 since 19 November (docs/launch/gpt-live-1-1.md). gpt-live-1.2 is offered to try, not the default yet
// (docs/launch/gpt-live-1-2.md); gpt-live-1 until OpenAI shuts it down on 1 June 2027.
export const LIVE_MODELS = ["gpt-live-1.1", "gpt-live-1.2", "gpt-live-1"] as const;
/**
 * How readily a voice model starts speaking in a pause (`speech_eagerness`), where OpenAI's own setting won't do. At its
 * "medium", GPT-Live-1.2 said "Okay." into the user's sentence, which split "Yes, and tell it to email me" into a yes and
 * the rest (30 December). Only for a model known to take it.
 */
export const SPEECH_EAGERNESS: Readonly<Record<string, "low" | "medium" | "high">> = { "gpt-live-1.2": "low" };
export const BACKEND_MODELS = ["gpt-6-luna"] as const;

/**
 * The engines that read replies aloud (docs/launch/reading-engine.md), the first the default: the replacement, which
 * reads through a Realtime session (everyone's since 20 November), and the text-to-speech model before it, shut down on
 * 6 January 2027 and offered until then so Ops can go back to it. Ops' `readingEngine` picks one per account, or "off".
 * Not gated: the eval doesn't cover readings.
 */
export const READING_ENGINES = ["gpt-realtime-2.1-mini", "gpt-4o-mini-tts"] as const;
/** The engine that reads through a Realtime session, not the speech endpoint. */
export const REALTIME_READER: (typeof READING_ENGINES)[number] = "gpt-realtime-2.1-mini";

/**
 * ElevenLabs' text-to-speech model, preferred over `READING_ENGINES` while the server has its key and the account's
 * credits last (docs/launch/reading-engine.md, "S1: ElevenLabs"). Not one Ops picks: Ops' `elevenLabs` switches it off.
 */
export const ELEVEN_READER = "eleven_v4_turbo";
/** ElevenLabs credits kept back: below them readings go to today's engine, so a session started near the end of them
 *  doesn't run past them mid-reading (a long reply is ~1,000). The brain (voice/elevenlabs.ts) and Ops' Costs tab. */
export const ELEVEN_RESERVE_CREDITS = 5_000;
