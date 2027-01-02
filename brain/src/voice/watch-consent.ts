// A spoken limit can say only “whichever comes first”. A question about stopping a shared
// callback names more threads than the caller did. Neither text uniquely identifies a request.
import { sayKey } from "../handles.ts";
import { NO_LIMIT, whyNoCall } from "../levels.ts";
import { agreesToReadback } from "../proposals.ts";
import type { Wait, Waits } from "../waits.ts";

export type WatchRequest =
  | { action: "stop_watching"; ids: string[] }
  | { action: "wait_for"; ids: string[]; terms: string };

export function sameRequest(a: WatchRequest, b: WatchRequest): boolean {
  const ids = new Set(a.ids);
  return a.action === b.action && ids.size === new Set(b.ids).size && b.ids.every((id) => ids.has(id)) &&
    (a.action !== "wait_for" || (b.action === "wait_for" && a.terms === b.terms));
}

/** Recheck just the watches the stop could affect. A replacement can reuse both the conversation
 * ID and the start time. An edit can also change the existing watch in place. */
export function sameWatches(waits: Waits, request: WatchRequest): () => boolean {
  if (request.action !== "stop_watching") return () => true;
  const ids = new Set(request.ids);
  const matching = () => waits.all().filter((w) => (!w.ready || waits.early(w)) && w.items.some((i) => ids.has(i.itemId)));
  const state = (w: Wait) => JSON.stringify([w.items.map((i) => i.itemId), w.mode, w.rule, w.ready]);
  const asked = new Map(matching().map((w) => [w, state(w)]));
  return () => {
    const now = matching();
    return now.length === asked.size && now.every((w) => asked.get(w) === state(w));
  };
}

// Keep the names, the condition and the final question together. Transcript punctuation and
// numbers can vary. The voice sometimes omits the first sentence about today's used call.
const normalized = (s: string) => sayKey(s).replace(/\b(?:okay|o k)\b/g, "ok").replace(/\bcallback\b/g, "call back")
  .replace(/\bi (?:will|ll)\b/g, "i ll");

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `s` with each of these threads by its name alone. The voice is told to name a thread "the thread called Docs, in shop",
 * and GPT-Live-1.2 does so in the app's own readback too, so the user's yes to it set nothing up (30 December). Only the
 * thread's own project is taken off: "Docs, in blog" is still another thread.
 */
function byName(s: string, threads: readonly WatchedThread[]): string {
  for (const t of [...threads].sort((a, b) => b.handle.length - a.handle.length)) {
    const projects = t.project ? [...new Set([t.project, t.project.split(/, on /i)[0]!])].map(normalized).filter(Boolean).sort((a, b) => b.length - a.length) : [];
    const where = t.project ? projects.map((p) => `in ${literal(p)}`).join("|") : "with no project";
    s = s.replace(new RegExp(`(?<= )(?:the thread called )?(${literal(normalized(t.handle))})(?: (?:${where}))?(?= |$)`, "g"), "$1");
  }
  return s;
}

/** A thread the question is about: its name in it, and its project (null: none). */
export type WatchedThread = { handle: string; project: string | null };

export function heardWatchQuestion(question: string, beforeAnswer: string, threads: readonly WatchedThread[] = []): boolean {
  const expected = byName(" " + normalized(question.replace(/^You've had today's call-back(?: on Commute)?\. /, "")), threads).trim();
  let spoken = byName(" " + normalized(beforeAnswer), threads);
  // The caller can ask why a notification is offered and agree after the fixed explanation.
  if (question.startsWith("You've had today's call-back")) {
    for (const explanation of [NO_LIMIT, whyNoCall(true), whyNoCall(false)]) {
      const suffix = " " + normalized(explanation);
      if (spoken.endsWith(suffix)) spoken = spoken.slice(0, -suffix.length);
    }
  }
  return spoken.endsWith(" " + expected);
}

/** “Stop both” ordinarily sounds like an agent command. Only the matching question about
 * a shared watch can give those words this meaning. A bare “stop” still cuts the voice off. */
export function stopTogether(answer: string): string | undefined {
  return /^(?:(?:yes|yeah|sure|ok) )?(?:please )?(?:cancel|stop)(?: watching)? (both|all of them)(?: please| thanks)?$/.exec(normalized(answer))?.[1];
}

/** A proposal's yes can include “send it” or part of the recipient's name. Neither agrees to
 * the whole watch. In particular “yes, just Docs” never means “stop Docs and Billing”. */
export function agreesToWatch(question: string, answer: string): boolean {
  const stop = stopTogether(answer);
  if (stop) return !answer.trimEnd().endsWith("?") && normalized(question).endsWith(" stop " + stop);
  const words = normalized(answer);
  if (/\bnotification\b/i.test(question) && /^(?:yes|yeah|sure|ok) (?:please )?(?:send (?:me )?(?:a |the )?notification|notify me)(?: please)?$/.test(words)) {
    return !answer.trimEnd().endsWith("?");
  }
  if (/\b(?:\d+|only|except|send|resend|start|archive|settle|unsettle|snooze|launch|ship|post|run|retry|add|change|remove|edit)\b/.test(words)) return false;
  return agreesToReadback(answer, question.endsWith(" Stop both?") ? "both" : "");
}
