// Modes that nest: a per-account stack of mode frames (docs/launch/mode-stack.md). The Lobby is the empty stack; a
// Rundown, Point by Point, Decisions (or Thread Triage), Focus on one thread, Dictate, Walkie-Talkie and Brain Dump are
// levels above it. A frame points at its walk (walk.ts, decisions.ts), never copies its cursor, so leaving and coming
// back keeps your place. A mode is a skill's archetype, named by the
// skill that opened it: a custom thread-walk skill is a "rundown" frame shown by its own name.
import type { DictateBatch } from "./dictate-items.ts";
import type { Store } from "./store.ts";
import { effectiveSkills, type WalkSkill } from "./skills.ts";
import { WALK_KEPT_MS, type ReplyWalk } from "./walk.ts";
import { afterHandoff, carriedOut, currentKey, lessSettled, planHash, undecidedCount, type DecisionWalk } from "./decisions.ts";

export type FrameKind = "rundown" | "point_by_point" | "focus" | "dictate" | "ping_pong" | "brain_dump" | "decisions";

export type Frame = {
  kind: FrameKind;
  /** The skill that opened it (rundown, point_by_point, decisions), for its name and its own settings. */
  skillId?: string;
  /** The `walks` row (rundown, point_by_point, decisions). */
  walkId?: string;
  /** The thread (point_by_point, focus, ping_pong, a dictated reply). */
  itemId?: string;
  /** A Brain Dump's dictated threads (dictate-items.ts), once they're back in the call. */
  batchId?: string;
  /** Its spoken name, for labels. */
  handle?: string;
  enteredAt: number;
  conversationId: string | null;
};

/**
 * News the firewall holds while a mode is open: the engine's keeps it untold (the call refuses it, so it's offered again
 * a few seconds later, and once the user leaves the mode it's taken). `key`: the engine's reach-out, or the thread for a
 * reply the call's own watchers found; `mode`: where the user was ("the rundown"), so it's told as held; `offered`: its
 * one line was let through (a question that can't wait), so it isn't offered again, in this call or the next.
 */
export type Held = { key: string; itemId: string; kind: "reply" | "question" | "problem"; at: number; handle: string; mode: string; offered?: true };

export type ModeStack = {
  v: 1;
  frames: Frame[];
  /** A brand-new call found the stack: it's shown and offered, not live (no firewall), until carried on. */
  parked: boolean;
  touchedAt: number;
  held: Held[];
  /** Threads the user acted on (sent to, started) while in a mode: in its scope too, unless Settings says otherwise. */
  acted: string[];
};

export const MODES_KEY = "modes_v1";
/** Levels above the Lobby, at most: one of each kind. */
export const MAX_DEPTH = 7;
export const HELD_MAX = 20;
export const ACTED_MAX = 50;
/** Held news is counted at most this long. */
export const HELD_KEPT_MS = 12 * 3600_000;
const KINDS: readonly FrameKind[] = ["rundown", "point_by_point", "focus", "dictate", "ping_pong", "brain_dump", "decisions"];

export const emptyStack = (now: number): ModeStack => ({ v: 1, frames: [], parked: false, touchedAt: now, held: [], acted: [] });

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Lenient parse of the stored stack; anything unreadable is the Lobby. */
export function parseModes(raw: string | null, now: number): ModeStack {
  if (!raw) return emptyStack(now);
  try {
    const v = JSON.parse(raw);
    if (!v || v.v !== 1 || !Array.isArray(v.frames)) return emptyStack(now);
    const frames: Frame[] = [];
    for (const f of v.frames) {
      if (!f || !KINDS.includes(f.kind)) continue;
      frames.push({
        kind: f.kind,
        ...(str(f.skillId) ? { skillId: f.skillId } : {}),
        ...(str(f.walkId) ? { walkId: f.walkId } : {}),
        ...(str(f.itemId) ? { itemId: f.itemId } : {}),
        ...(str(f.batchId) ? { batchId: f.batchId } : {}),
        ...(str(f.handle) ? { handle: f.handle } : {}),
        enteredAt: typeof f.enteredAt === "number" ? f.enteredAt : now,
        conversationId: str(f.conversationId) ?? null,
      });
    }
    const held: Held[] = Array.isArray(v.held)
      ? v.held.filter((h: any) => h && str(h.key) && str(h.itemId) && ["reply", "question", "problem"].includes(h.kind) && typeof h.at === "number")
          .map((h: any) => ({ key: h.key, itemId: h.itemId, kind: h.kind, at: h.at, handle: str(h.handle) ?? "", mode: str(h.mode) ?? "", ...(h.offered === true ? { offered: true as const } : {}) }))
      : [];
    const acted = Array.isArray(v.acted) ? v.acted.filter((id: unknown): id is string => !!str(id)).slice(-ACTED_MAX) : [];
    return { v: 1, frames: frames.slice(0, MAX_DEPTH), parked: v.parked === true, touchedAt: typeof v.touchedAt === "number" ? v.touchedAt : now, held: held.slice(-HELD_MAX), acted };
  } catch {
    return emptyStack(now);
  }
}

/**
 * Drops what no longer stands: a frame whose walk is gone (`has` false), and the whole stack after a week untouched
 * (as walks are). A stack left with no frames keeps nothing held back, and no threads acted on.
 */
export function normalize(stack: ModeStack, has: (f: Frame) => boolean, now: number): ModeStack {
  if (now - stack.touchedAt > WALK_KEPT_MS) return emptyStack(now);
  const frames = stack.frames.filter(has);
  // Held news its source no longer offers (told elsewhere, or gone) isn't counted for long.
  const held = stack.held.filter((h) => now - h.at < HELD_KEPT_MS);
  const acted = frames.length ? stack.acted : [];
  if (frames.length === stack.frames.length && held.length === stack.held.length && acted.length === stack.acted.length) return stack;
  return { ...stack, frames, held, acted, parked: frames.length ? stack.parked : false };
}

/**
 * Enters a mode. A kind is open at most once, so the stack is never deeper than the four kinds: entering one already
 * open goes back to it (what's above it is left) and takes the new frame's details (a new rundown replaces the old).
 * Focus on the thread already in focus changes nothing. Entering anything carries a parked stack on.
 */
export function push(stack: ModeStack, frame: Frame, now: number): { stack: ModeStack; changed: boolean } {
  const i = stack.frames.findIndex((f) => f.kind === frame.kind);
  if (i >= 0) {
    const same = i === stack.frames.length - 1 && sameFrame(stack.frames[i]!, frame);
    if (same && !stack.parked) return { stack, changed: false };
    const kept = { ...stack.frames[i]!, ...frame, enteredAt: same ? stack.frames[i]!.enteredAt : frame.enteredAt };
    return { stack: { ...stack, frames: [...stack.frames.slice(0, i), kept], parked: false, touchedAt: now }, changed: true };
  }
  return { stack: { ...stack, frames: [...stack.frames, frame], parked: false, touchedAt: now }, changed: true };
}

const sameFrame = (a: Frame, b: Frame) => a.walkId === b.walkId && a.itemId === b.itemId && a.skillId === b.skillId && a.batchId === b.batchId;

/** Leaves the mode of `kind` and everything above it. */
export function leave(stack: ModeStack, kind: FrameKind, now: number): { stack: ModeStack; left: Frame | null } {
  const i = stack.frames.findIndex((f) => f.kind === kind);
  if (i < 0) return { stack, left: null };
  const frames = stack.frames.slice(0, i);
  return { stack: { ...stack, frames, parked: frames.length ? stack.parked : false, touchedAt: now }, left: stack.frames[i]! };
}

/** Keeps the bottom `depth` levels (0: the Lobby). */
export function popTo(stack: ModeStack, depth: number, now: number): { stack: ModeStack; left: Frame[] } {
  const d = Math.max(0, Math.min(depth, stack.frames.length));
  if (d === stack.frames.length) return { stack, left: [] };
  const frames = stack.frames.slice(0, d);
  return { stack: { ...stack, frames, parked: frames.length ? stack.parked : false, touchedAt: now }, left: stack.frames.slice(d) };
}

export const top = (stack: ModeStack): Frame | null => stack.frames[stack.frames.length - 1] ?? null;

// --- In the store (`kv` `modes_v1`): one stack per account ---

type ModeStore = Pick<Store, "get" | "set" | "walk" | "replyWalk" | "decisionWalk" | "dictateBatch" | "keptReply" | "proposal" | "putProposal" | "saveDecisionWalk" | "reachOut">;

/** A Brain Dump's threads still to start or save: in Drafts, neither started nor saved (a failed start may be tried again). */
export const toDecide = (store: Pick<Store, "keptReply">, b: DictateBatch) =>
  b.items.filter((i) => (i.status === "pending" || i.status === "failed") && !!i.keptId && !!store.keptReply(i.keptId));

/**
 * The account's stack, with frames whose walk has gone dropped, and a Brain Dump with nothing left to start or save:
 * that's how it's left, wherever its last one was decided (a tap on Drafts, a yes to a readback, the tool).
 */
export function loadModes(store: ModeStore, now = Date.now()): ModeStack {
  const all = parseModes(store.get(MODES_KEY), now);
  // Held news over meanwhile (answered at the computer, or its command stopped) no longer waits, nor counts.
  const raw = { ...all, held: all.held.filter((h) => (store.reachOut(h.key)?.state ?? "untold") === "untold") };
  return normalize(raw, (f) => {
    if (f.kind === "rundown") return !!(f.walkId && store.walk(f.walkId));
    if (f.kind === "point_by_point") return !!(f.walkId && store.replyWalk(f.walkId));
    if (f.kind === "decisions") return !!(f.walkId && store.decisionWalk(f.walkId));
    if (f.kind === "brain_dump" && f.batchId) {
      const b = store.dictateBatch(f.batchId, now);
      return !!b && toDecide(store, b).length > 0;
    }
    return true;
  }, now);
}

export function saveModes(store: Pick<Store, "set">, stack: ModeStack) {
  store.set(MODES_KEY, JSON.stringify(stack));
}

const LEFT_DECK = "They left the deck before it was confirmed, so this was called off.";

/**
 * Saves `next` in place of `before`: a deck whose level it no longer has (left, gone back below, or replaced by another
 * deck) has its commit under way called off, its picks still staged (`haltDeckCommits`).
 */
function saveMoved(store: ModeStore, before: ModeStack, next: ModeStack, now: number) {
  const gone = before.frames.filter((f) => f.kind === "decisions" && f.walkId && !next.frames.some((g) => g.kind === "decisions" && g.walkId === f.walkId));
  if (gone.length) haltDeckCommits(store, gone, LEFT_DECK, now);
  saveModes(store, next);
}

/** Enters a mode in the store. */
export function enterMode(store: ModeStore, frame: Omit<Frame, "enteredAt">, now = Date.now()) {
  const before = loadModes(store, now);
  const r = push(before, { ...frame, enteredAt: now }, now);
  if (r.changed) saveMoved(store, before, r.stack, now);
}

/** Leaves the mode of `kind` in the store, with what's above it; the frame left, or null when it wasn't open. */
export function leaveMode(store: ModeStore, kind: FrameKind, now = Date.now()): Frame | null {
  const before = loadModes(store, now);
  const r = leave(before, kind, now);
  if (r.left) saveMoved(store, before, r.stack, now);
  return r.left;
}

/**
 * "Brain dump" said in a call: its level from now, while it's recorded, so coming back lands where the user was. On a
 * parked stack (a new call that didn't carry on), what was parked is let go: the user moved on.
 */
export function enterBrainDump(store: ModeStore, conversationId: string, now = Date.now()) {
  const skillId = effectiveSkills(store).find((x) => x.archetype === "dump")?.id;
  const frame: Frame = { kind: "brain_dump", ...(skillId ? { skillId } : {}), enteredAt: now, conversationId };
  // A new one, never the threads of one still open: that one is left, with anything opened inside it.
  const before = loadModes(store, now);
  const s = leave(before, "brain_dump", now).stack;
  saveMoved(store, before, s.parked ? { ...emptyStack(now), frames: [frame] } : push(s, frame, now).stack, now);
}

/**
 * Leaves the Point by Point or Decisions whose walk is `walkId` (its answers were just sent or kept, or its deck is
 * finished, before the walk is deleted), if it's open, so a rundown below applies its After you act.
 */
export function leaveReplyWalk(store: ModeStore, walkId: string, now = Date.now()): Frame | null {
  const s = loadModes(store, now);
  const f = s.frames.find((x) => (x.kind === "point_by_point" || x.kind === "decisions") && x.walkId === walkId);
  return f ? leaveMode(store, f.kind, now) : null;
}

/**
 * A Decision Deck's step carried out (a yes, or a tap on the phone; proposals.ts `execute`): when it was the commit's
 * last, the picks that went are done and the commit is over. The deck is closed, and its level left, only once nothing's
 * left in it (cards undecided, parked or still staged keep it). Null when the proposal isn't the deck's last step.
 */
export function settleDeckProposal(store: ModeStore & Pick<Store, "saveDecisionWalk" | "deleteWalk" | "operation">, walkId: string, proposalId: string, ok: boolean, now = Date.now()): { closed: boolean; left: Frame | null } | null {
  const w = store.decisionWalk(walkId);
  const c = w?.commit;
  if (!w || !c?.pending || c.pending.proposalId !== proposalId) return null;
  const step = c.pending.step;
  // A merge's handoff isn't its last step: what it absorbs is settled after it (voice/deck.ts `advance`). Once it went,
  // its pick is only that settle, so the handoff is never sent again, however the commit goes on.
  if (step.kind === "handoff" && step.absorbIds?.length) {
    if (ok) {
      const staged = Object.fromEntries(Object.entries(w.staged).map(([k, s]) => [k, step.keys.includes(k) ? afterHandoff(s, step.absorbIds!) : s]));
      store.saveDecisionWalk(walkId, { ...w, staged, commit: { ...c, planHash: planHash(staged, c.keys ?? []) } }, now);
    }
    return null;
  }
  if (c.queue.length || c.claimed) return null;
  const went = (step.kind === "absorb" ? new Set(step.targetIds.filter((i) => store.operation(`${proposalId}:${i}`)?.state === "done")) : new Set<string>());
  const failed = new Set([...(c.failed ?? []), ...(ok ? [] : step.keys)]);
  const finished = (c.keys ?? []).filter((k) => w.staged[k] && !failed.has(k));
  // A merge's settle of what it absorbed, partly done: only the threads it didn't settle stay staged.
  const staged = lessSettled(Object.fromEntries(Object.entries(w.staged).filter(([k]) => !finished.includes(k))), step.keys, went);
  const next: DecisionWalk = { ...w, staged, done: [...new Set([...(w.done ?? []), ...finished])], commit: null };
  if (undecidedCount(next)) {
    store.saveDecisionWalk(walkId, next, now);
    return { closed: false, left: null };
  }
  const left = leaveReplyWalk(store, walkId, now);
  store.deleteWalk(walkId);
  return { closed: true, left };
}

/**
 * The decks of `frames` (just left, or about to be): a commit under way in one is called off, with its proposal still
 * waiting for a yes (a tap on it then does nothing). Its picks stay staged, and what went stays done: nothing more goes.
 */
export function haltDeckCommits(store: ModeStore & Pick<Store, "proposal" | "putProposal" | "saveDecisionWalk">, frames: readonly Frame[], why: string, now = Date.now()) {
  for (const f of frames) {
    if (f.kind !== "decisions" || !f.walkId) continue;
    const w = store.decisionWalk(f.walkId);
    if (!w?.commit) continue;
    const pid = w.commit.pending?.proposalId;
    const p = pid ? store.proposal(pid) : null;
    if (p && p.state === "proposed") store.putProposal({ ...p, state: "cancelled", result: why });
    store.saveDecisionWalk(f.walkId, { ...w, commit: null }, now);
  }
}

/**
 * A session opens: a dictation that's over is left (whatever comes back, the call is on again), so is a Walkie-Talkie loop
 * (the call is on again: its loop has ended) and a Brain Dump still being dictated; a Brain Dump's threads back in the
 * call (`batchId`, the `gishgallop` opening) are its level, on top of where the user was. A brand-new call parks what's
 * open, so it's offered rather than carried on unasked (Jordan, 28 November). Every other opening (a reconnect, a
 * rollover, Continue, a rejoin, a call-back, a return from reading or dictating) keeps it live.
 */
export function openModes(store: ModeStore, opening: string, now = Date.now(), batchId?: string): ModeStack {
  let s = loadModes(store, now);
  let changed = false;
  for (const kind of ["dictate", "ping_pong"] as const) {
    if (top(s)?.kind !== kind) continue;
    s = leave(s, kind, now).stack;
    changed = true;
  }
  // A Brain Dump still being dictated: its threads come back now (`batchId`), on top of where the user was, or it was
  // given up. One begun outside a call (Home's Dictate, Split into threads) is the only level.
  const dictating = s.frames.find((f) => f.kind === "brain_dump" && !f.batchId);
  if (dictating) {
    s = leave(s, "brain_dump", now).stack;
    changed = true;
  }
  if (batchId) {
    const skillId = effectiveSkills(store).find((x) => x.archetype === "dump")?.id;
    const frame: Frame = { kind: "brain_dump", batchId, ...(skillId ? { skillId } : {}), enteredAt: now, conversationId: dictating?.conversationId ?? null };
    s = dictating || s.frames.some((f) => f.kind === "brain_dump" && f.batchId === batchId) ? push(s, frame, now).stack : { ...emptyStack(now), frames: [frame] };
    changed = true;
  }
  if (opening === "new" && s.frames.length && !s.parked) {
    s = { ...s, parked: true, touchedAt: now };
    changed = true;
  }
  if (changed) saveModes(store, s);
  return s;
}

// --- How a level is said and shown ---

export type Level = { kind: FrameKind; text: string; n?: number; of?: number; handle?: string };

/** Each level's name and place: "Rundown" 3 of 8, "Point by Point" 2 of 5 on a thread, a thread's name for Focus. */
export function levelsOf(store: ModeStore & Pick<Store, "get">, stack: ModeStack, skillName: (id: string | undefined, fallback: string) => string): Level[] {
  return stack.frames.map((f) => {
    if (f.kind === "rundown") {
      const raw = f.walkId ? store.walk(f.walkId) : null;
      return { kind: f.kind, text: skillName(f.skillId, "Rundown"), ...(raw ? { n: Math.max(raw.at + 1, 0), of: raw.ids.length } : {}) };
    }
    if (f.kind === "point_by_point") {
      const raw = f.walkId ? store.replyWalk(f.walkId) : null;
      return { kind: f.kind, text: skillName(f.skillId, "Point by Point"), ...(raw ? { n: Math.max(raw.at + 1, 0), of: raw.chunks.length, handle: raw.handle } : {}) };
    }
    if (f.kind === "decisions") {
      const raw = f.walkId ? store.decisionWalk(f.walkId) : null;
      const fallback = raw?.source.kind === "triage" ? "Thread Triage" : "Decisions";
      return { kind: f.kind, text: skillName(f.skillId, fallback), ...(raw ? { n: Math.max(raw.at + 1, 0), of: raw.cards.length, ...(raw.source.kind === "reply" ? { handle: raw.source.handle } : {}) } : {}) };
    }
    if (f.kind === "focus") return { kind: f.kind, text: f.handle ?? "One thread", ...(f.handle ? { handle: f.handle } : {}) };
    if (f.kind === "ping_pong") return { kind: f.kind, text: skillName(f.skillId, "Walkie-Talkie"), ...(f.handle ? { handle: f.handle } : {}) };
    if (f.kind === "brain_dump") {
      const b = f.batchId ? store.dictateBatch(f.batchId) : null;
      // How many it was split into, and which one is next: those started or saved are decided.
      const left = b ? toDecide(store, b).length : 0;
      return { kind: f.kind, text: skillName(f.skillId, "Brain Dump"), ...(b && b.items.length ? { n: Math.min(b.items.length - left + 1, b.items.length), of: b.items.length } : {}) };
    }
    return { kind: f.kind, text: "Dictating" };
  });
}

/** "Rundown 3 of 8", "Point by Point 2 of 5 on X", "Focus on Quartz". */
export function spoken(l: Level): string {
  const place = l.n && l.of ? ` ${l.n} of ${l.of}` : "";
  if (l.kind === "focus") return `Focus on ${l.text}`;
  if (l.kind === "point_by_point" || l.kind === "decisions") return `${l.text}${place}${l.handle ? ` on ${l.handle}` : ""}`;
  if (l.kind === "ping_pong") return `${l.text}${l.handle ? ` with ${l.handle}` : ""}`;
  return `${l.text}${place}`;
}

/** What the phone shows (`modes` on `/api/calls/current` and `/api/wait`); `held`, how many threads have news held. */
export type ModesView = { frames: { kind: FrameKind; text: string; n?: number; of?: number }[]; held: number; parked: boolean };

export function viewOf(levels: Level[], stack: ModeStack): ModesView {
  return { frames: levels.map(({ kind, text, n, of }) => ({ kind, text, ...(n ? { n } : {}), ...(of ? { of } : {}) })), held: new Set(stack.held.map((h) => h.itemId)).size, parked: stack.parked };
}

/** Which levels are open, not where each is: a level entered or left changes it, a step within one doesn't. */
export const modesKey = (s: ModeStack) => JSON.stringify([s.parked, s.frames.map((f) => [f.kind, f.walkId ?? f.itemId ?? f.batchId ?? ""])]);

// --- With the account's skills: names, After you act, and the notes the models read ---

type SkillStore = ModeStore & Pick<Store, "get">;

const skillNamer = (store: SkillStore) => {
  const skills = effectiveSkills(store);
  return (id: string | undefined, fallback: string) => (id ? skills.find((s) => s.id === id)?.name : undefined) ?? fallback;
};

/** The account's levels, from the Lobby up, and the phone's view of them. */
export function modesNow(store: SkillStore, now = Date.now()): { stack: ModeStack; levels: Level[]; view: ModesView } {
  const stack = loadModes(store, now);
  const levels = levelsOf(store, stack, skillNamer(store));
  return { stack, levels, view: viewOf(levels, stack) };
}

/**
 * What to say on landing back on the level now on top, after leaving the one above. `acted`: a reply was sent or saved
 * in what was left, so a rundown below applies its skill's After you act (Jordan, 28 November): advance goes on to the
 * next thread; otherwise it stays and asks.
 */
export function backNote(store: SkillStore, acted: boolean, now = Date.now()): string {
  const { stack, levels } = modesNow(store, now);
  const here = levels[levels.length - 1];
  const f = top(stack);
  if (!here || !f) return "No mode is open now: say in a few words that you're back in the call, and ask what's next.";
  if (here.kind === "rundown") {
    const skill = effectiveSkills(store).find((s): s is WalkSkill => s.archetype === "walk" && s.id === (f.skillId ?? "builtin.rundown"));
    if (acted && skill?.params.onAction === "advance") return `Back in the ${here.text.toLowerCase() === "rundown" ? "rundown" : here.text}: call rundown with go next now, and present the next thread with its number.`;
    return `Say in a few words that you're back in the ${here.text.toLowerCase() === "rundown" ? "rundown" : here.text}${here.n ? `, at number ${here.n} of ${here.of}` : ""}, and ask "Next?".`;
  }
  return `Say in a few words that you're back in ${spoken(here)}, and ask what they'd like to do there.`;
}

/** Whether the level now on top is a rundown whose skill goes on to the next thread after you act (After you act: advance). */
export function advancesAfterAct(store: SkillStore, now = Date.now()): boolean {
  const f = top(loadModes(store, now));
  if (f?.kind !== "rundown") return false;
  const skill = effectiveSkills(store).find((s): s is WalkSkill => s.archetype === "walk" && s.id === (f.skillId ?? "builtin.rundown"));
  return skill?.params.onAction === "advance";
}

/** Marks held news as offered once its one line has been said to the call (not when it was queued). */
export function markOffered(store: ModeStore, keys: string[], now = Date.now()) {
  const s = loadModes(store, now);
  const held = s.held.map((h) => (keys.includes(h.key) && !h.offered ? { ...h, offered: true as const } : h));
  noteHeld(store, held, now);
}

/**
 * The note both models read first, while a mode is open: where the user is, what's below, and how to leave. Empty in
 * the Lobby. A parked stack (a new call) is offered once instead.
 */
export function modesNote(store: SkillStore, now = Date.now()): string {
  const { stack, levels } = modesNow(store, now);
  if (!levels.length) return "";
  const trail = levels.map(spoken).join(" › ");
  if (stack.parked) {
    return `Modes left open in an earlier call: ${trail}. Early in this call, offer once in a few words to carry on (for example "You were ${levels[0]!.n && levels[0]!.of ? `${levels[0]!.n} of ${levels[0]!.of} into` : "in"} a ${levels[0]!.text.toLowerCase()}. Carry on?"); if they say yes, call mode with go resume. Don't offer again if they say no or move on.`;
  }
  const here = levels[levels.length - 1]!;
  const below = levels.slice(0, -1);
  return [
    `Where the user is now (modes that nest): ${trail}. Stay within ${spoken(here)}: what you bring up yourself is about it. News about other threads is held until they leave it, so don't bring other threads up from the briefing below unless they ask.`,
    below.length ? `Below it, waiting where they left it: ${below.map(spoken).join(", then ")}. Leaving ${here.text} goes back there.` : "",
    "Any question the user asks about another thread is answered, as always; when they want to look into another thread for a while (\"pause the rundown and check Quartz\", \"focus on Quartz\"), call mode with go focus and its name. When they ask to go back a level (\"back to the rundown\") call mode with go back, or go to with the level; to leave every mode (\"exit the rundown\", \"stop all this\") call mode with go exit.",
    "When the call has just come back (from a reading, a dictation, a reconnect), first say in a few words where they are, for example \"Back in the rundown, number 4 of 8.\"",
  ].filter(Boolean).join(" ");
}

// --- The firewall: what's in scope, and what gets through (phase 2) ---

/**
 * The account's Settings → Calls choice: what news about other threads gets through while a mode is open. Nothing unless
 * they chose otherwise (Jordan, 26 December; Questions before): a question waits, and is told once they leave the mode.
 */
export type LetThrough = "nothing" | "questions" | "problems";
export const LET_THROUGH_KEY = "modes_let_through";

export function accountLetThrough(store: Pick<Store, "get">): LetThrough {
  const v = store.get(LET_THROUGH_KEY);
  return v === "questions" || v === "problems" ? v : "nothing";
}

/** Whether news of `kind` gets through the firewall, by what the user lets through. */
export const letsThrough = (l: LetThrough, kind: Held["kind"]) => (l === "questions" ? kind === "question" : l === "problems" ? kind !== "reply" : false);

/** The level nearest the top whose skill chose its own (`params.letThrough`), else the account's. */
export function letThroughOf(store: SkillStore, stack: ModeStack): LetThrough {
  const skills = effectiveSkills(store);
  for (const f of [...stack.frames].reverse()) {
    const skill = f.skillId ? skills.find((s): s is WalkSkill => s.archetype === "walk" && s.id === f.skillId) : undefined;
    const own = skill?.params.letThrough;
    if (own && own !== "account") return own;
  }
  return accountLetThrough(store);
}

/**
 * Which threads a mode is about (Settings → Calls → In a mode, news from): `thread`, only the one in front of the user;
 * `acted` (the default), that and every thread they acted on while in a mode (sent to, started); `rundown`, those and
 * every thread in the rundown.
 */
export type ModeScope = "thread" | "acted" | "rundown";
export const SCOPE_KEY = "modes_scope";
export const MODE_SCOPES: readonly ModeScope[] = ["thread", "acted", "rundown"];

export function accountScope(store: Pick<Store, "get">): ModeScope {
  const v = store.get(SCOPE_KEY);
  return v === "thread" || v === "rundown" ? v : "acted";
}

/**
 * The threads the mode on top is about, whose news is told as it comes: a rundown's current thread (every one of its
 * threads, with `rundown`), Point by Point's and Focus's one thread; Dictate is about what's below it. With `acted` or
 * `rundown`, the threads acted on while in a mode too. Anything else is held until the user leaves.
 */
export function scopeOf(store: ModeStore, stack: ModeStack): Set<string> {
  const how = accountScope(store);
  const scope = new Set<string>(how === "thread" ? [] : stack.acted);
  const f = [...stack.frames].reverse().find((x) => x.kind !== "dictate");
  if (f?.kind === "rundown") {
    const w = f.walkId ? store.walk(f.walkId) : null;
    if (w && how === "rundown") for (const id of w.ids) scope.add(id);
    else if (w && w.at >= 0 && w.ids[w.at]) scope.add(w.ids[w.at]!);
  } else if (f?.kind === "decisions") {
    // The card in front of the user: its threads (the open member's, inside a batch), and the reply's own thread.
    for (const id of deckThreads(f.walkId ? store.decisionWalk(f.walkId) : null)) scope.add(id);
  } else if (f?.kind === "brain_dump") {
    // The threads it replies to, and those it started.
    const b = f.batchId ? store.dictateBatch(f.batchId) : null;
    for (const i of b?.items ?? []) for (const id of [i.threadId, i.createdThreadId]) if (id) scope.add(id);
  } else if (f?.itemId) scope.add(f.itemId);
  return scope;
}

/** The threads the card in front of the user is about, never the whole deck's (a triage may cover dozens). */
export function deckThreads(w: DecisionWalk | null): string[] {
  if (!w) return [];
  const ids = new Set<string>(w.source.kind === "reply" ? [w.source.itemId] : []);
  const key = currentKey(w);
  if (key) {
    const [pid, sid] = key.split("/");
    const card = w.cards.find((c) => c.id === pid);
    const sub = sid ? card?.subcards?.find((x) => x.id === sid) : null;
    for (const m of (sub ?? card)?.members ?? []) ids.add(m.itemId);
  }
  return [...ids];
}

/** Every thread the deck may still change: each card's not yet carried out (its members' too), and a reply deck's own. */
export function deckAllThreads(w: DecisionWalk | null): string[] {
  if (!w) return [];
  const ids = new Set<string>(w.source.kind === "reply" ? [w.source.itemId] : []);
  for (const c of w.cards) {
    if (carriedOut(w, c)) continue;
    for (const m of [...c.members, ...(c.subcards ?? []).flatMap((x) => x.members)]) ids.add(m.itemId);
  }
  return [...ids];
}

/** Notes threads the user acted on (a message sent, a thread started) while a mode is open and live (`ModeStack.acted`). */
export function noteActed(store: ModeStore, ids: string[], now = Date.now()) {
  const s = loadModes(store, now);
  if (!s.frames.length || s.parked) return;
  const fresh = ids.filter((id) => id && !s.acted.includes(id));
  if (fresh.length) saveModes(store, { ...s, acted: [...s.acted, ...fresh].slice(-ACTED_MAX) });
}

/** How the prompts name a level: "the rundown", "Point by Point", "Quartz". */
export function modeName(l: Level): string {
  if (l.kind === "rundown") return l.text === "Rundown" ? "the rundown" : l.text;
  if (l.kind === "dictate") return "the dictation";
  return l.text;
}

/** The firewall while a mode is open and live (not parked): its scope, what gets through, and how to name it. */
export function firewallOf(store: SkillStore, now = Date.now()): { scope: Set<string>; letThrough: LetThrough; mode: string } | null {
  const { stack, levels } = modesNow(store, now);
  if (!stack.frames.length || stack.parked) return null;
  const top = [...levels].reverse().find((l) => l.kind !== "dictate") ?? levels[levels.length - 1]!;
  return { scope: scopeOf(store, stack), letThrough: letThroughOf(store, stack), mode: modeName(top) };
}

/** Notes what's held (for the phone's count, and what was offered); only writes when it changed. */
export function noteHeld(store: ModeStore, held: Held[], now = Date.now()) {
  const s = loadModes(store, now);
  const next = held.slice(-HELD_MAX);
  if (JSON.stringify(s.held) === JSON.stringify(next)) return;
  saveModes(store, { ...s, held: next });
}

/**
 * The one thread a "this one" means while Point by Point or Focus is on top (and live), rather than the rundown's slot
 * below it; null otherwise, when the rundown's own resolving applies.
 */
export function focusedThread(store: ModeStore, now = Date.now()): string | null {
  const s = loadModes(store, now);
  if (s.parked) return null;
  const f = [...s.frames].reverse().find((x) => x.kind !== "dictate");
  if (f?.kind === "decisions") {
    const ids = deckThreads(f.walkId ? store.decisionWalk(f.walkId) : null);
    return ids.length === 1 ? ids[0]! : null;
  }
  return f && (f.kind === "focus" || f.kind === "point_by_point") ? (f.itemId ?? null) : null;
}

/** The Decision Deck open on the live (non-parked) mode stack, or null when no Decisions or Thread Triage is open. */
export function openDecisionWalk(store: ModeStore, now = Date.now()): { id: string; walk: DecisionWalk } | null {
  const s = loadModes(store, now);
  if (s.parked) return null;
  const f = s.frames.find((x) => x.kind === "decisions");
  if (!f?.walkId) return null;
  const walk = store.decisionWalk(f.walkId);
  return walk ? { id: f.walkId, walk } : null;
}

/**
 * The Point by Point walkthrough currently open on the live (non-parked) mode stack, or null when Point by Point isn't
 * open. Older saved reply walks stay in `walks` so `walk_reply` `go: "start"` can resume a named thread's own walk,
 * never to hijack an active-walk lookup once the current walkthrough ends, is sent, or is left.
 */
export function openReplyWalk(store: ModeStore, now = Date.now()): { id: string; walk: ReplyWalk } | null {
  const s = loadModes(store, now);
  if (s.parked) return null;
  const f = s.frames.find((x) => x.kind === "point_by_point");
  if (!f?.walkId) return null;
  const walk = store.replyWalk(f.walkId);
  return walk ? { id: f.walkId, walk } : null;
}
