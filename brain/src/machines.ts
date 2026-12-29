// Threads on several machines as one work system. The brain's own machine keeps its ids; another machine's are
// "<machine>|<id>", and their group says where they are ("expo, on Quartz"), so names and commands go to the right
// machine. A machine that hasn't answered yet (asleep, offline) contributes nothing rather than holding everyone up.
import type { Action, Adapter, DocSummary, DocumentText, FirstAsk, LaterLink, ListedThreads, PastReply, Place, Receipt, Report, SignalLink, UsageQuery, UsageSnapshot, WorkItem } from "./adapter.ts";
import { describe } from "./util.ts";

/** A machine's own adapter, when it can be handed sends and starts for later (connector-client.ts `RemoteAdapter`). */
type Later = {
  laterLink(): Omit<LaterLink, "machine" | "prefix">;
  onLater(l: (why: "linked" | "report") => void): () => void;
  signalLink?(): Omit<SignalLink, "deviceId" | "machine" | "prefix">;
  onSignals?(l: (why: "linked" | "signals") => void): () => void;
};

export type Machine = {
  /** Its configured machine name, which is also how it's said: "on Quartz". */
  name: string;
  adapter: Adapter & { readonly isLoaded?: boolean; orgRefusal?(action: Action): string | null; threadsListed?(): ListedThreads | undefined; readonly version?: string; readonly updatesItself?: true } & Partial<Later>;
  /** The brain's own machine: its ids are kept as they are, and its failures are the brain's failures. */
  local?: boolean;
  /** How it's said when it isn't its name: the brain's own machine, by its host name ("Lattice"). */
  said?: string;
};

const SEP = "|";
/** Which threads a computer lists, the 10and2 it runs and whether that updates itself, for the phone; nothing it hasn't said yet. */
export const listedBy = (m: Pick<Machine, "adapter">): { threads?: ListedThreads; version?: string; updatesItself?: true } => {
  const threads = m.adapter.threadsListed?.(), { version, updatesItself } = m.adapter;
  return { ...(threads ? { threads } : {}), ...(version ? { version } : {}), ...(updatesItself ? { updatesItself } : {}) };
};
/** Whether any computer has commands that wait: one does; none does; or undefined, when none says so and one can't be known. */
export const anyHolds = (says: (boolean | undefined)[]): boolean | undefined =>
  says.includes(true) || (says.includes(undefined) ? undefined : false);
const spoken = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

export class Machines implements Adapter {
  readonly name = "machines";
  private readonly machines: Machine[];
  private readonly log: (m: string) => void;

  constructor(machines: Machine[], log: (m: string) => void) {
    this.machines = machines;
    this.log = log;
  }

  get actions(): Adapter["actions"] { return [...new Set(this.machines.flatMap((m) => [...m.adapter.actions]))]; }

  actionsFor(itemId: string): Adapter["actions"] {
    try {
      return this.route(itemId).m.adapter.actions;
    } catch {
      return [];
    }
  }

  orgRefusalFor(target: string, kind: Action["kind"]): string | null {
    try {
      const { m, id } = this.route(target);
      return m.adapter.orgRefusalFor?.(id, kind) ?? null;
    } catch {
      return null;
    }
  }

  private id(m: Machine, id: string): string {
    return m.local ? id : `${m.name}${SEP}${id}`;
  }

  /** Which machine an id belongs to, and its id there. */
  private route(id: string): { m: Machine; id: string } {
    const at = id.indexOf(SEP);
    const remote = at > 0 ? this.machines.find((m) => !m.local && m.name === id.slice(0, at)) : undefined;
    if (remote) return { m: remote, id: id.slice(at + 1) };
    const local = this.machines.find((m) => m.local);
    if (!local) throw new Error(`No machine has ${id}`);
    return { m: local, id };
  }

  connected(itemId?: string): boolean {
    if (itemId !== undefined) {
      const r = this.route(itemId);
      return r.m.adapter.connected(r.id);
    }
    return this.machines.find((m) => m.local)?.adapter.connected() ?? false;
  }

  appOf(itemId: string): string | null {
    const r = this.route(itemId);
    return r.m.adapter.appOf?.(r.id) ?? null;
  }

  threadGroupOf(itemId: string) {
    try {
      const { m, id } = this.route(itemId);
      return m.adapter.threadGroupOf?.(id);
    } catch { return undefined; }
  }

  isLocal(itemId: string): boolean {
    return this.route(itemId).m.local === true;
  }

  connectionStatus(): { name: string; connected: boolean; threads?: ListedThreads; version?: string }[] {
    return this.machines.map((m) => ({ name: m.name, connected: m.adapter.connected(), ...listedBy(m) }));
  }

  holdsCommands(): boolean | undefined {
    return anyHolds(this.machines.map((m) => m.adapter.holdsCommands?.()));
  }

  async list(): Promise<WorkItem[]> {
    const lists = await Promise.all(
      this.machines.map(async (m) => {
        if (m.local) return m.adapter.list();
        if (m.adapter.isLoaded === false) return [];
        const items = await m.adapter.list().catch((e) => {
          this.log(`${m.name}: list failed: ${describe(e)}`);
          return [];
        });
        return items.map((i) => ({
          ...i,
          id: this.id(m, i.id),
          parentId: i.parentId === null ? null : this.id(m, i.parentId),
          group: `${i.group}, on ${spoken(m.name)}`,
          project: i.group,
          machine: spoken(m.name),
        }));
      }),
    );
    return lists.flat();
  }

  async report(id: string): Promise<Report> {
    const r = this.route(id);
    return r.m.adapter.report(r.id);
  }

  async replies(id: string): Promise<PastReply[]> {
    const r = this.route(id);
    return r.m.adapter.replies?.(r.id) ?? Promise.resolve([]);
  }

  async firstAsk(id: string): Promise<FirstAsk | null> {
    const r = this.route(id);
    return r.m.adapter.firstAsk?.(r.id) ?? null;
  }

  async readDocument(id: string, docId: string): Promise<DocumentText | null> {
    const r = this.route(id);
    return r.m.adapter.readDocument?.(r.id, docId) ?? null;
  }
  async findDocuments(id: string, query: string): Promise<DocSummary[] | null> {
    const r = this.route(id);
    return r.m.adapter.findDocuments?.(r.id, query) ?? null;
  }

  async readUsage(query: UsageQuery): Promise<UsageSnapshot[] | null> {
    let anySupported = false;
    const out: UsageSnapshot[] = [];
    await Promise.all(
      this.machines.map(async (m) => {
        if (!m.adapter.readUsage || !m.adapter.connected()) return;
        const snaps = await m.adapter.readUsage(query).catch((e) => {
          this.log(`${m.name}: readUsage failed: ${describe(e)}`);
          return null;
        });
        if (snaps === null) return;
        anySupported = true;
        const label = m.said ?? spoken(m.name);
        for (const s of snaps) out.push({ ...s, machine: label });
      }),
    );
    return anySupported ? out : null;
  }

  /** The time zone of the machine holding `itemId`, as its connector said it; null when it didn't, or no machine has it. */
  timeZone(itemId: string): string | null {
    try {
      const r = this.route(itemId);
      return r.m.adapter.timeZone?.(r.id) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Every machine's places, each said with its machine ("driver, on Quartz", and this machine's by its host name), so
   * the same project on two machines has two names. A machine that hasn't answered has none.
   */
  places(): Place[] {
    return this.machines.flatMap((m) => (m.adapter.isLoaded === false ? [] : (m.adapter.places?.() ?? [])).map((p) => ({ ...p, id: this.id(m, p.id), name: `${p.name}, on ${m.said ?? spoken(m.name)}` })));
  }

  icons(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of this.machines) {
      if (m.adapter.isLoaded === false) continue;
      Object.assign(out, m.adapter.icons?.() ?? {});
    }
    return out;
  }

  async check(action: Action): Promise<string | null> {
    const r = this.route(action.kind === "start_work" ? action.placeId : action.itemId);
    const local = action.kind === "start_work" ? { ...action, placeId: r.id } : { ...action, itemId: r.id };
    if (!r.m.adapter.actions.includes(action.kind)) return r.m.adapter.orgRefusal?.(local) ?? `The app isn't allowed to ${action.kind.replaceAll("_", " ")} on ${r.m.said ?? spoken(r.m.name)}.`;
    return r.m.adapter.check?.(local) ?? null;
  }

  async execute(action: Action, idempotencyKey: string): Promise<Receipt> {
    if (action.kind === "start_work") {
      const r = this.route(action.placeId);
      const receipt = await r.m.adapter.execute({ ...action, placeId: r.id }, idempotencyKey);
      return receipt.ok && receipt.itemId ? { ...receipt, itemId: this.id(r.m, receipt.itemId) } : receipt;
    }
    const r = this.route(action.itemId);
    return r.m.adapter.execute({ ...action, itemId: r.id }, idempotencyKey);
  }

  attachmentRefusal(target: string): string | null {
    const r = this.route(target);
    return r.m.adapter.attachmentRefusal ? r.m.adapter.attachmentRefusal(r.id) : "This computer can't take files from 10 & 2 yet.";
  }

  async putAttachment(target: string, id: string, bytes: Uint8Array): Promise<void> {
    const r = this.route(target);
    await r.m.adapter.putAttachment?.(r.id, id, bytes);
  }

  markRead(itemId: string, watermark: string, idempotencyKey: string): Promise<Receipt | "unsupported"> {
    const r = this.route(itemId);
    return r.m.adapter.markRead?.(r.id, watermark, idempotencyKey) ?? Promise.resolve("unsupported");
  }

  answerHold(itemId: string, questionId: string, run: boolean): Promise<Receipt | "unsupported"> {
    const r = this.route(itemId);
    return r.m.adapter.answerHold?.(r.id, questionId, run) ?? Promise.resolve("unsupported");
  }

  /**
   * Every machine that can be handed sends and starts for later (stage 4b), by its name as said, and what its ids carry
   * before their own (none for this brain's own machine).
   */
  laterLinks(): LaterLink[] {
    return this.machines.flatMap((m) => (m.adapter.laterLink ? [this.laterOf(m)] : []));
  }

  private laterOf(m: Machine): LaterLink {
    const own = m.adapter.laterLink!();
    return Object.defineProperties({ machine: m.said ?? spoken(m.name), prefix: m.local ? "" : `${m.name}${SEP}` } as LaterLink, Object.getOwnPropertyDescriptors(own));
  }

  watchLater(l: (link: LaterLink, why: "linked" | "report") => void): () => void {
    const stops = this.machines.flatMap((m) => (m.adapter.onLater ? [m.adapter.onLater((why) => l(this.laterOf(m), why))] : []));
    return () => stops.forEach((s) => s());
  }

  devices(): { deviceId: string; name: string }[] {
    return this.machines.map((m) => ({ deviceId: m.name, name: m.said ?? spoken(m.name) }));
  }

  signalLinks(): SignalLink[] {
    return this.machines.flatMap((m) => (m.adapter.signalLink ? [this.signalOf(m)] : []));
  }

  private signalOf(m: Machine): SignalLink {
    const own = m.adapter.signalLink!();
    return Object.defineProperties({ deviceId: m.name, machine: m.said ?? spoken(m.name), prefix: m.local ? "" : `${m.name}${SEP}` } as SignalLink, Object.getOwnPropertyDescriptors(own));
  }

  watchSignals(l: (link: SignalLink, why: "linked" | "signals") => void): () => void {
    const stops = this.machines.flatMap((m) => (m.adapter.onSignals ? [m.adapter.onSignals((why) => l(this.signalOf(m), why))] : []));
    return () => stops.forEach((s) => s());
  }

  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    const stops = this.machines.map((m) => m.adapter.watch((ids, urgent) => onChange(ids.map((id) => this.id(m, id)), urgent)));
    return () => stops.forEach((s) => s());
  }

  async close(): Promise<void> {
    await Promise.all(this.machines.map((m) => m.adapter.close().catch(() => {})));
  }
}
