// A dictation split into threads (dictate-split.ts), as the store keeps it, and the one rule for starting its items:
// each is claimed, in the batch's own row, before anything is sent for it, by whatever starts it (Start N threads on the
// phone, Send in Drafts, a yes in a call), so two of them can never start the same item. A start whose outcome isn't
// known keeps who made it (`startedBy`) and the key it went with (`requestKey`), so only that same start, under that same
// key, is ever tried again: the connector answers it as it went, and nothing is sent twice.

import { readReplyPrompt, type ReplyPrompt } from "./adapter.ts";

/**
 * pending: still to decide; starting: claimed, being started now (`claim`); started; saved: kept in Drafts by choice;
 * failed: nothing went (`error`), so it can be tried again; unknown: the connection dropped, so it may have gone, and
 * only the same key (`requestKey`) may ever go for it again.
 */
export type BatchStatus = "pending" | "starting" | "started" | "saved" | "failed" | "unknown";
const STATUSES: readonly BatchStatus[] = ["pending", "starting", "started", "saved", "failed", "unknown"];

/**
 * Who is starting an item (a proposal's id: `T-<requestKey>` for a tap), since when, and the item as it was before
 * (`prior`, and `was`: its error, key and the start that may have gone), so a start that sends nothing (refused,
 * declined, one of several refused) leaves it exactly as it was.
 */
export type ItemClaim = { by: string; at: number; prior: Exclude<BatchStatus, "starting">; was?: { error?: string; requestKey?: string; startedBy?: string; claimedAt?: number } };

/** One thread of a split: a new thread's opening prompt (in `placeId`), or a reply to open thread `threadId`. */
export type BatchItem = {
  index: number;
  kind: "new_thread" | "reply";
  title: string;
  prompt: string;
  placeId: string | null;
  placeName: string | null;
  threadId?: string | null;
  threadName?: string | null;
  /** Captured before splitting the dictation, or when the user explicitly picks another thread. */
  replyPrompt?: ReplyPrompt;
  status: BatchStatus;
  error?: string;
  createdThreadId?: string;
  /** Kept in Drafts (a kept reply's id): saved, or back in a call, where every item is kept as the call opens. */
  keptId?: string;
  /** The tap key a start from the batch went with: kept while it's starting or its outcome isn't known. */
  requestKey?: string;
  claim?: ItemClaim;
  /** Unknown: the start that may have gone (a proposal's id), the only one that may be tried again. */
  startedBy?: string;
  /**
   * Unknown: when that start first claimed it, so the time it may safely be tried again (`RETRY_MS`) runs from then
   * even when no proposal was kept for it (the brain stopped before its tap was).
   */
  claimedAt?: number;
};

/**
 * A brain-dump split into threads, kept for 14 days untouched (store.ts `DICTATE_BATCH_KEPT_MS`). `queue`: in a call,
 * the numbers (from 1) still to propose one by one after `focus`, the one proposed or read now.
 */
export type DictateBatch = {
  id: string; rawText: string; sharedContext: string | null; items: BatchItem[]; createdAt: number; updatedAt: number; conversationId?: string | null;
  queue?: number[]; focus?: number | null;
  /** In a call: the proposal the queue waits on (a start read back, waiting for a yes), whatever is read or saved meanwhile. */
  pending?: string | null;
  /**
   * In a call: how many of the user's turns there were when `pending` was proposed, so every turn after it is checked
   * for a veto, even one said before its readback was ("Stop", then "Thanks").
   */
  pendingTurn?: number | null;
};

const str = (v: unknown, max = 100_000) => typeof v === "string" && v.length <= max;
const optStr = (v: unknown, max = 100_000) => v === undefined || v === null || str(v, max);
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const optNum = (v: unknown) => v === undefined || v === null || num(v);

function itemOf(v: unknown, at: number): BatchItem | null {
  if (!v || typeof v !== "object") return null;
  const i = v as Record<string, unknown>;
  if (i.index !== at || (i.kind !== "new_thread" && i.kind !== "reply") || !STATUSES.includes(i.status as BatchStatus)) return null;
  if (!str(i.title, 500) || !str(i.prompt) || !optStr(i.placeId, 500) || !optStr(i.placeName, 500) || !optStr(i.threadId, 500) || !optStr(i.threadName, 500)) return null;
  if (!optStr(i.error, 2000) || !optStr(i.createdThreadId, 500) || !optStr(i.keptId, 100) || !optStr(i.requestKey, 100) || !optStr(i.startedBy, 200) || !optNum(i.claimedAt)) return null;
  if (i.kind === "reply" && !str(i.threadId, 500)) return null;
  if (i.placeId === undefined || i.placeName === undefined) return null;
  let claim: ItemClaim | undefined;
  if (i.claim !== undefined) {
    const c = i.claim as Record<string, unknown> | null;
    if (!c || !str(c.by, 200) || !num(c.at) || !STATUSES.includes(c.prior as BatchStatus) || c.prior === "starting") return null;
    claim = { by: c.by as string, at: c.at as number, prior: c.prior as ItemClaim["prior"] };
    if (c.was !== undefined) {
      const w = c.was as Record<string, unknown> | null;
      if (!w || typeof w !== "object" || !optStr(w.error, 2000) || !optStr(w.requestKey, 100) || !optStr(w.startedBy, 200) || !optNum(w.claimedAt)) return null;
      claim.was = {};
      if (w.error != null) claim.was.error = w.error as string;
      if (w.requestKey != null) claim.was.requestKey = w.requestKey as string;
      if (w.startedBy != null) claim.was.startedBy = w.startedBy as string;
      if (w.claimedAt != null) claim.was.claimedAt = w.claimedAt as number;
    }
  }
  if (i.status === "starting" && !claim) return null;
  const out: BatchItem = { index: at, kind: i.kind, title: i.title as string, prompt: i.prompt as string, placeId: (i.placeId as string | null) ?? null, placeName: (i.placeName as string | null) ?? null, status: i.status as BatchStatus };
  if (i.threadId != null) out.threadId = i.threadId as string;
  if (i.threadName != null) out.threadName = i.threadName as string;
  if (i.replyPrompt !== undefined) {
    const prompt = readReplyPrompt(i.replyPrompt);
    if (i.kind !== "reply" || prompt === undefined) return null;
    out.replyPrompt = prompt;
  }
  if (i.error != null) out.error = i.error as string;
  if (i.createdThreadId != null) out.createdThreadId = i.createdThreadId as string;
  if (i.keptId != null) out.keptId = i.keptId as string;
  if (i.requestKey != null) out.requestKey = i.requestKey as string;
  if (claim) out.claim = claim;
  if (i.startedBy != null) out.startedBy = i.startedBy as string;
  if (i.claimedAt != null) out.claimedAt = i.claimedAt as number;
  return out;
}

/** A kept batch as the store read it, every field checked; null for a row that doesn't read as one, which is never used. */
export function parseBatch(raw: string): DictateBatch | null {
  let b: any;
  try {
    b = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!b || typeof b !== "object" || !str(b.id, 100) || !str(b.rawText) || !optStr(b.sharedContext) || !num(b.createdAt) || !num(b.updatedAt) || !optStr(b.conversationId, 100)) return null;
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return null;
  const items = b.items.map(itemOf);
  if (items.some((i: BatchItem | null) => !i)) return null;
  const numbers = (q: unknown) => Array.isArray(q) && q.every((n) => Number.isInteger(n) && n >= 1 && n <= items.length);
  if (b.queue !== undefined && !numbers(b.queue)) return null;
  if (b.focus !== undefined && b.focus !== null && !numbers([b.focus])) return null;
  if (!optStr(b.pending, 200)) return null;
  if (b.pendingTurn !== undefined && b.pendingTurn !== null && !(Number.isInteger(b.pendingTurn) && b.pendingTurn >= 0)) return null;
  return {
    id: b.id, rawText: b.rawText, sharedContext: b.sharedContext ?? null, items, createdAt: b.createdAt, updatedAt: b.updatedAt, conversationId: b.conversationId ?? null,
    ...(b.queue !== undefined ? { queue: b.queue } : {}), ...(b.focus !== undefined ? { focus: b.focus } : {}), ...(b.pending !== undefined ? { pending: b.pending } : {}),
    ...(b.pendingTurn !== undefined ? { pendingTurn: b.pendingTurn } : {}),
  };
}

/**
 * Whether `i` may be claimed by `by`: not started, not being started (a claim the brain stopped in the middle of is
 * made unknown first: `stalled`), and when a start may have gone (unknown), only by that same start, under its key.
 */
function free(i: BatchItem, by: string): boolean {
  if (i.status === "started" || i.status === "starting") return false;
  if (i.status === "unknown") return !i.startedBy || i.startedBy === by;
  return true;
}

/**
 * Claims no start is carrying out now (`running`, by its owner: the brain stopped in the middle of it) made unknown:
 * it may have gone, so only that same start, under its key, may go again.
 */
export function stalled(b: DictateBatch, running: (by: string) => boolean, now: number): DictateBatch {
  if (!b.items.some((i) => i.status === "starting" && !running(i.claim!.by))) return b;
  return {
    ...b, updatedAt: now,
    items: b.items.map((i) => {
      if (i.status !== "starting" || running(i.claim!.by)) return i;
      const { claim, ...rest } = i;
      // Its time to be tried again runs from the first start that may have gone, not from a retry of it.
      return { ...rest, status: "unknown" as const, startedBy: claim!.by, claimedAt: rest.claimedAt ?? claim!.at, error: "Couldn't tell whether it went through. Check before trying again." };
    }),
  };
}

/** What of an item a claim keeps to put back (`ItemClaim.was`). */
function snapshot(i: BatchItem): NonNullable<ItemClaim["was"]> {
  const was: NonNullable<ItemClaim["was"]> = {};
  if (i.error !== undefined) was.error = i.error;
  if (i.requestKey !== undefined) was.requestKey = i.requestKey;
  if (i.startedBy !== undefined) was.startedBy = i.startedBy;
  if (i.claimedAt !== undefined) was.claimedAt = i.claimedAt;
  return was;
}

const claimed = (i: BatchItem, by: string, now: number, requestKey?: string): BatchItem => ({
  ...i, status: "starting",
  claim: i.status === "starting" ? { by, at: now, prior: i.claim?.prior ?? "pending", ...(i.claim?.was ? { was: i.claim.was } : {}) } : { by, at: now, prior: i.status as ItemClaim["prior"], was: snapshot(i) },
  ...(requestKey ? { requestKey } : {}),
});

/**
 * Start N threads' claim: each item of `indices` free now, claimed for its start from the batch, under the key it went
 * with before if it has one (an outcome not known), else `freshKey()`; its owner is the tap that key
 * makes (`owner`). `busy`: those another start has, or that started meanwhile.
 */
export function claimItems(b: DictateBatch, indices: ReadonlySet<number>, now: number, freshKey: () => string, owner: (key: string) => string): { batch: DictateBatch; claimed: BatchItem[]; busy: BatchItem[] } {
  const out: BatchItem[] = [];
  const busy: BatchItem[] = [];
  const items = b.items.map((i) => {
    if (!indices.has(i.index)) return i;
    const key = i.requestKey ?? freshKey();
    if (!free(i, owner(key))) {
      busy.push(i);
      return i;
    }
    const c = claimed(i, owner(key), now, key);
    out.push(c);
    return c;
  });
  return { batch: out.length ? { ...b, items, updatedAt: now } : b, claimed: out, busy };
}

/** What became of a start: its proposal's state, and what it said. */
export type StartOutcome = { state: string; result?: string | null; createdThreadId?: string | null };

/**
 * Item `index` claimed by `by` once its start is done: started (it went), unknown (keeping its key), failed (its key let
 * go, so trying again is a new start), or anything else (declined, waiting for a tap) as it was before. Unchanged when
 * the claim isn't `by`'s.
 */
const NOTHING_WENT = ["proposed", "cancelled", "expired", "scheduled"];
export function settleItem(b: DictateBatch, index: number, by: string, o: StartOutcome, now: number): DictateBatch {
  const i = b.items.find((x) => x.index === index);
  if (!i || i.status !== "starting" || i.claim?.by !== by) return b;
  const { claim, error: _e, requestKey, startedBy: _s, claimedAt, ...rest } = i;
  const next: BatchItem = o.state === "executed" || o.state === "partial" ? { ...rest, status: "started", ...(requestKey ? { requestKey } : {}), ...(o.createdThreadId ? { createdThreadId: o.createdThreadId } : {}) }
    : o.state === "failed" ? { ...rest, status: "failed", error: o.result || "Nothing was started." }
    // Nothing went (declined, called off, waiting for a tap): exactly as it was before (its error, its key if it had
    // one, the start that may have gone), to be decided; a key made for this start is let go: a new start is a new key.
    // The error it had before is kept as it was: what called this start off is said only of one that had none.
    : NOTHING_WENT.includes(o.state) ? { ...rest, status: claim!.prior, ...(claim!.was ?? {}), ...(o.result && claim!.was?.error === undefined ? { error: o.result } : {}) }
    // Unknown, or still executing when it was asked (the brain stopped in the middle): it may have gone, since it was
    // first claimed (`claimedAt`, kept from an earlier start that may have gone).
    : { ...rest, status: "unknown", ...(requestKey ? { requestKey } : {}), startedBy: by, claimedAt: claimedAt ?? claim!.at, error: o.result && o.state === "unknown" ? o.result : "Couldn't tell whether it went through. Check before trying again." };
  return { ...b, items: b.items.map((x) => (x.index === index ? next : x)), updatedAt: now };
}

/**
 * The item kept as `keptId`, claimed by proposal `by` as Drafts or a call sends it: "none" (no item is that kept reply),
 * "claimed", "held" (`by` has it already: the batch's own start, which settles it), or why not: "busy" (another start
 * has it), "started", or "unknown" (a start from the batch may have gone; a send of its own would be a second one).
 */
export type KeptClaim = "none" | "claimed" | "held" | "busy" | "started" | "unknown";
export function claimKept(b: DictateBatch, keptId: string, by: string, now: number): { batch: DictateBatch; result: KeptClaim } {
  const i = b.items.find((x) => x.keptId === keptId);
  if (!i) return { batch: b, result: "none" };
  if (i.status === "started") return { batch: b, result: "started" };
  // The batch's own start of it (its tap, `T-<requestKey>`), which settles it itself.
  if (i.status === "starting" && i.claim?.by === by && i.requestKey && by === `T-${i.requestKey}`) return { batch: b, result: "held" };
  if (i.status === "starting") return { batch: b, result: "busy" };
  if (!free(i, by)) return { batch: b, result: "unknown" };
  return { batch: { ...b, items: b.items.map((x) => (x === i ? claimed(i, by, now) : x)), updatedAt: now }, result: "claimed" };
}

/** The lines a refused claim says. */
export const KEPT_CLAIM_REFUSED: Record<"busy" | "started" | "unknown", string> = {
  busy: "That one is being started from your dictated threads right now, so nothing more was sent.",
  started: "That one was started already from your dictated threads, so nothing more was sent.",
  unknown: "That one may have started already from your dictated threads. Check before sending it again.",
};
