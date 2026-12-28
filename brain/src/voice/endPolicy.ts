// The voice session’s end decisions, with an explicit clock and no transport or tool effects.
import { handsOff, type EndReason } from "./endReason.ts";
import type { CallBackHangUp } from "./prompts.ts";
import { STANDARD_WAKE_WORD, withoutWakeWord } from "./wakeWord.ts";

/** "Bye", "goodbye", "bye-bye", "bye bye then". */
const BYE = String.raw`(?:good ?)?bye(?:[\s,-]+(?:good ?)?bye)*(?: for now| then)?`;
/** A question ("why the sudden goodbye?") isn't one, as it isn't a pause. */
const GOODBYE = new RegExp(String.raw`\b${BYE}[\s.!,]*$`, "i");
/**
 * A goodbye talked about, not said: someone else's ("it just suddenly said goodbye", "why did you say bye?", "the call
 * went bye-bye", "it said, goodbye") or a thing ("without a goodbye", "no goodbye"). On 16 November the answer to "what
 * went wrong?" ended "…said goodbye", and the brain hung up on it. Only these subjects make it someone else's, so the
 * user's own still counts: "I'm gonna say bye", "I said bye", "gotta say goodbye", "okay, do what it said, bye"; and a
 * comma ends the noun: "debug this, bye", "thanks for that, bye", "no, bye".
 */
const TALKED_ABOUT =
  /(?:(?<!\b(?:what|whatever|as)\s+)\b(?:it|its|you|he|she|they|driver|the (?:call|app|voice))(?:['’](?:s|re))?(?:\s+(?:just|suddenly|then|also|always|already|again|even|never|actually|randomly|literally|keeps|kept|started|did|didn['’]?t|would|wouldn['’]?t))*\s+(?:say|says|said|saying|went|tells?|told|telling)(?:\s+(?:me|you|us|them))?[\s,]+|\b(?:a|the|your|no)\s+)$/i;
/** "…that's all, bye." yes; "say bye to the old studio, then…" and "it just said goodbye" no. */
export const endsWithGoodbye = (said: string) => {
  const s = said.trim();
  const goodbye = GOODBYE.exec(s);
  return !!goodbye && !TALKED_ABOUT.test(s.slice(0, goodbye.index));
};

/** A sentence that is only a goodbye: "Never mind, bye.", "That's all, thanks. Bye." ("No goodbye." isn't one.) */
const OWN_GOODBYE = new RegExp(
  String.raw`^(?:(?:ok(?:ay)?|alright|all right|right|so|well|anyway|yes|yeah|thanks|thank you|cheers|never ?mind|nothing|that['’]?s (?:all|it))\b[\s,]*)*${BYE}[\s,]*$`,
  "i",
);
const lastSentence = (said: string) => said.split(/[.!?;]+/).map((s) => s.trim()).filter(Boolean).at(-1) ?? "";

/** Filler before a command: "okay, pause", "well. pause". */
const LEAD = /^(?:(?:ok(?:ay)?|alright|all right|right|so|well|yes|yeah|yep|please|then|and|now|just|you can|can you|could you)\b[\s,.!]*)*/i;
/**
 * A command to pause / go on hold: it must start the sentence, so "don't pause" or "explain pause" never count. "Go on
 * hold" is one (3 November: Driver refused it twice, "I can't pause the call"); "hold on" is not: it's an objection.
 */
const HOLD_COMMAND = /^(?:pause|hold$|(?:go|put (?:me|it|this|the call|us)) on hold|hold (?:the call|mode))\b/i;
/**
 * A callback ask that also hangs up when the user's setting `callBackHangUp` is "hang_up". Under "ask" or "stay",
 * asking to be called back sets up the watch without hanging up unless the user also asked to hang up or pause.
 */
const CALLBACK_PAUSE_COMMAND =
  /^(?:call me back|ring me back|get back to me|keep me (?:posted|updated|in the loop)|(?:let me know|tell me|ping me) (?:when|once|if|as soon as) (?:it|they|that|this)(?: one| thread)?(?:(?:'s|’s) (?:done|finished)| (?:comes? back|repl(?:y|ies)|responds?|answers?|finish(?:es)?|is done|is finished|gets back|writes back|updates?|says? something|has (?:news|an update|something)|changes?)))\b/i;
/**
 * "Hang up and call me back", "hang up, let me know when it replies": a hang-up that asks to hear back is a pause. Its
 * "hang up" is taken off the front, so a bare "hang up" is not one (`asksToHangUp`).
 */
const HANG_UP_THEN = /^hang up(?: now)?(?:,|\s+and)?\s+/i;
/**
 * A command to end the call: "hang up", "end the call", "you can hang up now". Since Hold has been a mode of its own
 * (8 November, docs/launch/voice-modes.md), hanging up ends the call and "hold" holds it. On 21 November "Nah, it's all
 * good. Hang up" got `hold` from the backend, and the call went on hold.
 */
const HANG_UP_COMMAND = /^(?:hang up(?: the (?:call|phone))?|end (?:the |this )?call)(?:\s+(?:now|please|then|for now|on me))*$/i;
/** Explicit end/hold words combined with a call-back request ("Call me back and hang up", "I'm done, call me back"). */
const AND_END_CALL = /\band\s+(?:(?:you can|go ahead and)\s+)?(?:hang up|end (?:the |this )?call|pause|go on hold|put (?:me|it|this|the call|us) on hold)\b/i;
const DONE_FOR_NOW = /^(?:i(?:'m|’m| am) done|we(?:'re|’re| are) done|that(?:'s|’s| is) (?:all|it))(?:\s+for now)?(?:\s*[,]|$|\s+(?:call|ring|hang|pause|go on hold|let me|tell me))/i;
/** "Keep me posted, but don't hang up": staying on the line wins over anything else in the turn. */
const STAY_ON = /\b(?:don'?t|don’t|do not|never|no need to)\s+(?:\w+\s+){0,2}(?:hang(?:ing)? up|pause|go\b|leave)|\bstay (?:on|connected)\b/i;
/**
 * Driver itself saying, in its own words, that it will hang up or call back: "Sure, I'll hang up and call back when it
 * replies." The sentence must open with it (so not "It says I'll call you back", nor a quoted message in a readback), be
 * finished, and be unconditional: offers ("Want me to call you back?", "I'll call back if you like") don't count.
 * Under `callBackHangUp` "ask" or "stay", "I'll call you back…" confirms the watch without hanging up, so only an
 * explicit "I'll hang up…" counts there.
 */
const PROMISE_SENTENCE =
  /^(?:(?:sure|okay|ok|alright|all right|right|got it|will do|no problem|of course|understood)[\s,.!]+)*I(?:'ll|’ll| will) (?:now )?(?:hang up|call (?:you )?back)\b(?![^.!]*\b(?:if|unless)\b)[^.?!]*[.!]$/i;
const PROMISE_HANG_UP =
  /^(?:(?:sure|okay|ok|alright|all right|right|got it|will do|no problem|of course|understood)[\s,.!]+)*I(?:'ll|’ll| will) (?:now )?hang up\b(?![^.!]*\b(?:if|unless)\b)[^.?!]*[.!]$/i;
const promisesCallback = (reply: string, callBackHangUp: CallBackHangUp = "hang_up") => {
  const re = callBackHangUp === "hang_up" ? PROMISE_SENTENCE : PROMISE_HANG_UP;
  return reply
    .replace(/"[^"]*"?|“[^”]*”?/g, "") // quoted words are someone else's: a message being read back
    // Utterances run together unspaced ("One moment.Sure, I'll hang up."), but "3.30" is one number.
    .split(/(?<=[.?!])(?:\s+|(?=[A-Z]))/)
    .some((sentence) => re.test(sentence.trim()));
};
/** Dictating a message for a thread: "send it a message saying I asked you to pause". */
const DICTATING = /\b(send|message|saying|say that|tell (it|them|the))\b/i;
/**
 * "Okay, pause and let me know when it comes back" yes; "don't pause", "can you explain pause?", "send it: I asked you
 * to pause" no. Only short turns count, so the word inside something longer the user is saying never hangs up. The
 * user's wake word in front counts as nothing ("10 & 2, hold"). Under `callBackHangUp` "ask" or "stay", asking to be
 * called back without saying hang up, pause or hold does not hang up.
 */
export const asksToPause = (said: string, wake = STANDARD_WAKE_WORD, callBackHangUp: CallBackHangUp = "hang_up") =>
  said.trim().split(/\s+/).length <= 12 &&
  !/\?\s*$/.test(said) &&
  !DICTATING.test(said) &&
  !STAY_ON.test(said) &&
  said.split(/[.!?;]+/).some((sentence) => {
    const clean = withoutWakeWord(sentence.trim(), wake).replace(LEAD, "");
    const hadHangUp = HANG_UP_THEN.test(clean);
    const body = hadHangUp ? clean.replace(HANG_UP_THEN, "") : clean;
    return HOLD_COMMAND.test(body) || ((callBackHangUp === "hang_up" || hadHangUp) && CALLBACK_PAUSE_COMMAND.test(body));
  });

/**
 * The user explicitly asked to end or pause the call alongside a call-back request ("Hang up and call me back",
 * "Pause and call me back", "I'm done for now, call me back when it's done"): even under `callBackHangUp` "ask" or
 * "stay", the call hangs up right away. Saying "Call me back when it's done" alone is false.
 */
export const asksToEndForCallBack = (said: string, wake = STANDARD_WAKE_WORD): boolean => {
  if (!said.trim() || STAY_ON.test(said)) return false;
  if (endsWithGoodbye(said) || asksToHangUp(said, wake)) return true;
  return said.split(/[.!?;]+/).some((sentence) => {
    const clean = withoutWakeWord(sentence.trim(), wake).replace(LEAD, "").replace(/[\s,]+$/, "");
    if (!clean) return false;
    return HOLD_COMMAND.test(clean) || HANG_UP_THEN.test(clean) || HANG_UP_COMMAND.test(clean) || AND_END_CALL.test(clean) || DONE_FOR_NOW.test(clean) || /^(?:good ?)?bye\b/i.test(clean);
  });
};

/**
 * The user asks to end the call ("Nah, it's all good. Hang up", "10 & 2, end the call"), not to hold it or hear back.
 * Only short turns count, as for a pause; "don't hang up", "tell it to hang up" and "hang up and call me back" don't.
 */
export const asksToHangUp = (said: string, wake = STANDARD_WAKE_WORD) =>
  said.trim().split(/\s+/).length <= 12 &&
  !DICTATING.test(said) &&
  !STAY_ON.test(said) &&
  said.split(/[.!?;]+/).some((sentence) =>
    HANG_UP_COMMAND.test(withoutWakeWord(sentence.trim(), wake).replace(LEAD, "").replace(/[\s,]+$/, "")),
  );

/**
 * One sentence that only tells Driver to stop talking: "Stop", "okay, stop", "stop it", "please stop talking", "shh",
 * "stop that, please", "stop that now" (a comma and "please" or "now" after it: the skeptic's should on the second review
 * of 4-E, where "Stop that, please." got past the guard).
 */
const STOP_ONLY =
  /^(?:(?:ok(?:ay)?|alright|all right|no|wait|hey|oh|um|uh|please|just)\b[\s,.!]*)*(?:stop(?: (?:(?:it|that)(?:,? now)?|there|now|please|talking|speaking))?|sh+|shush|be quiet)(?:,? please)?$/i;
/**
 * The turn is only "stop" (said again, with filler or the wake word in front): stop talking, not hang up. On 15 November
 * a bare "Stop" over Driver's opener got `hold` from the backend, and the user's next words ("Start a new…") were cut off.
 */
export const asksOnlyToStop = (said: string, wake = STANDARD_WAKE_WORD) => {
  const sentences = stopSentences(said, wake);
  return sentences.length > 0 && sentences.every((s) => STOP_ONLY.test(s));
};
const stopSentences = (said: string, wake: string) => said.split(/[.!?;]+/).map((s) => withoutWakeWord(s.trim(), wake).replace(/[\s,]+$/, "")).filter(Boolean);

/**
 * "Stop that" or "stop it", with the same filler, "now" and "please": never "stop", "stop talking", "stop there", "stop
 * now", "shh" or "be quiet".
 */
const STOP_THAT = /^(?:(?:ok(?:ay)?|alright|all right|no|wait|hey|oh|um|uh|please|just)\b[\s,.!]*)*stop (?:it|that)(?:,? now)?(?:,? please)?$/i;
/**
 * The turn is only "stop", and says "stop that" or "stop it" ("No, stop that."): straight after a line about a send or a
 * start set up for later, that one is what it stops (Fable's ruling on stage 4's 4-E review; the session decides when).
 * Any other "stop" only cuts Driver off.
 */
export const asksToStopThat = (said: string, wake = STANDARD_WAKE_WORD) =>
  asksOnlyToStop(said, wake) && stopSentences(said, wake).some((s) => STOP_THAT.test(s));

/** A greeting, or asking whether Driver's there: "Hello", "Hi there", "Are you there", "Can you hear me". */
const HELLO = String.raw`(?:(?:hello|hallo|hullo|hi|hiya|hey|howdy|good (?:morning|afternoon|evening))(?: there| again)?|(?:(?:are|is) )?(?:you|anyone|anybody|someone|somebody) (?:still )?(?:there|here|with me|listening|on the line)|(?:can|could|do) you (?:still )?hear me(?: now)?|testing)`;
const GREET_FILLER = String.raw`(?:(?:ah|oh|um|uh|er|erm|hmm|ok(?:ay)?|so|well)\b[\s,]*)`;
/** One greeting at the start, after filler: "Ah, hello", "are you there". Not "Good night": that's a goodbye. */
const HELLO_HEAD = new RegExp(String.raw`^${GREET_FILLER}*${HELLO}\b[\s,]*`, "i");
/** A sentence of filler alone: "Ah." before "Hello." */
const FILLER_ONLY = new RegExp(String.raw`^${GREET_FILLER}+$`, "i");
/**
 * The turn only greets Driver or checks it's there ("Hello", "Are you there?", "Hello, 10 & 2?", the wake word alone):
 * that never ends a call. On 16 November, back from dictating a new thread's prompt, Driver asked where to start it,
 * the user said "Hello", and the backend called `end_session`: Driver said goodbye and the call ended.
 */
export const onlyGreets = (said: string, wake = STANDARD_WAKE_WORD) => {
  let greeted = false;
  for (const sentence of said.split(/[.!?;…]+/)) {
    let rest = sentence.trim();
    if (!/[\p{L}\p{N}]/u.test(rest) || FILLER_ONLY.test(rest)) continue;
    // Greetings and the wake word, in any order, until nothing is left ("Hello, 10 & 2, are you there").
    while (rest) {
      const before = rest;
      rest = withoutWakeWord(rest, wake);
      const head = HELLO_HEAD.exec(rest);
      if (head) rest = rest.slice(head[0].length);
      rest = rest.replace(/^[\s,]+|[\s,]+$/g, "");
      if (rest === before) return false;
      greeted = true;
    }
  }
  return greeted;
};

/** A short objection opening the turn: "Oh! Don't", "wait", "no, hold on". */
const OBJECTION = /^(?:(?:oh|no|hey|um|uh|er|ah)\b[\s,.!]*)*(?:don'?t|don’t|do not|wait|hold on|hang on)\b/i;

/**
 * The user talking over Driver's "I'll hang up and call you back" (or a goodbye they didn't ask for): they want to stay
 * on when they say so ("no, don't hang up"), object ("Oh! Don't", 2 November) or go on to something else ("let's start
 * a new thread…"), not when they just acknowledge it ("okay, thanks").
 */
export const keepsTalking = (said: string, wake = STANDARD_WAKE_WORD) => {
  const words = said.trim().split(/\s+/).filter(Boolean);
  if (STAY_ON.test(said)) return true;
  if (endsWithGoodbye(said)) return false;
  // Asking again for the hang-up under way ("Go on hold mode" twice, 8 November) isn't talking over it.
  if (asksToPause(said, wake) || asksToHangUp(said, wake)) return false;
  // Japanese is written without spaces: eight of its characters are as much as four words.
  return OBJECTION.test(said.trim()) || ((words.length >= 4 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{8}/u.test(said)) && !/\b(?:thanks|thank you|cheers|ta)[\s.!]*$/i.test(said));
};

/** How much of what the user has said in the session the end policy keeps: enough to see how it ends. */
const USER_WORDS = 300;

/** What the voice model says while it hands a turn to the backend (its instructions allow nothing else). */
const FILLER = /^\s*(?:(?:let me check|one moment)[.!]?\s*)*$/i;

/** A rollover may begin this long before the session's cap, at a quiet moment, and comes this long after it at the latest. */
export const ROLL_EARLY = 90_000;
export const ROLL_LATE = 30_000;

export type EndState = {
  startedAt: number;
  lastActivity: number;
  lastAssistantDelta: number;
  lastUserDelta: number;
  /** What the user has said since the assistant last spoke, and vice versa. */
  userTurn: string;
  /** The end of everything the user has said in this session: empty until they speak. */
  userWords: string;
  reply: string;
  /** This turn's pause was answered on the spot: it mustn't hang up. */
  pauseAnswered: boolean;
  /** A filler-only reply with no delegation is a stall; the first delta starts its deadline. */
  filler: { at: number; text: string } | null;
  awaitingReply: boolean;
  endRequestedAt: number;
  endReason: EndReason;
  /**
   * The goodbye asked for came from a tool (`end_session`) while the user's own words in this session don't end with a
   * goodbye: like a hang-up to wait, the user talking over it keeps the call.
   */
  goodbyeUnasked: boolean;
  /** The user's words since they last began a turn told what went wrong: any goodbye at their end isn't theirs. */
  told: boolean;
  closing: EndReason | null;
  /** The user's wake word, which the phrase checks take off the front of what they say. */
  wake: string;
  /** Whether asking for a call-back hangs up right away, offers to, or stays on the call. */
  callBackHangUp: CallBackHangUp;
};

export type EndInput =
  | { type: "user_delta"; delta: string }
  | { type: "assistant_delta"; delta: string }
  | { type: "delegation_created" }
  /**
   * The user's turn just over told what went wrong after a flag (`said`: all they've told of it, with words still
   * coming in after Driver began to answer).
   */
  | { type: "issue_told"; said: string }
  | { type: "tool_requested_end"; reason: EndReason }
  /** A tool's result has gone back to the voice model. */
  | { type: "tool_answered" }
  | { type: "already_replied" }
  | { type: "activity" }
  | { type: "closing"; reason: EndReason }
  /**
   * `holding`: the backend is answering or a change awaits the user's yes, so a rollover waits (up to `ROLL_LATE` past the
   * cap). `busy` (a tool at work) and `answering` (the backend answering) hold off the idle close.
   */
  | { type: "tick"; busy: boolean; idleMs: number; maxMs: number; stallMs?: number; holding?: boolean; answering?: boolean };

export type EndStep = {
  state: EndState;
  /** `stayOn`: a hang-up to wait was asked for, and the user talked over it: stay on the call instead. */
  decision: null | { requestEnd: EndReason } | { closeNow: EndReason } | { stayOn: EndReason };
  log?: string;
  /** A filler went this many ms without a delegation (a stall), for analytics; the log says what it was. */
  stalledMs?: number;
};

/**
 * `said`: what the user said to open this session, if anything (their words after the wake word to come back from a
 * reading); `wake`: their wake word.
 */
export function initialEndState(now: number, said = "", wake = STANDARD_WAKE_WORD, callBackHangUp: CallBackHangUp = "hang_up"): EndState {
  return {
    startedAt: now, lastActivity: now, lastAssistantDelta: 0, lastUserDelta: 0,
    userTurn: "", userWords: said.trim().slice(-USER_WORDS), reply: "", pauseAnswered: false, filler: null, awaitingReply: false,
    endRequestedAt: 0, endReason: { kind: "goodbye" }, goodbyeUnasked: false, told: false, closing: null, wake, callBackHangUp,
  };
}

/** A requested end the user can talk over: a hang-up to wait or pause, or a goodbye they didn't say themselves. */
const overridable = (s: EndState) => s.endReason.kind === "waiting" || s.endReason.kind === "paused" || (s.endReason.kind === "goodbye" && s.goodbyeUnasked);

/**
 * `correct`: the user's vocabulary (vocabulary.ts), applied to their words before they're checked for a goodbye or a
 * pause; the state keeps them as heard.
 */
export function step(previous: EndState, input: EndInput, now: number, correct: (said: string) => string = (said) => said): EndStep {
  const state = { ...previous, filler: previous.filler ? { ...previous.filler } : null };
  const result: EndStep = { state, decision: null };
  const request = (reason: EndReason, log?: string) => {
    state.endRequestedAt = now;
    state.endReason = reason;
    state.goodbyeUnasked = false;
    result.decision = { requestEnd: reason };
    if (log !== undefined) result.log = log;
  };
  switch (input.type) {
    case "user_delta":
      state.lastActivity = state.lastUserDelta = now;
      if (!state.userTurn) state.pauseAnswered = state.told = false;
      state.reply = "";
      state.awaitingReply = true;
      state.filler = null;
      state.userTurn += input.delta;
      state.userWords = (state.userWords + input.delta).slice(-USER_WORDS);
      if (state.endRequestedAt && !state.closing && overridable(state) && keepsTalking(correct(state.userTurn), state.wake)) {
        result.decision = { stayOn: state.endReason };
        result.log = "the user talked over the hang-up: staying on";
        state.endRequestedAt = 0;
        state.endReason = { kind: "goodbye" };
        state.goodbyeUnasked = false;
        // Nothing in this turn hangs up again ("don't hang up" names a hang-up; Driver may repeat its promise).
        state.pauseAnswered = true;
      }
      break;
    case "assistant_delta":
      // Backstop for a voice reply that ends the conversation without delegating.
      if (state.userTurn && !state.endRequestedAt && endsWithGoodbye(correct(state.userTurn))) {
        request({ kind: "goodbye" }, "user said goodbye");
      } else if (state.userTurn && !state.endRequestedAt && asksToHangUp(correct(state.userTurn), state.wake)) {
        request({ kind: "goodbye" }, "user asked to hang up");
      } else if (state.userTurn && !state.endRequestedAt && !state.pauseAnswered && asksToPause(correct(state.userTurn), state.wake, state.callBackHangUp)) {
        request({ kind: "paused" }, "user asked to pause");
      }
      if (state.awaitingReply) state.filler = { at: now, text: "" };
      state.awaitingReply = false;
      if (state.filler) state.filler.text += input.delta;
      state.reply += input.delta;
      // Never on a call the user hasn't spoken in: a call-back or a return from a reading opens with Driver talking.
      if (!state.endRequestedAt && !state.pauseAnswered && state.userWords.trim() && promisesCallback(state.reply, state.callBackHangUp)) {
        request({ kind: "paused" }, "the voice said it would hang up");
      }
      state.userTurn = "";
      state.lastActivity = state.lastAssistantDelta = now;
      break;
    case "delegation_created":
      state.filler = null;
      state.awaitingReply = false;
      state.lastActivity = now;
      break;
    case "issue_told":
      // It tells what happened ("it hung up with a quick bye", "call me back, it said"), so it never ends the call itself,
      // unless it ends with a goodbye of the user's own, in a sentence of its own ("…the wrong thread. Never mind, bye.").
      // The models can still end the call (`end_session`), and the user talk over that.
      if (!OWN_GOODBYE.test(lastSentence(correct(input.said)))) {
        state.userTurn = "";
        state.told = true;
      }
      break;
    case "tool_requested_end":
      // A one-question call normally finishes after the receipt, unless the caller asked to stay on.
      if (input.reason.kind === "goodbye" && input.reason.programAnswered && STAY_ON.test(correct(state.userWords))) break;
      request(input.reason);
      // "Okay, thanks" can end a call, but it isn't a goodbye: the user may yet say not to.
      state.goodbyeUnasked = input.reason.kind === "goodbye" && (state.told || !endsWithGoodbye(correct(state.userWords)));
      break;
    case "tool_answered":
      // A hand-off says nothing more (the phone's tone is the cue): hang up now, not once the voice model is quiet.
      if (state.endRequestedAt && !state.closing && handsOff(state.endReason)) result.decision = { closeNow: state.endReason };
      break;
    case "already_replied":
      state.pauseAnswered = true;
      if (state.endReason.kind === "paused") {
        state.endRequestedAt = 0;
        state.endReason = { kind: "goodbye" };
      }
      break;
    case "activity":
      state.lastActivity = now;
      break;
    case "closing":
      if (!state.closing) state.closing = input.reason;
      break;
    case "tick": {
      if (state.closing) break;
      // A session can't run past the cap (deploys wait for it), but the call can: near it, at a quiet moment, the session
      // ends as a rollover and the phone opens the next one in the same conversation at once (5 November: Driver went
      // silent at the cap, and the phone didn't know why). Quiet: no tool at work, no change awaiting a yes, nobody
      // speaking, and Driver has answered the user's last words.
      const age = now - state.startedAt;
      if (age > input.maxMs - ROLL_EARLY && !state.endRequestedAt) {
        const quiet = !input.busy && !input.holding && !state.awaitingReply &&
          now - state.lastAssistantDelta > 1500 && now - state.lastUserDelta > 1500 && state.lastAssistantDelta >= state.lastUserDelta;
        if (quiet || age > input.maxMs + ROLL_LATE) {
          result.decision = { closeNow: { kind: "rollover" } };
          break;
        }
      }
      if (age > input.maxMs + ROLL_LATE) {
        result.decision = { closeNow: { kind: "max_duration" } };
        break;
      }
      const { busy } = input;
      if (state.endRequestedAt) {
        // Time for the voice model's closing line to start and play out. A hand-off prompts no closing line (the phone
        // reads or records from here; `tool_answered` hangs up first), so only what it was already saying needs to finish.
        // A program's receipt can precede the backend's final response. Allow time for the voice to start after it.
        const programAnswered = state.endReason.kind === "goodbye" && state.endReason.programAnswered;
        const from = handsOff(state.endReason) ? state.lastAssistantDelta
          : Math.max(state.lastAssistantDelta, state.endRequestedAt, programAnswered ? state.lastActivity : 0);
        // Hanging up to wait (or with a goodbye the user didn't say) leaves a moment more after Driver says so, for the user
        // to say not to, and never while they're speaking: their words reach the brain a second or two after they start.
        const quiet = overridable(state)
          ? now - from > 3500 && now - state.lastUserDelta > 1500
          : now - from > 2500;
        if ((!busy && !(programAnswered && input.answering) && quiet) || now - state.endRequestedAt > 15_000) {
          result.decision = { closeNow: state.endReason };
          break;
        }
      }
      if (state.filler && now - state.filler.at > (input.stallMs ?? 10_000)) {
        if (FILLER.test(state.filler.text)) {
          const since = state.lastUserDelta ? `+${now - state.lastUserDelta}ms after speech` : "";
          result.log = `stalled: said ${JSON.stringify(state.filler.text.trim())} but never delegated ${since}`;
          result.stalledMs = now - state.filler.at;
        }
        state.filler = null;
      }
      // A tool at work or the backend answering is never idle, however long it takes with nothing said (a tool that ran
      // past a minute was hung up on as idle); one that never finishes is ended by the session's cap above.
      if (!busy && !input.answering && now - state.lastActivity > input.idleMs) result.decision = { closeNow: { kind: "idle" } };
      break;
    }
  }
  return result;
}
