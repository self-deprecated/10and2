// An app builder (Lovable, v0) as a work system, through its own MCP server and the person's own sign-in
// (docs/launch/vibe-tools.md). Neither tells anyone when something changes, so it's asked: its list every so often,
// and a thread again when the list says it moved, while it's running or waiting, and for a while after 10 & 2 sent to
// it. A builder's threads live on its servers, not in a folder here, so the policy's folders don't apply to them; the
// builder being on in the policy is what lets them be seen. Settle, snooze and archive are kept here, as neither
// builder has them. Every send counts once: a send that may have reached the builder is never sent again.
import { createHash } from "node:crypto";
import type { Action, Adapter, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingRefusal, steers, withinCeiling, type Policy } from "../policy.ts";
import { Store } from "../claude/store.ts";
import { ANSWERED, describe, promptRefusal } from "../util.ts";
import { firstAsk } from "../work.ts";
import { SignedOut } from "./oauth.ts";
import { ToolError, Unknown } from "./mcp.ts";
import type { Builder, Place as BuilderPlace, Reading, Thread } from "./source.ts";

export type Options = {
  policy: Policy;
  builder: Builder;
  db: string;
  log: (m: string) => void;
  now?: () => number;
  /** How long a thread that hasn't changed stays in the briefing (14 days). */
  days?: number;
  /** At most this many threads are read (the most recently changed). */
  limit?: number;
  /** How often the list is read: while something runs or was just sent to, and otherwise. */
  busyMs?: number;
  idleMs?: number;
};

type Row = { thread: Thread; reading: Reading; readAt: number; item: WorkItem };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** How long after a send its thread is read on every round, whatever the list says. */
const TOUCH_MS = 15 * 60_000;
/** How often a recent thread is read again even when the list says it hasn't moved (Lovable's chat-only turns). */
const STALE_MS = 5 * 60_000;
const RECENT_MS = 24 * 3600_000;
/** How long a reading is good for a report. */
const REPORT_MS = 5_000;
/** How many earlier replies a report counts, as T3 Code's does. */
const EARLIER_MAX = 9;

export class BuilderAdapter implements Adapter {
  readonly name: string;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle"] as const;
  private readonly opts: Options;
  private readonly builder: Builder;
  private readonly store: Store;
  private readonly now: () => number;
  private rows = new Map<string, Row>();
  /** Threads being read from the builder just now (`fresh`). */
  private reading = new Map<string, Promise<Row>>();
  private placeList: BuilderPlace[] = [];
  private touched = new Map<string, number>();
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private writes = new Set<Promise<Receipt>>();
  private loaded = false;
  private closed = false;
  private up = false;
  private signedOut = false;
  private lastError: string | null = null;

  constructor(opts: Options) {
    this.opts = opts;
    this.builder = opts.builder;
    this.name = opts.builder.agent;
    this.now = opts.now ?? Date.now;
    this.store = new Store(opts.db);
  }

  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && this.up && !this.closed && !!this.opts.policy[this.builder.agent]; }

  async start(): Promise<void> {
    if (this.closed) throw new Error(`${this.builder.name} adapter is closed`);
    if (this.loaded) return;
    await this.poll();
    this.loaded = true;
    for (const l of this.listeners) l([], false);
    this.schedule();
    if (!this.up) throw new Error(this.lastError ?? `couldn't reach ${this.builder.name}`);
  }

  private schedule() {
    if (this.closed) return;
    const busy = [...this.rows.values()].some((r) => r.reading.status === "running") || [...this.touched.values()].some((at) => this.now() - at < TOUCH_MS);
    this.timer = setTimeout(() => { void this.poll().finally(() => this.schedule()); }, busy ? this.opts.busyMs ?? 15_000 : this.opts.idleMs ?? 60_000);
    this.timer.unref();
  }

  /** One round: the list, then each thread that may have changed. One at a time, whoever asks. */
  poll(): Promise<void> {
    this.polling ??= this.round().finally(() => { this.polling = null; });
    return this.polling;
  }

  private async round(): Promise<void> {
    if (this.closed || !this.opts.policy[this.builder.agent]) return;
    const wasUp = this.up;
    const places = this.placeList;
    const changed: string[] = [];
    let urgent = false;
    try {
      this.placeList = await this.builder.places();
      const cutoff = this.now() - (this.opts.days ?? 14) * 86_400_000;
      const threads = (await this.builder.threads(this.placeList))
        .filter((t) => Date.parse(t.updatedAt) >= cutoff || this.rows.has(t.id) || this.touched.has(t.id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, this.opts.limit ?? 50);
      const next = new Map<string, Row>();
      for (const thread of threads) {
        const old = this.rows.get(thread.id);
        const touched = this.now() - (this.touched.get(thread.id) ?? 0) < TOUCH_MS;
        // A thread waiting on you is read again as any recent one is: an answer given in the builder moves it, or shows
        // within STALE_MS; one left waiting for days isn't asked about every round.
        const due = !old || old.thread.updatedAt !== thread.updatedAt || touched || old.reading.status === "running"
          || (this.now() - Date.parse(thread.updatedAt) < RECENT_MS && this.now() - old.readAt > STALE_MS);
        let reading = old?.reading, readAt = old?.readAt ?? 0;
        if (due) {
          try { reading = await this.builder.read(thread); readAt = this.now(); }
          catch (e) { if (e instanceof SignedOut) throw e; if (!old) continue; }
        }
        const row = this.row(thread, reading!, readAt);
        next.set(thread.id, row);
        if (!old || key(old.item) !== key(row.item)) changed.push(thread.id);
        if (row.item.pendingQuestion && row.item.questionId !== old?.item.questionId) urgent = true;
      }
      for (const id of this.rows.keys()) if (!next.has(id)) changed.push(id);
      for (const [id, at] of this.touched) if (this.now() - at >= TOUCH_MS) this.touched.delete(id);
      this.rows = next;
      if (!this.up) this.opts.log(`${this.name}: reading ${this.builder.name}`);
      this.up = true; this.signedOut = false; this.lastError = null;
    } catch (e) {
      const why = e instanceof SignedOut ? `signed out of ${this.builder.name}; \`10and2 ${this.name} login\` signs in again` : describe(e);
      if (why !== this.lastError) this.opts.log(`${this.name}: ${why}`);
      this.lastError = why; this.signedOut = e instanceof SignedOut;
      if (this.up) changed.push(...this.rows.keys());
      this.up = false;
    }
    // A builder can go offline, recover or rename a workspace without a single thread changing.
    if (changed.length || (this.loaded && (wasUp !== this.up || JSON.stringify(places) !== JSON.stringify(this.placeList)))) {
      for (const l of this.listeners) l(changed, urgent);
    }
  }

  private row(thread: Thread, reading: Reading, readAt: number): Row {
    const overlay = this.store.overlay(thread.id);
    const replyAt = reading.replies[0]?.at ?? null;
    const done = reading.status === "completed" || reading.status === "failed" || reading.status === "cancelled";
    const lastRunAt = done ? replyAt ?? thread.updatedAt : null;
    const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
    const updatedAt = [thread.updatedAt, replyAt, reading.runningSince].filter((s): s is string => !!s).sort().at(-1)!;
    const ask = reading.ask;
    const item: WorkItem = {
      id: thread.id, title: thread.title ?? (reading.first ? short(reading.first.text) : `a ${this.builder.name} project`),
      group: this.builder.name, status: reading.status, updatedAt,
      settled: !!overlay.settledAt && !newer(overlay.settledAt) && !ask, settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: !!ask, questionId: ask?.id ?? null, ...(ask ? { questionKind: ask.kind } : {}),
      lastRunAt, createdAt: thread.createdAt,
    };
    return { thread, reading, readAt, item };
  }

  places(): Place[] {
    if (!this.loaded || this.closed || !this.up || !allows(this.opts.policy, "start_work", this.builder.agent)) return [];
    const active = (place: string) => [...this.rows.values()].filter((r) => r.thread.place === place).map((r) => r.item.updatedAt).sort().at(-1) ?? null;
    return this.placeList.map((p) => ({ id: p.id, name: p.name, activeAt: active(p.id), models: [] }));
  }
  async list(): Promise<WorkItem[]> {
    return [...this.rows.values()].filter((r) => !this.store.overlay(r.thread.id).archived).map((r) => ({ ...r.item }));
  }
  private rowOf(id: string): Row {
    const row = this.rows.get(id);
    if (!row || this.store.overlay(id).archived) throw new Error(`That ${this.builder.name} project isn't visible to 10 & 2.`);
    return row;
  }
  /** A thread read just now, or as last read when the builder can't be reached. */
  private async fresh(id: string): Promise<Row> {
    const row = this.rowOf(id);
    if (this.now() - row.readAt < REPORT_MS) return row;
    // Its report and its replies are asked for at once: one read of the builder answers both.
    let reading = this.reading.get(id);
    if (!reading) this.reading.set(id, (reading = this.readAgain(id, row).finally(() => this.reading.delete(id))));
    return reading;
  }
  private async readAgain(id: string, row: Row): Promise<Row> {
    try {
      const next = this.row(row.thread, await this.builder.read(row.thread), this.now());
      this.rows.set(id, next);
      if (key(next.item) !== key(row.item)) for (const l of this.listeners) l([id], next.item.pendingQuestion && next.item.questionId !== row.item.questionId);
      return next;
    } catch { return row; }
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      // Read through the builder, even with a recent listing. Never put back a row
      // the builder removed while this was in flight.
      const fresh = await this.builder.read(this.rowOf(id).thread);
      this.rowOf(id);
      return { text: fresh.replies[0]?.text ?? "", question: null };
    }
    const r = await this.fresh(id), last = r.reading.replies[0] ?? null, ask = r.reading.ask;
    return {
      text: last?.text ?? "", progress: r.item.status === "running" ? r.reading.progress : null,
      question: ask?.question ?? null, choices: ask?.kind === "input" && answers(this.opts.policy, this.builder.agent) ? ask.choices : null,
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null,
      // The times `replies` gives, from the same reading: the brain reads nothing of a thread whose replies lack one
      // counted here. So none from an older reading (the builder couldn't be read just now), and no time that isn't one.
      ...(this.now() - r.readAt < REPORT_MS ? { earlier: r.reading.replies.slice(1, 1 + EARLIER_MAX).map((e) => e.at).filter((at) => Number.isFinite(Date.parse(at))) } : {}),
      ...(r.reading.runningSince && r.item.status === "running" ? { runningSince: r.reading.runningSince } : {}),
    };
  }
  async replies(id: string): Promise<PastReply[]> { return (await this.fresh(id)).reading.replies.map((r) => ({ ...r })); }
  async firstAsk(id: string): Promise<FirstAsk | null> {
    const f = (await this.fresh(id)).reading.first;
    return f ? firstAsk(f.text, f.at, f.complete) : null;
  }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void { this.listeners.add(onChange); return () => { this.listeners.delete(onChange); }; }

  async check(action: Action): Promise<string | null> { return this.preflight(action); }
  private preflight(action: Action): string | null {
    const b = this.builder;
    if (this.closed || !this.loaded) return `${b.name} isn't loaded right now.`;
    if (!this.opts.policy[b.agent]) return `${b.name} is off on this computer.`;
    if (this.signedOut) return `This computer is signed out of ${b.name}. Run 10and2 ${b.agent} login there to sign in again.`;
    if (!allows(this.opts.policy, action.kind, b.agent)) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.placeList.some((p) => p.id === action.placeId)) return `That ${b.name} workspace isn't visible to 10 & 2.`;
      if (action.model !== undefined) return `${b.name} can't start on a chosen model through 10 & 2 yet.`;
      if (!withinCeiling(this.opts.policy, action.profile, b.agent)) return ceilingRefusal(this.opts.policy, action.profile, b.agent, b.name);
      return null;
    }
    const row = this.rows.get(action.itemId);
    if (!row || this.store.overlay(action.itemId).archived) return `That ${b.name} project isn't visible to 10 & 2.`;
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "stop") return `${b.name} doesn't let 10 & 2 stop a running turn. Stop it in ${b.name}.`;
    if (action.kind === "follow_up") return promptRefusal(action, row.item) ?? this.followUpRefusal(row, action.questionId);
    return null;
  }
  private followUpRefusal(row: Row, questionId?: string): string | null {
    const ask = row.reading.ask, agent = this.builder.agent;
    if (questionId !== undefined && ask?.id !== questionId) return ANSWERED;
    if (ask?.kind === "input" && !answers(this.opts.policy, agent)) return `This computer doesn't let 10 & 2 answer ${this.builder.name}'s questions and plans. Answer it in ${this.builder.name}.`;
    if (row.reading.status === "running" && !steers(this.opts.policy, agent)) return `${this.builder.name} is still working on it, and this computer doesn't let 10 & 2 add to a running turn.`;
    return this.builder.followUpRefusal(row.reading);
  }
  refusals(): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", this.builder.agent)) return {};
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) { const why = this.followUpRefusal(row); if (why) out[id] = { follow_up: why }; }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed) return { ok: false, error: `${this.builder.name} adapter is closed.` };
    const digest = hash(JSON.stringify(action));
    const prior = this.repeat(key, digest);
    if (prior) return prior;
    const why = this.preflight(action);
    if (why) return { ok: false, error: why };
    if (action.kind === "stop") return { ok: false, error: `${this.builder.name} doesn't let 10 & 2 stop a running turn. Stop it in ${this.builder.name}.` };
    if (action.kind !== "follow_up" && action.kind !== "start_work") {
      const receipt = this.store.completeOverlay(key, digest, action.itemId, action.kind, new Date(this.now()).toISOString(), action.kind === "snooze" ? action.until : undefined);
      if (!receipt) return this.repeat(key, digest) ?? { ok: false, error: "That operation key was already used." };
      const row = this.rows.get(action.itemId);
      if (row) { this.rows.set(action.itemId, this.row(row.thread, row.reading, row.readAt)); for (const l of this.listeners) l([action.itemId], false); }
      return receipt;
    }
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? this.unknown();
    const pending = this.send(action, key);
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }
  private repeat(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : this.unknown();
  }
  private unknown(): Receipt { return { ok: false, unknown: true, error: `I can't tell whether ${this.builder.name} received that. 10 & 2 won't send it again.` }; }

  private async send(action: Extract<Action, { kind: "follow_up" | "start_work" }>, key: string): Promise<Receipt> {
    let receipt: Receipt;
    try {
      if (action.kind === "start_work") {
        const id = await this.builder.start(action.placeId, action.message, { plan: action.profile.interactionMode === "plan", ...(action.title ? { title: action.title } : {}) });
        this.touched.set(id, this.now());
        receipt = { ok: true, itemId: id };
      } else {
        const row = this.rows.get(action.itemId)!, ask = row.reading.ask;
        if (ask?.kind === "input") await this.builder.answer(row.thread, row.reading, ask, action.message);
        else await this.builder.send(row.thread, action.message);
        this.touched.set(action.itemId, this.now());
        receipt = { ok: true };
      }
    } catch (e) {
      receipt = e instanceof Unknown ? this.unknown()
        : e instanceof SignedOut ? { ok: false, error: `This computer is signed out of ${this.builder.name}. Run 10and2 ${this.builder.agent} login there to sign in again.` }
        : { ok: false, error: e instanceof ToolError ? `${this.builder.name} said: ${describe(e).slice(0, 300)}` : `${this.builder.name} didn't take that (${describe(e)}).` };
    }
    this.store.finish(key, receipt);
    void this.poll();
    return receipt;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([...this.writes, this.polling]);
    this.listeners.clear();
    this.store.close();
  }
}

/** What the brain is told changed. */
const key = (w: WorkItem) => JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.lastRunAt, w.pendingQuestion, w.questionId, w.questionKind]);

/** A title from the first words: its first line, cut at a word to about 60 characters. */
function short(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, " ") ?? "";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30))}…`;
}
