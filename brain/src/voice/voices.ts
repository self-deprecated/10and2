// The voices Driver can speak in. Pure: the brain, the cloud, the eval runner and Ops all read it.

/** GPT-Live's voices, as the SDK lists them: what a conversation can be held in. */
export const CONVERSATION_VOICES = [
  "alloy", "ash", "ballad", "beacon", "bossa", "cedar", "cinder", "coral", "delta", "echo", "gleam", "marin", "meridian",
  "quartz", "ripple", "sage", "shimmer", "stone", "tempo", "verse", "vesper", "willow",
] as const;

/** OpenAI's text-to-speech voices; it recommends marin and cedar. */
export const READING_VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"] as const;

/** The reading voices the Realtime engine has (models.ts `REALTIME_READER`): the rest (fable, nova, onyx) read in marin. */
export const REALTIME_READING_VOICES: readonly string[] = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];

/** The reading voices that sound male; the rest sound female. The router reads each in ElevenLabs' voice of the same sex. */
const MALE_READING_VOICES: readonly string[] = ["ash", "ballad", "cedar", "echo", "fable", "onyx", "verse"];

/** ElevenLabs' voices that read replies (default voices, so every plan has them): one each, by sex (S1's Sarah and Eric). */
export const ELEVEN_VOICES = { female: { name: "sarah", id: "EXAVITQu4vr4xnSDxMaL" }, male: { name: "eric", id: "cjVigY5qzO86Huf0OWal" } } as const;

/** The ElevenLabs voice a reading voice is read in: the one of its sex. */
export const elevenVoice = (voice: string) => (MALE_READING_VOICES.includes(voice) || voice === ELEVEN_VOICES.male.name ? ELEVEN_VOICES.male : ELEVEN_VOICES.female);

/** Each reading voice's sex: all that's left of it when `Speech.twoVoices`. */
export const readingSexes = (voices: readonly string[]) => Object.fromEntries(voices.map((v) => [v, elevenVoice(v) === ELEVEN_VOICES.male ? "male" : "female"]));

/**
 * What every reading voice's sample says (`GET /api/voices/sample`) by default, so voices are heard side by side: a
 * reply as the reader would read one. Ops can change it (`sampleText` in settings.ts); new words make each sample
 * again, once.
 */
export const VOICE_SAMPLE_TEXT = "Here's the latest from your checkout thread. The tests pass now, and the fix is ready for you to look at once you've parked.";
