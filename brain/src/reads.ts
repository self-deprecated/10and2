// Which replies are new to the user: those after the last reply heard or answered in Driver and the last visit in
// the work system (briefing.ts `isNew`). Visits are retried until the system takes them.
import type { Adapter, ReplyRef } from "./adapter.ts";
import type { Briefing } from "./briefing.ts";
import type { Store } from "./store.ts";
import { describe } from "./util.ts";

export type ReadDeps = { adapter: Adapter; briefing: Briefing; store: Store; log: (m: string) => void };

/** How long after a reply's own time its run may end (`lastRunAt`): the same run, not a newer one. */
export const RUN_ENDS_MS = 1000;

/** The threads with a reply new to the user, newest first, as the phone lists them. */
export async function newReplies(deps: Pick<ReadDeps, "adapter" | "briefing">) {
  const live = await deps.adapter.list().catch(() => undefined);
  return deps.briefing
    .view(live)
    .cards.filter((c) => c.unread)
    .map((c) => ({ id: c.itemId, name: c.handle, group: c.group, status: c.status, finishedAt: c.reply!.at, messageId: c.reply!.messageId, summary: c.summary }));
}

/**
 * An answer, or the end of one reply in a reading of several. Count through the newest reply actually named, even
 * if another has arrived. Use only a time from this thread, never the send time or the thread's current watermark.
 * The briefing usually has the answer already. A draft can also answer a reply further back in the history.
 */
export async function markThrough(deps: ReadDeps, itemId: string, ids: string[], conversationId: string | null, atSend?: ReplyRef | null): Promise<boolean> {
  const wanted = new Set(ids.filter((id) => id && !id.startsWith("doc:") && !id.startsWith("loop-")));
  if (!wanted.size) return false;
  const card = atSend && wanted.has(atSend.messageId) ? atSend : deps.briefing.view().cards.find((c) => c.itemId === itemId)?.reply;
  const known = card && wanted.has(card.messageId) ? card : null;
  let reply: ReplyRef | null = known;
  if (!known || wanted.size > 1) {
    // The computer can disconnect just after confirming a batch. Preserve any answer we can still verify.
    const history = await deps.adapter.replies?.(itemId).catch((error) => {
      if (!known) throw error;
      return [];
    });
    const matched = history?.find((r) => wanted.has(r.messageId));
    if (matched && (!known || Date.parse(matched.at) > Date.parse(known.at))) reply = matched;
  }
  if (!reply || !Number.isFinite(Date.parse(reply.at))) return false;
  deps.store.markRead(itemId, { ...reply, watermark: reply.at });
  deps.store.markSeen(itemId, { runAt: Date.parse(reply.at), question: null }, conversationId);
  void syncVisits(deps);
  return true;
}

/**
 * The user heard `messageId`, the thread's latest reply, in full (`conversationId`: during that conversation). Refused
 * when the thread has a different reply by now, so a newer one is never marked read unheard. One the briefing hasn't
 * caught up with yet is caught up first.
 */
export async function markRead(deps: ReadDeps, itemId: string, messageId: string, conversationId: string | null): Promise<{ ok: true } | { error: string }> {
  const card = () => deps.briefing.view().cards.find((c) => c.itemId === itemId)?.reply;
  if (card()?.messageId !== messageId && (await deps.adapter.replies?.(itemId).catch(() => null))?.[0]?.messageId === messageId) {
    await deps.briefing.refresh([itemId], true);
  }
  const reply = card();
  if (!reply) return { error: "no reply to mark read for that thread" };
  if (reply.messageId !== messageId) return { error: "that thread has a newer reply" };
  // What T3 is told the user has seen: the thread as it is now, if no run has finished since this reply (its state
  // when the reply was read can predate the reply's own run ending); otherwise as it was then.
  const live = (await deps.adapter.list().catch(() => [])).find((i) => i.id === itemId);
  const caughtUp = live && (!live.lastRunAt || Date.parse(live.lastRunAt) <= Date.parse(reply.at) + RUN_ENDS_MS);
  deps.store.markRead(itemId, { ...reply, watermark: caughtUp ? live.updatedAt : reply.watermark });
  // Heard in full is heard: a starred thread doesn't call back with it, and it isn't news again in this conversation.
  deps.store.markSeen(itemId, { runAt: Date.parse(reply.at), question: null }, conversationId);
  void syncVisits(deps);
  return { ok: true };
}

// The pass running, per store: several accounts' brains share an isolate and this module, and one whose computer never
// answers must not hold back another's (FAB-API-7).
const syncing = new WeakMap<Store, Promise<void>>();

/** Tells the system about every reply heard or answered that it hasn't taken yet. One pass at a time per store. */
export function syncVisits(deps: ReadDeps): Promise<void> {
  const running = syncing.get(deps.store);
  if (running) return running;
  const pass = (async () => {
    for (const v of deps.store.pendingVisits()) {
      // One key per reply and watermark: T3 counts a retry once, and takes a later watermark for the same reply.
      const r = await deps.adapter.markRead?.(v.itemId, v.watermark, `driver-visit:${v.messageId}:${Date.parse(v.watermark)}`).catch((e) => ({ ok: false as const, error: describe(e) }));
      if (r === undefined || r === "unsupported" || r.ok) deps.store.visitDone(v.itemId, v.messageId, v.watermark);
      else deps.log(`reads: couldn't mark ${v.itemId} read (${r.error}); will try again`);
    }
  })()
    // Callers don't wait for this: a store that fails is logged, never an unhandled rejection.
    .catch((e) => deps.log(`reads: couldn't send the reads to the system (${describe(e)})`))
    .finally(() => syncing.delete(deps.store));
  syncing.set(deps.store, pass);
  return pass;
}
