// Walk: a per-user, append-only numbered cursor over a frozen list of items (docs/launch/walk.md).
// Supports both `kind: "thread"` (step-by-step thread rundowns) and `kind: "reply_chunk"` (Point by Point walkthrough
// of a single long agent reply, capturing answers per chunk into bundled Drafts). Pure: no I/O, no SQLite.
import { tappedReplies } from "./drafts.ts";
import { parseSince } from "./zone.ts";

/** Supported ordering modes for a thread walk. */
export const WALK_ORDER_VALUES = ["project", "recent", "oldest", "urgency", "started", "started_oldest"] as const;
export type WalkOrder = (typeof WALK_ORDER_VALUES)[number];

/** Which threads a thread walk covers (`since` and skill preferences join here cleanly). */
export type WalkScope = {
  filter: string;
  project: string | null;
  since?: string | null;
  sinceMs?: number | null;
  order?: WalkOrder;
  running?: "exclude" | "last" | "include";
  skillId?: string | null;
};

/**
 * A persisted walk in `Store` (`walks` table).
 * - `ids`: item IDs in frozen order; number = index + 1. Append-only so existing numbers never shift.
 * - `told`: item IDs Driver has actually presented to the user (delivery-gated via `whenSaid`).
 * - `at`: 0-based cursor of the currently focused slot (-1 before any slot has been presented).
 * - `reached`: the furthest slot `next` or `goto` has taken the user to (absent in walks saved before 1 December: `at`).
 *   Back behind it, `next` goes on in number order up to it, heard or not, before it skips heard slots again.
 * - `parked`: item IDs bookmarked by the user for desk review later, without changing the thread.
 * - `conversationId`: where the walk was last touched (not its identity: walks outlive a single conversation).
 */
export type Walk = {
  v: 1;
  kind: "thread";
  scope: WalkScope;
  ids: string[];
  told: string[];
  at: number;
  reached?: number;
  parked: string[];
  conversationId: string | null;
};

/** Walks untouched for this long are pruned when a walk is read or saved. */
export const WALK_KEPT_MS = 7 * 24 * 3600_000;

/** Canonical key for matching whether two scopes cover the same slice. */
export const scopeKey = (scope: WalkScope): string => {
  const base = `${scope.filter}|${scope.project ?? ""}`;
  const extra = [
    scope.since ? `since=${scope.since.toLowerCase().trim()}` : "",
    scope.order && scope.order !== "project" ? `order=${scope.order}` : "",
    scope.running && scope.running !== "exclude" ? `running=${scope.running}` : "",
    scope.skillId && scope.skillId !== "builtin.rundown" ? `skill=${scope.skillId}` : "",
  ].filter(Boolean);
  return extra.length ? `${base}|${extra.join("&")}` : base;
};

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const WORD_NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, fourteen: 14, thirty: 30 };

/**
 * Parses a walk's `since` window: compact skill tokens (`"1h"`, `"24h"`, `"2d"`, `"7d"`, `"30m"`), rolling day/week
 * phrases (`"the past day"`, `"last 2 days"`, `"last week"`), and every phrase `parseSince` already understands
 * (`"this morning"`, `"today"`, `"yesterday"`, `"last hour"`, `"my last call"`, `"lunch"`).
 */
export function parseWalkSince(said: string | null | undefined, zone: string, now: number, last: number | null): number | null {
  if (typeof said !== "string") return null;
  const s = said.toLowerCase().replace(/\s+/g, " ").trim();
  if (!s) return null;
  const compact = /^(\d{1,3})\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)$/.exec(s);
  if (compact) {
    const n = Number(compact[1]);
    if (n <= 0) return null;
    const u = compact[2]!;
    const ms = u.startsWith("m") ? n * 60_000 : u.startsWith("h") ? n * HOUR_MS : u.startsWith("w") ? n * 7 * DAY_MS : n * DAY_MS;
    return Math.floor((now - ms) / 60_000) * 60_000;
  }
  const rolling = /^(?:in |within |over )?(?:the )?(?:last|past) (?:(a|an|one|two|three|four|five|six|seven|fourteen|thirty|\d{1,2}) )?(day|days|week|weeks)$/.exec(s);
  if (rolling) {
    const rawN = rolling[1];
    const n = rawN ? (WORD_NUM[rawN] ?? Number(rawN)) : 1;
    if (!Number.isFinite(n) || n <= 0 || n > 90) return null;
    const ms = rolling[2]!.startsWith("week") ? n * 7 * DAY_MS : n * DAY_MS;
    return Math.floor((now - ms) / 60_000) * 60_000;
  }
  const parsed = parseSince(s, zone, now, last);
  return typeof parsed === "number" ? parsed : null;
}

/** Parses a legacy `rundowns.scope` string (`"all|driver"` or `"starred|"`). */
export function parseScopeKey(raw: string): WalkScope {
  const i = raw.indexOf("|");
  if (i < 0) return { filter: raw || "all", project: null };
  const filter = raw.slice(0, i) || "all";
  const project = raw.slice(i + 1) || null;
  return { filter, project };
}

/** Lenient parser for stored `walks.walk` JSON; returns null on corrupt or unknown-version rows. */
export function parseWalk(raw: string): Walk | null {
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || v.v !== 1 || v.kind !== "thread") return null;
    if (!v.scope || typeof v.scope.filter !== "string") return null;
    if (!Array.isArray(v.ids) || !Array.isArray(v.told)) return null;
    const ids = v.ids.filter((x: unknown): x is string => typeof x === "string");
    const idSet = new Set(ids);
    const told = v.told.filter((x: unknown): x is string => typeof x === "string" && idSet.has(x));
    const parked = Array.isArray(v.parked) ? v.parked.filter((x: unknown): x is string => typeof x === "string" && idSet.has(x)) : [];
    const at = typeof v.at === "number" && Number.isInteger(v.at) && v.at >= -1 && v.at < ids.length ? v.at : -1;
    const reached = typeof v.reached === "number" && Number.isInteger(v.reached) && v.reached > at && v.reached < ids.length ? v.reached : undefined;
    const project = typeof v.scope.project === "string" && v.scope.project ? v.scope.project : null;
    const since = typeof v.scope.since === "string" && v.scope.since ? v.scope.since : undefined;
    const sinceMs = typeof v.scope.sinceMs === "number" && Number.isFinite(v.scope.sinceMs) ? v.scope.sinceMs : undefined;
    const order = typeof v.scope.order === "string" && (WALK_ORDER_VALUES as readonly string[]).includes(v.scope.order) ? (v.scope.order as WalkOrder) : undefined;
    const running = v.scope.running === "exclude" || v.scope.running === "last" || v.scope.running === "include" ? v.scope.running : undefined;
    const skillId = typeof v.scope.skillId === "string" && v.scope.skillId ? v.scope.skillId : undefined;
    const conversationId = typeof v.conversationId === "string" && v.conversationId ? v.conversationId : null;
    const scope: WalkScope = {
      filter: v.scope.filter,
      project,
      ...(since ? { since } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(order ? { order } : {}),
      ...(running ? { running } : {}),
      ...(skillId ? { skillId } : {}),
    };
    return { v: 1, kind: "thread", scope, ids, told, at, ...(reached !== undefined ? { reached } : {}), parked, conversationId };
  } catch {
    return null;
  }
}

/** Migrates a legacy `rundowns` row (`{ scope, ids, told }`) into a `Walk`. */
export function fromLegacyRundown(raw: string, conversationId: string): Walk | null {
  try {
    const v = JSON.parse(raw);
    if (typeof v?.scope !== "string" || !Array.isArray(v.ids) || !Array.isArray(v.told)) return null;
    const ids = v.ids.filter((x: unknown): x is string => typeof x === "string");
    const idSet = new Set(ids);
    const told = v.told.filter((x: unknown): x is string => typeof x === "string" && idSet.has(x));
    // Place the cursor at the last told thread (if any), so "next" continues right after it.
    let at = -1;
    for (let i = ids.length - 1; i >= 0; i--) {
      if (told.includes(ids[i]!)) {
        at = i;
        break;
      }
    }
    return { v: 1, kind: "thread", scope: parseScopeKey(v.scope), ids, told, at, parked: [], conversationId: conversationId || null };
  } catch {
    return null;
  }
}

const unique = (xs: readonly string[]): string[] => [...new Set(xs)];

/**
 * Starts or continues a walk for `scope`:
 * - Same scope (and not `fresh`): appends any newly-matching IDs to the end of `ids`, keeping existing numbers, `told`,
 *   `at` and `parked` intact.
 * - New scope (or `fresh`): creates a fresh walk starting before slot 1 (`at: -1`).
 */
export function startWalk(existing: Walk | null, scope: WalkScope, orderedIds: readonly string[], conversationId: string | null, fresh = false): Walk {
  const nextIds = unique(orderedIds);
  if (!fresh && existing && scopeKey(existing.scope) === scopeKey(scope)) {
    const seen = new Set(existing.ids);
    const added = nextIds.filter((id) => !seen.has(id));
    return { ...existing, ids: added.length ? [...existing.ids, ...added] : existing.ids, conversationId };
  }
  return { v: 1, kind: "thread", scope, ids: nextIds, told: [], at: -1, parked: [], conversationId };
}

/** Marks `itemId` as presented in `walk` (idempotent; ignores IDs outside the walk). */
export function markTold(walk: Walk, itemId: string): Walk {
  if (!walk.ids.includes(itemId) || walk.told.includes(itemId)) return walk;
  return { ...walk, told: [...walk.told, itemId] };
}

/** A thread's permanent 1-based number and status in `walk` (or `{}` when not part of it). */
export function numberOf(walk: Walk | null, itemId: string): { n?: number; told?: true; parked?: true } {
  if (!walk) return {};
  const i = walk.ids.indexOf(itemId);
  if (i < 0) return {};
  return {
    n: i + 1,
    ...(walk.told.includes(itemId) ? { told: true as const } : {}),
    ...(walk.parked.includes(itemId) ? { parked: true as const } : {}),
  };
}

/** First open, untold slot index scanning from `from` to the end, then wrapping 0..from-1; -1 when none remains. */
function nextUnheardIndex(walk: Walk, open: ReadonlySet<string>, from: number): number {
  const start = Math.max(0, from);
  for (let i = start; i < walk.ids.length; i++) {
    const id = walk.ids[i]!;
    if (open.has(id) && !walk.told.includes(id)) return i;
  }
  const end = Math.min(start, walk.ids.length);
  for (let i = 0; i < end; i++) {
    const id = walk.ids[i]!;
    if (open.has(id) && !walk.told.includes(id)) return i;
  }
  return -1;
}

/**
 * The slot `next` gives, or -1 when the walk is done. 1 December: at four, the user went back from five, and "next"
 * gave six, as five had been heard. Back behind the furthest slot reached, `next` goes on in number order up to it,
 * heard or not; past it, it skips heard slots, wrapping round to one skipped over.
 */
export function nextIndex(walk: Walk, open: ReadonlySet<string>): number {
  const reached = Math.max(walk.reached ?? walk.at, walk.at);
  for (let i = walk.at + 1; i <= reached; i++) if (open.has(walk.ids[i]!)) return i;
  return nextUnheardIndex(walk, open, walk.at + 1);
}

/** How many open, untold slots remain in `walk`, optionally excluding the slot currently being presented. */
export function remainingCount(walk: Walk, open: ReadonlySet<string>, excludeIndex = -1): number {
  let n = 0;
  for (let i = 0; i < walk.ids.length; i++) {
    if (i === excludeIndex) continue;
    const id = walk.ids[i]!;
    if (open.has(id) && !walk.told.includes(id)) n++;
  }
  return n;
}

export type WalkOp =
  | { go: "next" | "back" | "again" | "park" }
  | { go: "goto"; n: number };

export type StepResult =
  | { kind: "slot"; walk: Walk; index: number; n: number; id: string; remaining: number; parked?: true }
  | { kind: "done"; walk: Walk; total: number; heard: number }
  | { kind: "error"; walk: Walk; error: string };

/** Moves or inspects the walk's cursor against the live set of `open` thread IDs. */
export function stepWalk(walk: Walk, op: WalkOp, open: ReadonlySet<string>, conversationId: string | null = walk.conversationId): StepResult {
  const base: Walk = conversationId === walk.conversationId ? walk : { ...walk, conversationId };
  if (!base.ids.length) return { kind: "done", walk: base, total: 0, heard: 0 };

  switch (op.go) {
    case "next": {
      const reached = Math.max(base.reached ?? base.at, base.at);
      const idx = nextIndex(base, open);
      if (idx < 0) return { kind: "done", walk: base, total: base.ids.length, heard: base.told.length };
      // Wrapped round to a slot skipped earlier: the walk goes on from there, without retracing what came after it.
      const next = { ...base, at: idx, reached: idx > base.at ? Math.max(reached, idx) : idx };
      return { kind: "slot", walk: next, index: idx, n: idx + 1, id: next.ids[idx]!, remaining: remainingCount(next, open, idx) };
    }
    case "back": {
      for (let i = base.at - 1; i >= 0; i--) {
        const id = base.ids[i]!;
        if (open.has(id)) {
          const next = { ...base, at: i, reached: Math.max(base.reached ?? base.at, base.at) };
          return { kind: "slot", walk: next, index: i, n: i + 1, id, remaining: remainingCount(next, open, i) };
        }
      }
      return { kind: "error", walk: base, error: "You're already at the start of the rundown." };
    }
    case "again": {
      if (base.at < 0) return stepWalk(base, { go: "next" }, open, conversationId);
      const id = base.ids[base.at];
      if (!id || !open.has(id)) return { kind: "error", walk: base, error: `Number ${base.at + 1} is no longer open.` };
      return { kind: "slot", walk: base, index: base.at, n: base.at + 1, id, remaining: remainingCount(base, open, base.at) };
    }
    case "goto": {
      const n = op.n;
      if (!Number.isInteger(n) || n < 1 || n > base.ids.length) {
        return { kind: "error", walk: base, error: `The rundown has ${base.ids.length} ${base.ids.length === 1 ? "thread" : "threads"} (1 to ${base.ids.length}).` };
      }
      const idx = n - 1;
      const id = base.ids[idx]!;
      if (!open.has(id)) return { kind: "error", walk: base, error: `Number ${n} is no longer open.` };
      const next = { ...base, at: idx, reached: Math.max(base.reached ?? base.at, base.at, idx) };
      return { kind: "slot", walk: next, index: idx, n, id, remaining: remainingCount(next, open, idx) };
    }
    case "park": {
      if (base.at < 0 || base.at >= base.ids.length) {
        return { kind: "error", walk: base, error: "No thread is in focus yet. Say next to hear the first one." };
      }
      const id = base.ids[base.at]!;
      const parked = base.parked.includes(id) ? base.parked : [...base.parked, id];
      const next = { ...base, parked };
      return { kind: "slot", walk: next, index: base.at, n: base.at + 1, id, remaining: remainingCount(next, open, base.at), parked: true };
    }
  }
}

const CARDINAL: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};
const ORDINAL: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
};
const CURRENT_RE = /^(?:this|the current|current)(?:\s+(?:one|thread|item))?$/;
/** "this one", "the current thread": the thread in front of the user. */
export const isCurrentRef = (spoken: string) => CURRENT_RE.test(spoken.toLowerCase().replace(/[.,!?]+$/g, "").replace(/\s+/g, " ").trim());
const NUMBERED_RE = /^(?:(?:the\s+)?(?:number|no\.?|#|thread|item)\s*)?(\d+)(?:st|nd|rd|th)?(?:\s+(?:one|thread|item))?$/;
const WORD_RE = /^(?:the\s+)?(?:(?:number|no\.?|thread|item)\s+)?([a-z]+)(?:\s+(?:one|thread|item))?$/;

/**
 * Resolves a spoken rundown slot reference ("number 3", "#3", "3", "five", "the third one", "this one") to its stored
 * item ID. Returns null for ordinary thread titles so name matching handles them untouched.
 */
export function resolveSlot(walk: Walk | null, spoken: string): string | null {
  if (!walk || !walk.ids.length) return null;
  const s = spoken.toLowerCase().replace(/[.,!?]+$/g, "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (CURRENT_RE.test(s)) return walk.at >= 0 ? (walk.ids[walk.at] ?? null) : null;
  const num = s.match(NUMBERED_RE);
  if (num) {
    const n = Number(num[1]);
    return n >= 1 && n <= walk.ids.length ? walk.ids[n - 1]! : null;
  }
  const word = s.match(WORD_RE);
  if (word) {
    const w = word[1]!;
    const n = CARDINAL[w] ?? ORDINAL[w];
    if (n && n >= 1 && n <= walk.ids.length) return walk.ids[n - 1]!;
  }
  return null;
}

// --- Point by Point (`kind: "reply_chunk"`): chunked walkthrough of one long agent reply ---

export type ReplyChunk = {
  id: string;
  n: number;
  heading: string | null;
  quote: string;
  text: string;
  question: boolean;
  paragraph: number;
};

export type ReplyAnswer = {
  chunkId: string;
  n: number;
  quote: string;
  text: string;
};

export type ReplyWalk = {
  v: 1;
  kind: "reply_chunk";
  itemId: string;
  handle: string;
  group: string;
  messageId: string;
  skillId: string;
  chunks: ReplyChunk[];
  told: string[];
  at: number;
  skipped: string[];
  answers: ReplyAnswer[];
  conversationId: string | null;
};

const REPLY_CHUNK_QUOTE_MAX = 100;
const REPLY_CHUNKS_MAX = 24;

function cleanChunkText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (m) => {
      const lines = m.split("\n").slice(1, -1).filter((l) => l.trim()).length;
      return `Code block (${lines} ${lines === 1 ? "line" : "lines"}).`;
    })
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function chunkQuote(text: string): string {
  const s = text.replace(/["“”]/g, "'").replace(/\s+/g, " ").trim();
  if (s.length <= REPLY_CHUNK_QUOTE_MAX) return s;
  const cut = s.slice(0, REPLY_CHUNK_QUOTE_MAX);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), REPLY_CHUNK_QUOTE_MAX / 2)).replace(/[\s,;:.]+$/, "")}…`;
}

function looksLikeQuestion(text: string): boolean {
  const withoutUrls = text.replace(/https?:\/\/\S+/g, "");
  if (/\?/.test(withoutUrls)) return true;
  return /\b(?:should we|do you want|would you like|which option|prefer\s+.+\s+or\s+|let me know\s+(?:if|whether|which))\b/i.test(withoutUrls);
}

/**
 * Splits an agent reply deterministically into numbered, navigable chunks for Point by Point walkthroughs.
 * Headings stay attached to their body; fenced code blocks stay atomic; replies over `maxChunks` fold trailing
 * overflow into the final chunk so voice navigation stays bounded.
 */
export function chunkReply(text: string, maxChunks = REPLY_CHUNKS_MAX): ReplyChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: { heading: string | null; raw: string }[] = [];
  let curHeading: string | null = null;
  let curLines: string[] = [];
  let inFence = false;
  let fenceMark = "";

  const flush = () => {
    const raw = curLines.join("\n").trim();
    if (raw) {
      blocks.push({ heading: curHeading, raw });
      curHeading = null;
      curLines = [];
    }
  };

  for (const line of lines) {
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMark = fence[1]!;
      } else if (line.trimStart().startsWith(fenceMark)) {
        inFence = false;
        fenceMark = "";
      }
      curLines.push(line);
      continue;
    }
    if (inFence) {
      curLines.push(line);
      continue;
    }
    const head = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (head) {
      flush();
      // A heading with no body yet ("## Plan" straight before "### Step 1") joins the next: "Plan: Step 1".
      const h = cleanChunkText(head[1]!);
      curHeading = curHeading ? `${curHeading}: ${h}` : h;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flush();
      continue;
    }
    curLines.push(line);
  }
  flush();
  if (curHeading) blocks.push({ heading: curHeading, raw: curHeading });

  // Merge overflow beyond maxChunks into the last block so numbering stays bounded.
  const limit = Math.max(1, maxChunks);
  if (blocks.length > limit) {
    const tail = blocks.splice(limit - 1);
    blocks.push({
      heading: tail[0]!.heading,
      raw: tail.map((b) => (b.heading && b.heading !== b.raw ? `${b.heading}. ${b.raw}` : b.raw)).join("\n\n"),
    });
  }

  const out: ReplyChunk[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const cleaned = cleanChunkText(b.raw);
    if (!cleaned) continue;
    const body = b.heading && !cleaned.toLowerCase().startsWith(b.heading.toLowerCase()) ? `${b.heading}: ${cleaned}` : cleaned;
    const n = out.length + 1;
    out.push({
      id: `c${n}`,
      n,
      heading: b.heading,
      quote: chunkQuote(body),
      text: body,
      question: looksLikeQuestion(body),
      paragraph: out.length,
    });
  }
  return out;
}

export function parseReplyWalk(raw: string): ReplyWalk | null {
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || v.v !== 1 || v.kind !== "reply_chunk") return null;
    if (typeof v.itemId !== "string" || !v.itemId || typeof v.handle !== "string" || typeof v.messageId !== "string") return null;
    if (!Array.isArray(v.chunks) || !v.chunks.length) return null;
    const chunks: ReplyChunk[] = [];
    for (const c of v.chunks) {
      if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.text !== "string" || typeof c.n !== "number") return null;
      chunks.push({
        id: c.id,
        n: c.n,
        heading: typeof c.heading === "string" ? c.heading : null,
        quote: typeof c.quote === "string" ? c.quote : chunkQuote(c.text),
        text: c.text,
        question: c.question === true,
        paragraph: typeof c.paragraph === "number" ? c.paragraph : chunks.length,
      });
    }
    const idSet = new Set(chunks.map((c) => c.id));
    const told = Array.isArray(v.told) ? v.told.filter((x: unknown): x is string => typeof x === "string" && idSet.has(x)) : [];
    const skipped = Array.isArray(v.skipped) ? v.skipped.filter((x: unknown): x is string => typeof x === "string" && idSet.has(x)) : [];
    const answers: ReplyAnswer[] = Array.isArray(v.answers)
      ? v.answers.filter((a: any): a is ReplyAnswer => a && typeof a === "object" && typeof a.chunkId === "string" && idSet.has(a.chunkId) && typeof a.n === "number" && typeof a.quote === "string" && typeof a.text === "string")
      : [];
    const at = typeof v.at === "number" && Number.isInteger(v.at) && v.at >= -1 && v.at < chunks.length ? v.at : -1;
    return {
      v: 1,
      kind: "reply_chunk",
      itemId: v.itemId,
      handle: v.handle,
      group: typeof v.group === "string" ? v.group : "",
      messageId: v.messageId,
      skillId: typeof v.skillId === "string" && v.skillId ? v.skillId : "builtin.point-by-point",
      chunks,
      told,
      at,
      skipped,
      answers,
      conversationId: typeof v.conversationId === "string" && v.conversationId ? v.conversationId : null,
    };
  } catch {
    return null;
  }
}

export function startReplyWalk(
  existing: ReplyWalk | null,
  opts: { itemId: string; handle: string; group: string; messageId: string; skillId?: string; text: string; conversationId: string | null },
  fresh = false,
): ReplyWalk {
  if (!fresh && existing && existing.itemId === opts.itemId && existing.messageId === opts.messageId) {
    // The same reply's place and answers, under the skill asked for now (its name and settings go with it).
    return { ...existing, handle: opts.handle, group: opts.group, conversationId: opts.conversationId, ...(opts.skillId ? { skillId: opts.skillId } : {}) };
  }
  return {
    v: 1,
    kind: "reply_chunk",
    itemId: opts.itemId,
    handle: opts.handle,
    group: opts.group,
    messageId: opts.messageId,
    skillId: opts.skillId ?? "builtin.point-by-point",
    chunks: chunkReply(opts.text),
    told: [],
    at: -1,
    skipped: [],
    answers: [],
    conversationId: opts.conversationId,
  };
}

export function markChunkTold(walk: ReplyWalk, chunkId: string): ReplyWalk {
  if (!walk.chunks.some((c) => c.id === chunkId) || walk.told.includes(chunkId)) return walk;
  return { ...walk, told: [...walk.told, chunkId] };
}

export type ReplyWalkOp =
  | { go: "next" | "back" | "again" | "skip" }
  | { go: "goto"; n: number };

export type ReplyStepResult =
  | { kind: "chunk"; walk: ReplyWalk; index: number; chunk: ReplyChunk; remaining: number; skipped?: true }
  | { kind: "done"; walk: ReplyWalk; total: number; answered: number }
  | { kind: "error"; walk: ReplyWalk; error: string };

function nextUntoldChunk(walk: ReplyWalk, from: number): number {
  const handled = new Set([...walk.told, ...walk.skipped, ...walk.answers.map((a) => a.chunkId)]);
  const start = Math.max(0, from);
  for (let i = start; i < walk.chunks.length; i++) if (!handled.has(walk.chunks[i]!.id)) return i;
  for (let i = 0; i < Math.min(start, walk.chunks.length); i++) if (!handled.has(walk.chunks[i]!.id)) return i;
  return -1;
}

function remainingChunks(walk: ReplyWalk, excludeIndex = -1): number {
  const handled = new Set([...walk.told, ...walk.skipped, ...walk.answers.map((a) => a.chunkId)]);
  let n = 0;
  for (let i = 0; i < walk.chunks.length; i++) {
    if (i === excludeIndex) continue;
    if (!handled.has(walk.chunks[i]!.id)) n++;
  }
  return n;
}

export function stepReplyWalk(walk: ReplyWalk, op: ReplyWalkOp, conversationId: string | null = walk.conversationId): ReplyStepResult {
  const base = conversationId === walk.conversationId ? walk : { ...walk, conversationId };
  if (!base.chunks.length) return { kind: "done", walk: base, total: 0, answered: 0 };

  switch (op.go) {
    case "next": {
      const idx = nextUntoldChunk(base, base.at + 1);
      if (idx < 0) return { kind: "done", walk: base, total: base.chunks.length, answered: base.answers.length };
      const next = { ...base, at: idx };
      return { kind: "chunk", walk: next, index: idx, chunk: next.chunks[idx]!, remaining: remainingChunks(next, idx) };
    }
    case "back": {
      if (base.at <= 0) return { kind: "error", walk: base, error: "You're already at point 1 of this reply." };
      const idx = base.at - 1;
      const next = { ...base, at: idx };
      return { kind: "chunk", walk: next, index: idx, chunk: next.chunks[idx]!, remaining: remainingChunks(next, idx) };
    }
    case "again": {
      if (base.at < 0) return stepReplyWalk(base, { go: "next" }, conversationId);
      return { kind: "chunk", walk: base, index: base.at, chunk: base.chunks[base.at]!, remaining: remainingChunks(base, base.at) };
    }
    case "goto": {
      if (!Number.isInteger(op.n) || op.n < 1 || op.n > base.chunks.length) {
        return { kind: "error", walk: base, error: `This reply has ${base.chunks.length} ${base.chunks.length === 1 ? "point" : "points"} (1 to ${base.chunks.length}).` };
      }
      const idx = op.n - 1;
      const next = { ...base, at: idx };
      return { kind: "chunk", walk: next, index: idx, chunk: next.chunks[idx]!, remaining: remainingChunks(next, idx) };
    }
    case "skip": {
      if (base.at < 0 || base.at >= base.chunks.length) {
        return { kind: "error", walk: base, error: "No point is in focus yet. Say next to hear point 1." };
      }
      const cur = base.chunks[base.at]!;
      const skipped = base.skipped.includes(cur.id) ? base.skipped : [...base.skipped, cur.id];
      const next = { ...base, skipped };
      return { kind: "chunk", walk: next, index: base.at, chunk: cur, remaining: remainingChunks(next, base.at), skipped: true };
    }
  }
}

/** Captures or replaces the user's answer for chunk `n` (defaults to the current chunk). */
export function captureChunkAnswer(walk: ReplyWalk, n: number | null, text: string): { walk: ReplyWalk; answer: ReplyAnswer; chunk: ReplyChunk } | { error: string } {
  const cleaned = text.trim();
  if (!cleaned) return { error: "Nothing to capture: ask what they want to say on this point." };
  const idx = n === null ? walk.at : n - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= walk.chunks.length) {
    return { error: `This reply has ${walk.chunks.length} ${walk.chunks.length === 1 ? "point" : "points"} (1 to ${walk.chunks.length}).` };
  }
  const chunk = walk.chunks[idx]!;
  const answer: ReplyAnswer = { chunkId: chunk.id, n: chunk.n, quote: chunk.quote, text: cleaned };
  const answers = [...walk.answers.filter((a) => a.chunkId !== chunk.id), answer].sort((a, b) => a.n - b.n);
  const skipped = walk.skipped.filter((id) => id !== chunk.id);
  const told = walk.told.includes(chunk.id) ? walk.told : [...walk.told, chunk.id];
  return { walk: { ...walk, at: idx, answers, skipped, told }, answer, chunk };
}

/** Coverage audit over a reply walkthrough before bundling into Drafts or sending as one follow-up. */
export function coverageOf(walk: ReplyWalk) {
  const answeredIds = new Set(walk.answers.map((a) => a.chunkId));
  const skippedIds = new Set(walk.skipped);
  const unansweredQuestions = walk.chunks.filter((c) => c.question && !answeredIds.has(c.id) && !skippedIds.has(c.id));
  const unansweredOther = walk.chunks.filter((c) => !c.question && !answeredIds.has(c.id) && !skippedIds.has(c.id));
  return {
    total: walk.chunks.length,
    answered: walk.answers.map((a) => a.n),
    skipped: walk.chunks.filter((c) => skippedIds.has(c.id)).map((c) => c.n),
    unansweredQuestions,
    unansweredOther,
  };
}

/** Formats all captured chunk answers as one bundled message using the exact same `> quote` format as Drafts. */
export function assembleReplyWalk(walk: ReplyWalk): string {
  const ordered = [...walk.answers].sort((a, b) => a.n - b.n);
  return tappedReplies(ordered.map((a) => ({ text: a.text, quote: a.quote })));
}
