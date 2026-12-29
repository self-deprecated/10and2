// Automations (the unified rule): "When <trigger> [and <condition>] → <step> [→ <step>]", made on the phone (the
// Sentence-Chip Rule Builder, Watch Lanes, a thread's Watch Strip) or parsed from plain English (`POST /api/rules/parse`).
// One spec covers the four workflows the app offers:
//   1. When a thread replies → call me: on a running or an idle thread (armed for its next reply, no start grace), once or
//      standing (again at every later reply), over one thread or several (`all`: once every one has replied).
//   2. When a thread is ready for me to test → notify me: a reply judged by AI (`judge`, `needs_you`), the engine's own
//      judged checks and their daily budget (engine.ts `checkJudged`).
//   3. When nothing is running in a project → start a new thread: the project going idle and staying so (`running_zero`,
//      engine.ts's example 2 settle), then a start handed to its computer as a send for later is (later.ts), under that
//      computer's own policy and checks.
//   4. At 18:00, if thread A has replies I haven't read → message it "summarise your work" → call me with that update: a
//      time, a deterministic read-state check (no model call), a send handed over as in 3, and a tail on that thread's
//      next reply.
//
// What a rule does is the engine's (engine.ts, "automations"); what it is, says and reads as is here. Each is a row of
// table `rules` (`R-auto-<uuid>`, `kind: "automation"`), which older code leaves alone: it reads that table only for
// following's, a repeating time's, Away's, a line's and a send for later's rows, each by its own id and shape.
import { clockOf, instantOf, nextDate, parseClock, type Heard } from "./zone.ts";

export const AUTO_PREFIX = "R-auto-";
/** The most threads one rule watches, steps it takes, and conditions it has. */
export const AUTO_THREADS_MAX = 20;
export const AUTO_CONDS_MAX = 3;
/** A message an automation sends or starts with: as long as a reply dictated may be. */
export const AUTO_MESSAGE_MAX = 2000;
export const AUTO_PROMPT_MAX = 200;
export const AUTO_TITLE_MAX = 120;
/** The most automations an account may have at once. */
export const AUTOS_MAX = 50;
/** How long a project stays idle before `running_zero` fires, by default: example 2's 90 s. */
export const SETTLE_MS = 90_000;
/** A one-off time or a once-rule's length: at most a week ahead. */
export const AUTO_AHEAD_MS = 7 * 86_400_000;

export type ThreadEvent = "replies" | "asks" | "tests" | "fails" | "trouble";
const EVENTS: readonly string[] = ["replies", "asks", "tests", "fails", "trouble"] satisfies ThreadEvent[];

export type AutoScope = { kind: "threads"; ids: string[]; all?: boolean } | { kind: "project"; project: string } | { kind: "all" };
/** `asks`: also when the thread asks something, beside the reply it waits for (one rule, so once means once for both). */
export type AutoWhen = { kind: ThreadEvent; asks?: true } | { kind: "running_zero"; settleMs?: number } | { kind: "at"; at: number } | { kind: "every"; days: number[]; time: string };
export type AutoCond = { kind: "judge"; prompt: string } | { kind: "needs_you" } | { kind: "has_unread_replies"; threadId?: string } | { kind: "not_before"; at: number };
export type AutoTail = { kind: "call"; ringThroughQuiet?: boolean } | { kind: "notify" };
export type AutoStep = AutoTail | { kind: "send"; threadId: string; message: string } | { kind: "start"; project: string; message: string; title?: string; placeId?: string };
export type AutoLifetime = { kind: "once"; forMs?: number } | { kind: "standing" };
export type Consent = { via: "tap" | "faceid" | "voice" };

export type UnifiedRuleSpec = {
  scope: AutoScope;
  when: AutoWhen;
  and?: AutoCond[];
  then: AutoStep[];
  lifetime: AutoLifetime;
  consent?: Consent;
};

export type Lane = "call" | "notify" | "automation";

/** A thread as an automation reads it: per thread in scope, from when the rule saw it (`Joined`'s shape, rules.ts). */
export type AutoJoined = { ran: string | null; heard: string | null; running?: boolean; met?: true };

/**
 * An automation's row in table `rules`. `state`: per thread (`items`), the project's idle state (`idle`, as example 2's),
 * the last time trigger it fired for (`lastAt`, `lastDate`), how many times it fired (`n`), and a step-1 send or start
 * waiting on its computer (`pending`: the send for later's rule, then the thread its tail watches, from when).
 */
export type AutoRule = {
  v: 1;
  kind: "automation";
  id: string;
  made: { by: "user"; via: "app" | "siri" | "voice" | "parse"; at: number; said?: string };
  spec: UnifiedRuleSpec;
  /** A start's place and profile, settled when it was made (a start never looks a name up when it fires). */
  start?: { placeId: string; place: string; profile: { name: string; workspace: string; runtimeMode: string; interactionMode: string } };
  state: {
    n: number;
    items: Record<string, AutoJoined>;
    idle?: { busy: boolean; since?: number };
    lastAt?: number;
    lastDate?: string | null;
    pending?: { later: string; at: number; tail?: { itemId: string; handle: string; since: number; ran: string | null } };
  };
};

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const record = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** An automation row this version reads: anything else is left as it is and not run. */
export function validAuto(x: unknown): x is AutoRule {
  const r = x as AutoRule | null;
  return !!r && record(r) && r.v === 1 && r.kind === "automation" && typeof r.id === "string" && r.id.startsWith(AUTO_PREFIX) && record(r.made) && finite(r.made.at)
    && record(r.spec) && record(r.spec.scope) && record(r.spec.when) && Array.isArray(r.spec.then) && r.spec.then.length > 0 && record(r.spec.lifetime)
    && record(r.state) && finite(r.state.n) && record(r.state.items);
}

/** Whether a trigger is a thread's own event (a reply, a question, tests, a failure). */
export const isEvent = (w: AutoWhen): w is { kind: ThreadEvent; asks?: true } => EVENTS.includes(w.kind);
/** Whether a trigger fires on a thread's question, alone or beside what else it waits for. */
export const firesOnAsks = (w: AutoWhen) => w.kind === "asks" || w.kind === "trouble" || (isEvent(w) && !!w.asks);
/** Whether a spec acts on a thread or a project (a send or a start), so it needs the user's consent. */
export const acts = (s: Pick<UnifiedRuleSpec, "then">) => s.then.some((t) => t.kind === "send" || t.kind === "start");
/** A rule's Watch Lane: an action is an automation; else how it reaches you. */
export const laneOf = (s: UnifiedRuleSpec): Lane => (acts(s) ? "automation" : s.then[0].kind === "call" ? "call" : "notify");
/** The rule's tail ("→ call me" after a send or a start), if it has one. */
export const tailOf = (s: UnifiedRuleSpec): AutoTail | null => (s.then.length > 1 ? (s.then[1] as AutoTail) : null);

/** What validating a spec needs: the caller's open threads and projects, and now. */
export type SpecContext = { threads: { id: string; handle: string }[]; projects: string[]; now: number };

const text = (x: unknown, max: number) => (typeof x === "string" && x.trim().length > 0 && [...x.trim()].length <= max ? x.trim() : null);

/**
 * A spec as given (a request's body), checked and made canonical, or why not, in a line for the phone. Every thread it
 * names must be one of the caller's open threads, and every project one of theirs (an id from anywhere else is "not
 * open", never told apart from one that closed), so no other account's ids are ever read or echoed.
 */
export function checkSpec(x: unknown, ctx: SpecContext): { spec: UnifiedRuleSpec } | { error: string } {
  if (!record(x)) return { error: "spec must be an object" };
  const open = new Set(ctx.threads.map((t) => t.id));
  const gone = { error: "That thread isn't open any more." };
  const project = (p: unknown) => (typeof p === "string" ? (ctx.projects.find((q) => q.toLowerCase() === p.trim().toLowerCase()) ?? null) : null);
  // Scope.
  const sc = x.scope;
  let scope: AutoScope;
  if (!record(sc)) return { error: "scope is required" };
  if (sc.kind === "threads") {
    if (!Array.isArray(sc.ids) || !sc.ids.length || sc.ids.length > AUTO_THREADS_MAX || !sc.ids.every((i: unknown) => typeof i === "string")) return { error: `scope.ids must list 1 to ${AUTO_THREADS_MAX} threads` };
    const ids = [...new Set(sc.ids as string[])];
    if (!ids.every((i) => open.has(i))) return gone;
    if (sc.all !== undefined && typeof sc.all !== "boolean") return { error: "scope.all must be true or false" };
    scope = { kind: "threads", ids, ...(sc.all && ids.length > 1 ? { all: true } : {}) };
  } else if (sc.kind === "project") {
    const p = project(sc.project);
    if (!p) return { error: "That project isn't one of yours." };
    scope = { kind: "project", project: p };
  } else if (sc.kind === "all") scope = { kind: "all" };
  else return { error: "scope.kind must be threads, project or all" };
  // When.
  const wh = x.when;
  let when: AutoWhen;
  if (!record(wh)) return { error: "when is required" };
  if (EVENTS.includes(wh.kind)) {
    if (wh.asks !== undefined && typeof wh.asks !== "boolean") return { error: "when.asks must be true or false" };
    // Asks and trouble fire on a question already.
    const asks = !!wh.asks && wh.kind !== "asks" && wh.kind !== "trouble";
    if (asks && scope.kind === "threads" && scope.all) return { error: "Also when it asks can't wait for every thread." };
    when = { kind: wh.kind, ...(asks ? { asks: true } : {}) };
  }
  else if (wh.kind === "running_zero") {
    if (scope.kind !== "project") return { error: "Nothing running needs a project." };
    if (wh.settleMs !== undefined && !(finite(wh.settleMs) && wh.settleMs >= 30_000 && wh.settleMs <= 3_600_000)) return { error: "when.settleMs must be from 30 seconds to an hour (ms)" };
    when = { kind: "running_zero", ...(wh.settleMs !== undefined ? { settleMs: wh.settleMs } : {}) };
  } else if (wh.kind === "at") {
    if (!finite(wh.at) || wh.at <= ctx.now || wh.at > ctx.now + AUTO_AHEAD_MS) return { error: "when.at must be a time in the next 7 days (ms)" };
    when = { kind: "at", at: wh.at };
  } else if (wh.kind === "every") {
    const days = Array.isArray(wh.days) ? [...new Set(wh.days as unknown[])] : [];
    if (!days.length || !days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) return { error: "when.days must be weekdays, 0 (Sunday) to 6" };
    if (typeof wh.time !== "string" || !CLOCK.test(wh.time)) return { error: "when.time must be HH:MM" };
    when = { kind: "every", days: (days as number[]).sort(), time: wh.time };
  } else return { error: "when.kind must be replies, asks, tests, fails, trouble, running_zero, at or every" };
  // And.
  const and: AutoCond[] = [];
  if (x.and !== undefined) {
    if (!Array.isArray(x.and) || x.and.length > AUTO_CONDS_MAX) return { error: `and must list at most ${AUTO_CONDS_MAX} conditions` };
    for (const c of x.and) {
      if (!record(c)) return { error: "each condition must be an object" };
      if (c.kind === "judge") {
        const prompt = text(c.prompt, AUTO_PROMPT_MAX);
        if (!prompt) return { error: `a judge's prompt must be 1 to ${AUTO_PROMPT_MAX} characters` };
        and.push({ kind: "judge", prompt });
      } else if (c.kind === "needs_you") and.push({ kind: "needs_you" });
      else if (c.kind === "has_unread_replies") {
        if (c.threadId !== undefined && (typeof c.threadId !== "string" || !open.has(c.threadId))) return gone;
        if (c.threadId === undefined && scope.kind !== "threads") return { error: "Unread replies need a thread." };
        and.push({ kind: "has_unread_replies", ...(c.threadId !== undefined ? { threadId: c.threadId } : {}) });
      } else if (c.kind === "not_before") {
        if (!finite(c.at)) return { error: "not_before.at must be a time (ms)" };
        and.push({ kind: "not_before", at: c.at });
      } else return { error: "a condition's kind must be judge, needs_you, has_unread_replies or not_before" };
    }
  }
  const judged = and.some((c) => c.kind === "judge" || c.kind === "needs_you");
  if (judged && !(isEvent(when) && when.kind !== "asks")) return { error: "An AI check reads a thread's reply, so it needs When it replies, tests, fails or has trouble." };
  if (and.filter((c) => c.kind === "judge" || c.kind === "needs_you").length > 1) return { error: "One AI check per rule." };
  // Then.
  if (!Array.isArray(x.then) || x.then.length < 1 || x.then.length > 2) return { error: "then must be 1 or 2 steps" };
  const then: AutoStep[] = [];
  for (const [i, s] of (x.then as unknown[]).entries()) {
    if (!record(s)) return { error: "each step must be an object" };
    if (i === 1 && then[0].kind !== "send" && then[0].kind !== "start") return { error: "A second step only follows a send or a start." };
    if (i === 1 && s.kind !== "call" && s.kind !== "notify") return { error: "The second step must be call or notify." };
    if (s.kind === "call") {
      if (s.ringThroughQuiet !== undefined && typeof s.ringThroughQuiet !== "boolean") return { error: "ringThroughQuiet must be true or false" };
      then.push({ kind: "call", ...(s.ringThroughQuiet ? { ringThroughQuiet: true } : {}) });
    } else if (s.kind === "notify") then.push({ kind: "notify" });
    else if (s.kind === "send") {
      if (typeof s.threadId !== "string" || !open.has(s.threadId)) return gone;
      const message = text(s.message, AUTO_MESSAGE_MAX);
      if (!message) return { error: `A message must be 1 to ${AUTO_MESSAGE_MAX} characters.` };
      then.push({ kind: "send", threadId: s.threadId, message });
    } else if (s.kind === "start") {
      const p = project(s.project);
      if (!p) return { error: "That project isn't one of yours." };
      const message = text(s.message, AUTO_MESSAGE_MAX);
      if (!message) return { error: `A message must be 1 to ${AUTO_MESSAGE_MAX} characters.` };
      if (s.title !== undefined && !text(s.title, AUTO_TITLE_MAX)) return { error: `A title must be 1 to ${AUTO_TITLE_MAX} characters.` };
      if (s.placeId !== undefined && typeof s.placeId !== "string") return { error: "placeId must be a string" };
      then.push({ kind: "start", project: p, message, ...(s.title !== undefined ? { title: text(s.title, AUTO_TITLE_MAX)! } : {}), ...(s.placeId ? { placeId: s.placeId } : {}) });
    } else return { error: "a step's kind must be call, notify, send or start" };
  }
  if (isEvent(when) && when.asks && acts({ then })) return { error: "Also when it asks can lead only to a call or a notification." };
  if (judged && acts({ then })) return { error: "An AI check can lead only to a call or a notification." };
  // Lifetime.
  const lt = x.lifetime;
  let lifetime: AutoLifetime;
  if (lt === undefined || (record(lt) && lt.kind === "once")) {
    const forMs = record(lt) ? lt.forMs : undefined;
    if (forMs !== undefined && !(finite(forMs) && forMs >= 60_000 && forMs <= AUTO_AHEAD_MS)) return { error: "lifetime.forMs must be from a minute to 7 days (ms)" };
    lifetime = { kind: "once", ...(forMs !== undefined ? { forMs } : {}) };
  } else if (record(lt) && lt.kind === "standing") {
    if (when.kind === "at") return { error: "A one-off time happens once: choose once, or a repeating time." };
    lifetime = { kind: "standing" };
  } else return { error: "lifetime.kind must be once or standing" };
  // Consent: a send or a start goes only with the user's own yes (a tap, Face ID, or a spoken yes to its readback).
  const cn = x.consent;
  const consent = record(cn) && (cn.via === "tap" || cn.via === "faceid" || cn.via === "voice") ? { via: cn.via as Consent["via"] } : undefined;
  if (acts({ then }) && !consent) return { error: "A send or a start needs your OK: consent.via must be tap, faceid or voice." };
  return { spec: { scope, when, ...(and.length ? { and } : {}), then, lifetime, ...(consent ? { consent } : {}) } };
}

/** Every thread id a spec names (its scope, its conditions, a send's): for isolation checks and Watching's `threadIds`. */
export function threadIdsOf(s: UnifiedRuleSpec): string[] {
  const ids = [
    ...(s.scope.kind === "threads" ? s.scope.ids : []),
    ...(s.and ?? []).flatMap((c) => (c.kind === "has_unread_replies" && c.threadId ? [c.threadId] : [])),
    ...s.then.flatMap((t) => (t.kind === "send" ? [t.threadId] : [])),
  ];
  return [...new Set(ids)];
}

// --- what a rule says (built in code: the Watch Lane's badge, Watching's sentence, the parser's readback) ---

const pad = (n: number) => String(n).padStart(2, "0");
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const clip = (s: string, n: number) => ([...s].length <= n ? s : `${[...s].slice(0, n - 1).join("").trimEnd()}…`);
const firstWords = (s: string, n = 1) => s.trim().split(/\s+/).slice(0, n).join(" ").replace(/[.,;:!?]+$/, "");

/** A time on the phone's clock ("18:00"), or UTC's with no zone. */
export function clockAt(at: number, zone: string | null): string {
  const c = clockOf(at, zone ?? "UTC");
  return `${pad(c.hour)}:${pad(c.minute)}`;
}

function daysSaid(days: number[]): string {
  const k = [...days].sort().join("");
  if (k === "0123456") return "Daily";
  if (k === "12345") return "Weekdays";
  if (k === "06") return "Weekends";
  return days.map((d) => DAY_NAMES[d]).join(", ");
}

/** Whether a judge's prompt asks "is it ready for me to test", which reads as such. */
const readyToTest = (prompt: string) => /\bready\b.*\btest/i.test(prompt);

/** What a thread event reads as on a badge. */
const EVENT_SHORT: Record<ThreadEvent, string> = { replies: "Replies", asks: "Asks", tests: "Tests pass", fails: "Fails", trouble: "Fails or asks" };

export type Names = { thread: (id: string) => string; zone: string | null };

/**
 * The badge a thread row and Watching show (`shortLabel`): "Replies → Call me", "Ready to test → Notify",
 * "18:00 unread → summarise → Call", "driver: 0 running → Start \"consolidate them\"".
 */
export function shortLabel(s: UnifiedRuleSpec, n: Names): string {
  const judge = s.and?.find((c) => c.kind === "judge") as { prompt: string } | undefined;
  const unread = s.and?.some((c) => c.kind === "has_unread_replies");
  let trigger: string;
  const w = s.when;
  if (judge) trigger = readyToTest(judge.prompt) ? "Ready to test" : clip(judge.prompt.replace(/^(is|it'?s|when)\s+/i, "").replace(/^./, (c) => c.toUpperCase()), 24);
  else if (s.and?.some((c) => c.kind === "needs_you")) trigger = "Needs you";
  else if (isEvent(w)) trigger = s.scope.kind === "threads" && s.scope.all ? `All ${s.scope.ids.length} ${w.kind === "replies" ? "reply" : EVENT_SHORT[w.kind].toLowerCase()}` : EVENT_SHORT[w.kind];
  else if (w.kind === "running_zero") trigger = `${s.scope.kind === "project" ? s.scope.project : "All"}: 0 running`;
  else if (w.kind === "at") trigger = clockAt(w.at, n.zone);
  else trigger = `${daysSaid(w.days)} ${w.time}`;
  if (isEvent(w) && w.asks) trigger = `Asks or ${trigger.replace(/^./, (c) => c.toLowerCase())}`;
  if (unread) trigger += " unread";
  const steps = s.then.map((t, i) => {
    if (t.kind === "call") return i === 0 ? "Call me" : "Call";
    if (t.kind === "notify") return "Notify";
    if (t.kind === "send") return s.then.length > 1 ? firstWords(t.message).toLowerCase() : `Send "${clip(t.message, 24)}"`;
    return `Start "${clip(t.message, 24)}"`;
  });
  return [trigger, ...steps].join(" → ");
}

/** "Billing", "Billing and Docs", "3 threads". */
function threadsSaid(ids: string[], n: Names, all = false): string {
  if (ids.length === 1) return n.thread(ids[0]);
  if (ids.length === 2) return `${n.thread(ids[0])} and ${n.thread(ids[1])}`;
  return all ? `all ${ids.length} threads` : `any of ${ids.length} threads`;
}

/** The sentence Watching shows and the parser reads back: "When Billing replies, call me." */
export function sentenceOf(s: UnifiedRuleSpec, n: Names): string {
  const w = s.when;
  const scope = s.scope;
  const who = scope.kind === "threads" ? threadsSaid(scope.ids, n, scope.all) : scope.kind === "project" ? `a thread in ${scope.project}` : "any thread";
  const plural = scope.kind === "threads" && scope.all && scope.ids.length > 1;
  const judge = s.and?.find((c) => c.kind === "judge") as { prompt: string } | undefined;
  // Beside what else it waits for, said first: "When Billing asks you something or replies".
  const asks = isEvent(w) && w.asks ? "asks you something or " : "";
  let head: string;
  if (judge) head = `When ${who} ${asks}${judge.prompt.replace(/^(when|if)\s+/i, "").replace(/[.?!]+$/, "")} (checked by AI)`;
  else if (s.and?.some((c) => c.kind === "needs_you")) head = `When ${who} ${asks}needs you (checked by AI)`;
  else if (isEvent(w)) {
    const verb: Record<ThreadEvent, string> = plural
      ? { replies: "have all replied", asks: "have all asked", tests: "all pass their tests", fails: "have all failed", trouble: "all fail or ask" }
      : { replies: "replies", asks: "asks you something", tests: "passes its tests", fails: "fails", trouble: "fails or asks you something" };
    head = `When ${who} ${asks}${verb[w.kind]}`;
  } else if (w.kind === "running_zero") head = `When nothing is running in ${scope.kind === "project" ? scope.project : "any project"}`;
  else if (w.kind === "at") head = `At ${clockAt(w.at, n.zone)}`;
  else head = `${daysSaid(w.days) === "Daily" ? "Every day" : daysSaid(w.days)} at ${w.time}`;
  const unread = s.and?.find((c) => c.kind === "has_unread_replies") as { threadId?: string } | undefined;
  if (unread) {
    const on = unread.threadId ? n.thread(unread.threadId) : scope.kind === "threads" ? threadsSaid(scope.ids, n) : "a thread";
    head += `, if ${on} has replies you haven't read`;
  }
  const nb = s.and?.find((c) => c.kind === "not_before") as { at: number } | undefined;
  if (nb) head += `, not before ${clockAt(nb.at, n.zone)}`;
  const steps = s.then.map((t, i) => {
    const tail = i > 0 ? (t.kind === "call" ? "call me when it replies" : "send a notification when it replies") : "";
    if (tail) return tail;
    if (t.kind === "call") return "call me";
    if (t.kind === "notify") return "send a notification";
    if (t.kind === "send") return `send ${n.thread(t.threadId)} “${t.message}”`;
    return `start a new thread in ${t.project}: “${t.message}”`;
  });
  const life = s.lifetime.kind === "standing" ? " Every time." : "";
  return `${head}, ${steps.join(", then ")}.${life}`;
}

// --- plain English, read in code (zero model calls) ---

export type ParseContext = SpecContext & { zone: string | null };
export type Parsed = { ok: true; spec: UnifiedRuleSpec; readback: string; needsConsent: boolean } | { ok: false; error: string };

/** "6pm", "18:00", "6" (the evening), as a 24-hour "HH:MM". */
function hhmm(h: Heard): string {
  let hour = h.hour;
  if (h.half === "pm" && hour < 12) hour += 12;
  else if (h.half === "am" && hour === 12) hour = 0;
  else if (h.half === null && hour <= 12 && hour < 7) hour += 12;
  return `${pad(hour)}:${pad(h.minute)}`;
}

/** The next instant `time` falls on the clock in `zone` after `now`. */
export function nextClock(time: string, zone: string | null, now: number): number {
  const z = zone ?? "UTC";
  const today = clockOf(now, z).date;
  const at = instantOf(today, time, z);
  return at > now ? at : instantOf(nextDate(today), time, z);
}

/** A quoted message: in double quotes, or in single ones at a word's edges (an apostrophe, "haven’t", is between letters). */
const QUOTED = /["“”]([^"“”]{1,2000})["“”]|(?<![\p{L}\p{N}])['‘’](.{1,2000}?)['‘’](?![\p{L}\p{N}])/u;
/** A thread replying, and one asking, as `parseRule` hears them. */
const REPLIES = /\brepl(?:y|ies|ied)\b|\bfinish(?:es|ed)?\b|\b(?:is|are) done\b|\bresponds?\b|\bwraps up\b|\bcompletes?\b/;
const ASKS = /\basks?\b|\bhas a question\b/;
/** Text as `parseRule` compares it: lower case, its quote marks straight. */
const plain = (x: string) => x.toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'");

/**
 * A rule in plain English, read in code: the four workflows' ways of saying them ("When Billing replies, call me",
 * "Notify me when Onboarding is ready for me to test", "When threads running in driver = 0, start a new thread to
 * consolidate them", "At 6pm if Billing has unread replies, message it to summarise your work then call me"). Threads and
 * projects by their names as the account has them; anything it can't place is "couldn't read", never guessed.
 */
export function parseRule(said: string, ctx: ParseContext): Parsed {
  const raw = said.trim().replace(/\s+/g, " ");
  if (!raw || raw.length > 500) return { ok: false, error: "Say what should happen, in a sentence." };
  const q = QUOTED.exec(raw);
  const quoted = (q?.[1] ?? q?.[2])?.trim() || null;
  const s = ` ${plain(raw).replace(/[.!]+$/, "")} `;
  /** The quote, when it's in `step`, the words of the sentence a step was read from. */
  const quotedIn = (step: string) => (quoted && step.includes(plain(quoted)) ? quoted : null);
  // Threads by name, the longest first, so "Billing API" wins over "Billing".
  const byName = [...ctx.threads].sort((a, b) => b.handle.length - a.handle.length);
  const named: { id: string; handle: string; at: number }[] = [];
  let rest = s;
  for (const t of byName) {
    const key = t.handle.toLowerCase().trim();
    if (!key) continue;
    const at = rest.search(new RegExp(`(?<![\\w-])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`));
    if (at < 0) continue;
    named.push({ ...t, at });
    rest = rest.slice(0, at) + " ".repeat(key.length) + rest.slice(at + key.length);
  }
  named.sort((a, b) => a.at - b.at);
  const projectNamed = (re: RegExp) => {
    const m = re.exec(s);
    if (!m) return null;
    return ctx.projects.find((p) => p.toLowerCase() === m[1]) ?? null;
  };
  // Then: the steps, in order.
  const steps: AutoStep[] = [];
  const parts = s.split(/,? (?:and )?then |, and | and call me| and notify me/).map((p) => p.trim());
  if (/ and call me/.test(s) && !parts.some((p) => /\bcall me\b/.test(p))) parts.push("call me");
  if (/ and notify me/.test(s) && !parts.some((p) => /\bnotify me\b/.test(p))) parts.push("notify me");
  const firstThread = named[0] ?? null;
  for (const p of parts) {
    const send = /\b(?:message|send|tell|ask|nudge) (?:it|them|that thread|[\w .'-]+?) (?:to |saying |with |: ?)(.+)$/.exec(p) ?? /\bsend "?(.+?)"? to (?:it|[\w .'-]+)$/.exec(p);
    const start = /\bstart (?:a )?new thread(?: in ([\w.-]+))?(?: (?:to|saying|that says|with|asking it to)|:)? ?(.*)$/.exec(p);
    if (start) {
      const message = (quotedIn(start[0]) ?? start[2].replace(/^"|"$/g, "").trim()) || null;
      const project = (start[1] && ctx.projects.find((q) => q.toLowerCase() === start[1])) || projectNamed(/\b(?:running|working) in ([\w.-]+)/) || projectNamed(/\bin ([\w.-]+)\b/);
      if (!message) return { ok: false, error: "What should the new thread be asked to do?" };
      if (!project) return { ok: false, error: "Which project should it start in?" };
      steps.push({ kind: "start", project, message });
    } else if (send && !/\bcall me\b|\bnotify me\b/.test(send[0].slice(0, 12))) {
      const target = named.find((t) => p.includes(t.handle.toLowerCase())) ?? firstThread;
      if (!target) return { ok: false, error: "Which thread should get the message?" };
      const message = (quotedIn(send[0]) ?? send[1].replace(/^"|"$/g, "")).trim();
      if (!message) return { ok: false, error: "What should the message say?" };
      steps.push({ kind: "send", threadId: target.id, message });
    } else if (/\bcall me\b|\bring me\b|\bphone me\b/.test(p)) steps.push({ kind: "call", ...(/\beven (?:at night|when quiet|if quiet)\b|\bring through\b/.test(p) ? { ringThroughQuiet: true } : {}) });
    else if (/\bnotify me\b|\bsend me a notification\b|\bping me\b|\blet me know\b|\btell me\b|\balert me\b/.test(p)) steps.push({ kind: "notify" });
  }
  if (!steps.length) return { ok: false, error: "Say what should happen: call me, notify me, message a thread, or start a new thread." };
  if (steps.length > 2) steps.length = 2;
  // When.
  let when: AutoWhen | null = null;
  let scope: AutoScope | null = null;
  const and: AutoCond[] = [];
  const zero = /\b(?:threads? )?(?:running|working) in ([\w.-]+) (?:=|==|is|are|equals|goes to|drops to|hits|reaches|gets to) (?:0|zero|none|nothing)\b/.exec(s)
    ?? /\b(?:nothing|no threads?|none) (?:is |are )?(?:running|working) in ([\w.-]+)\b/.exec(s)
    ?? /\b([\w.-]+) (?:is|goes) idle\b/.exec(s);
  const zeroProject = zero ? ctx.projects.find((p) => p.toLowerCase() === zero[1]) : undefined;
  if (zero && zeroProject) {
    when = { kind: "running_zero" };
    scope = { kind: "project", project: zeroProject };
  } else if (zero && !named.length) return { ok: false, error: `${zero[1]} isn't one of your projects.` };
  const time = /\b(?:at|by|around) ([0-9]{1,2}(?:[:.][0-9]{2})? ?(?:am|pm)?|noon|midnight)\b/.exec(s);
  const every = /\b(every day|daily|each day|every weekday|weekdays|on weekdays|every evening|every morning)\b/.exec(s);
  if (!when && time) {
    const h = parseClock(time[1]);
    if (!h) return { ok: false, error: "I couldn't read that time." };
    const t = hhmm(h);
    when = every ? { kind: "every", days: /weekday/.test(every[1]) ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6], time: t } : { kind: "at", at: nextClock(t, ctx.zone, ctx.now) };
  }
  if (/\bhas (?:unread replies|replies i haven'?t read|unread|anything unread|new replies i haven'?t read)\b|\bunread repl/.test(s)) {
    if (!firstThread) return { ok: false, error: "Which thread's unread replies?" };
    and.push({ kind: "has_unread_replies", threadId: firstThread.id });
  }
  if (!when) {
    const ready = /\b(?:is|it'?s|gets) (ready (?:for (?:me|us) )?to (?:test|try|review)|ready for (?:review|testing|me))\b/.exec(s);
    const judgeWords = /\bwhen (?:it|[\w .'-]+?) (?:says|thinks|reports|claims) (.+?)(?:,|$)/.exec(s);
    // The app's own two checks, in its words however they're said (reader.ts `PRESETS`).
    if (ready) {
      when = { kind: "replies" };
      and.push({ kind: "judge", prompt: /review/.test(ready[1]) ? `is ${ready[1]}` : "is ready for me to test" });
    } else if (judgeWords) {
      when = { kind: "replies" };
      const says = judgeWords[1].trim();
      and.push({ kind: "judge", prompt: /^(?:that )?(?:it'?s|it is|the work is|the work'?s) (?:all )?(?:done|finished|complete)$/.test(says) ? "says the work is complete" : `says ${says}` });
    } else if (/\bneeds (?:me|my input|you|my attention)\b/.test(s)) {
      when = { kind: "replies" };
      and.push({ kind: "needs_you" });
    } else if (/\b(?:fails or asks|has trouble|gets stuck)\b/.test(s)) when = { kind: "trouble" };
    else if (/\btests? pass|\bpasses (?:its |the )?tests\b/.test(s)) when = { kind: "tests" };
    else if (/\bfails?\b|\bbreaks\b|\berrors?\b/.test(s)) when = { kind: "fails" };
    else if (ASKS.test(s)) when = { kind: REPLIES.test(s) && !acts({ then: steps }) ? "replies" : "asks" };
    else if (REPLIES.test(s)) when = { kind: "replies" };
  }
  if (!when) return { ok: false, error: "Say when: a thread replies, is ready to test, nothing is running in a project, or a time." };
  // The threads it watches: those named before the steps (a send's target alone is the scope of a time trigger).
  if (!scope) {
    if (named.length) {
      const watched = when.kind === "at" || when.kind === "every" ? named.slice(0, 1) : named.filter((t) => !steps.some((x) => x.kind === "send" && x.threadId === t.id) || named.length === 1);
      const ids = (watched.length ? watched : named).map((t) => t.id);
      scope = { kind: "threads", ids, ...(ids.length > 1 && /\b(?:all|both|every one|each)\b/.test(s) ? { all: true } : {}) };
    } else if (when.kind === "at" || when.kind === "every") scope = { kind: "all" };
    else {
      const p = projectNamed(/\bin ([\w.-]+)\b/) ?? projectNamed(/\b(?:any|a) ([\w.-]+) thread\b/);
      if (p) scope = { kind: "project", project: p };
      else if (/\b(?:any|a) thread\b|\banything\b/.test(s)) scope = { kind: "all" };
      else return { ok: false, error: "Which thread? Say its name as it shows in the app." };
    }
  }
  // A reply waited for takes in a question too, as the app's own watches do; anything narrower only when it's said.
  if (isEvent(when) && when.kind !== "asks" && when.kind !== "trouble" && !acts({ then: steps }) && !(scope.kind === "threads" && scope.all) && ((when.kind === "replies" && !and.length) || ASKS.test(s))) when.asks = true;
  const standing = /\b(?:every time|whenever|each time|always|every reply|keep watching)\b/.test(s) || when.kind === "every";
  const draft = { scope, when, ...(and.length ? { and } : {}), then: steps, lifetime: standing ? { kind: "standing" } : { kind: "once" }, ...(acts({ then: steps }) ? { consent: { via: "tap" } } : {}) };
  const checked = checkSpec(draft, ctx);
  if ("error" in checked) return { ok: false, error: checked.error };
  const needsConsent = acts(checked.spec);
  // The consent above only let it through the check: the phone sends the user's own tap with the spec.
  const spec = needsConsent ? { ...checked.spec, consent: undefined } : checked.spec;
  delete spec.consent;
  const names: Names = { thread: (id) => ctx.threads.find((t) => t.id === id)?.handle ?? "that thread", zone: ctx.zone };
  return { ok: true, spec, readback: sentenceOf(checked.spec, names), needsConsent };
}

/** What the Rule Builder's chips offer, for a phone that builds its sentence from what this brain can do. */
export const RULE_OPTIONS = {
  scope: ["threads", "project", "all"],
  when: ["replies", "asks", "tests", "fails", "trouble", "running_zero", "at", "every"],
  and: ["judge", "needs_you", "has_unread_replies", "not_before"],
  then: ["call", "notify", "send", "start"],
  tail: ["call", "notify"],
  lifetime: ["once", "standing"],
} as const;

/**
 * The older sheet's request as a spec (`POST /api/rules` with `ids`, or `lifetime: "standing"`): several threads (`all`
 * for once every one has), what it waits for and what it does, once (for `forMs`) or standing. Null for a request that's
 * neither, which the older path answers as before.
 */
export function specFromSheet(body: Record<string, unknown>): Record<string, unknown> | null {
  const ids = Array.isArray(body.ids) ? body.ids : null;
  const standing = body.lifetime === "standing";
  if (!ids && !standing) return null;
  const when = typeof body.when === "string" ? body.when : "replies";
  return {
    scope: { kind: "threads", ids: ids ?? [body.id], ...(body.all === true ? { all: true } : {}) },
    when: { kind: when, ...(when === "replies" && body.all !== true ? { asks: true } : {}) },
    then: [{ kind: body.then === "notify" ? "notify" : "call" }],
    lifetime: standing ? { kind: "standing" } : { kind: "once", ...(typeof body.forMs === "number" ? { forMs: body.forMs } : {}) },
  };
}
