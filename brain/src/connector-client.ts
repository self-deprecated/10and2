// One machine's connector, as an adapter: the brain is the MCP client of the connector's server, over the socket the
// connector opened (docs/launch/contracts.md §2). No Node or Workers APIs here, so the Node brain on Lattice and a
// user's Durable Object can both carry it on their own sockets.
//
// What the brain knows of the machine (its view, rev and tools) is plain data a host can save and restore, so a
// Durable Object that hibernates between frames picks up where it left off without asking again.
import { type ListedThreads, type Older, readThreadGroup, REACH_MODES, type ReachAccess, titleFrom, type SetupResult, type Action, type ActionKind, type Adapter, type CliSignal, type DocSummary, type DocumentText, type FirstAsk, type GroupCapability, type Held, type LaterLink, type LaterRules, type LaunchProfile, type CodingModel, type PastReply, type Place, type Receipt, type Report, type Schedule, type SetAnswer, type SignalAck, type SignalAnswer, type SignalLink, type UsageQuery, type UsageSnapshot, type WirePlace, type WorkItem } from "./adapter.ts";
import { validZone } from "./zone.ts";
import { cleanChecks } from "./receipts.ts";
import { APPS, type App } from "./places.ts";

export const SUBPROTOCOL = "10and2.mcp.1";
export const MCP_VERSION = "2025-06-18";
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';
export const WORK_URI = "tenandtwo://work";
export const CLOSE = { revoked: 4001, replaced: 4002, protocol: 4003 } as const;
const REQUEST_MS = 25_000;
/**
 * A send or a start may take longer than a read to answer: a start in a large repository makes its git worktree first.
 * Timed out, it's "outcome unknown", so it gets this long.
 */
export const WRITE_MS = 90_000;
/** The actions that wait for `WRITE_MS`. An explicit setup read has a shorter deadline of its own. */
/** What one `put_attachment` carries, before base64 (connector/src/protocol.ts `ATTACHMENT_PART`). */
const ATTACHMENT_PART = 512 << 10;
const WRITES: ReadonlySet<string> = new Set(["follow_up", "start_work"]);
/** A link the connector hasn't pinged for this long is treated as down, so a half-open one fails at once. */
export const STALE_MS = 75_000;
const MAX_PENDING = 128;
const ACTIONS: ActionKind[] = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"];
/** JSON-RPC errors that mean the connector did nothing: bad arguments, no such tool, too busy. */
const NOTHING_DONE = new Set([-32602, -32601, -32000]);

export type Connection = { prefix: string; name: string; connected: boolean; threadGroups?: GroupCapability; /** It takes files with a message (0.19.0 on). */ attaches?: true };
const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
/** Match a row as the connector routes it, including an unprefixed default work system. */
export function connectionFor(connections: Connection[], itemId: string): Connection | undefined {
  const colon = itemId.indexOf(":");
  const prefix = colon < 0 ? "" : itemId.slice(0, colon);
  return connections.find((c) => c.prefix === prefix) ?? connections.find((c) => c.prefix === "");
}
export type Refusals = Record<string, Partial<Record<ActionKind, string>>>;
/** What the brain knows of a machine; a host may save it and restore it after a restart or hibernation. */
type Mode = LaunchProfile["runtimeMode"];
const ORG_REFUSAL = "Disabled by your organization's policy.";
const MODES: Mode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];
/**
 * `names`: the connector lets the work system name a new thread itself (its start_work doesn't require a title; 0.6.0
 * on). Absent or false, a start the brain made no title for (titles.ts) is sent one made from its prompt (`titleFrom`),
 * as connectors before it need one. `firstAsks`: it lists `first_ask` (0.10.0 on). `timeZone`: the machine's, as its
 * `serverInfo` said it (0.10.0 on), when that's a zone this runtime knows. `models`: its start_work takes a `model`
 * (its schema lists one, after 0.10.0); absent (a view saved before) or false, a start on a chosen model is refused here.
 * `catalogs`: the models its places offer, by the key each place names (`WirePlace.catalog`), as its last view said
 * them; absent from a connector that sends none (0.10.0 and before), so its places have no `models`. `asks`: its
 * follow_up takes the `questionId` an answer to one question carries (a tap), and refuses it unless the thread asks that
 * question then. Absent or false, the brain refuses the answer before dispatch.
 * `schedules`: it lists `set_schedules` (stage 4a's connector on); `rules` and `held`: its view's `rules` and
 * `schedules` (null and none from a connector without them), what sends and starts for later may do there and what it
 * holds (stage 4b). `version`: the 10and2 it runs, as `serverInfo` said it; absent from a view saved before 25 December.
 * `attachments`: it lists `put_attachment`, so it can be handed files for a message (0.19.0 on); which coding apps there take them, each connection says (`attaches`).
 * `updatesItself`: that 10and2 is the one in 10 & 2 Connect, which keeps itself up to date (0.18.3 on).
 */
export type Saved = { version?: string; updatesItself?: true; checksReplies?: boolean; limitedProjects?: true; org?: string[]; rev: string | null; items: WorkItem[]; places: WirePlace[]; connections: Connection[]; refusals: Refusals; ceiling: Mode; actions: ActionKind[]; names?: boolean; firstAsks?: boolean; documents?: boolean; findsDocuments?: boolean; usage?: boolean; timeZone?: string | null; models?: boolean; catalogs?: Record<string, CodingModel[]>; icons?: Record<string, string>; asks?: boolean; schedules?: boolean; rules?: LaterRules | null; held?: Held[]; holds?: boolean; attachments?: boolean; hasSignals?: boolean; reach?: ReachAccess; signals?: CliSignal[]; signalsRev?: number; older?: Older };
/** The socket, as the host carries it. `lastSeen`: when the connector was last heard from (a frame or a ping). */
export type Wire = { send(text: string): void; close(code: number, reason: string): void; lastSeen(): number };

/** The outcome may or may not have happened: the link dropped or didn't answer in time. */
export class LinkLost extends Error {}
class RpcFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

const str = (v: unknown) => typeof v === "string";
/** A release's number, "0.16.0" or "0.17.0-beta.1": the only form that's shown or compared. */
export const isVersion = (v: unknown): v is string => typeof v === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[\w.]{1,20})?$/.test(v);
const reportedReach = (value: unknown) => REACH_MODES.find((mode) => mode === value);
const validItem = (i: any) => i && str(i.id) && str(i.title) && str(i.group) && str(i.updatedAt) && ["running", "waiting", "completed", "failed", "cancelled", "idle"].includes(i.status) &&
  typeof i.settled === "boolean" && typeof i.pendingQuestion === "boolean" && (i.parentId === null || str(i.parentId)) && (i.snoozedUntil === null || str(i.snoozedUntil));
function validRead(f: any): boolean {
  return f && str(f.rev) && typeof f.full === "boolean" && Array.isArray(f.items) && f.items.every(validItem) &&
    Array.isArray(f.removed) && f.removed.every(str) &&
    Array.isArray(f.places) && f.places.every((p: any) => p && str(p.id) && str(p.name) && (p.activeAt === null || str(p.activeAt))) &&
    Array.isArray(f.connections) && f.connections.every((c: any) => c && str(c.prefix) && str(c.name) && typeof c.connected === "boolean") &&
    f.refusals && typeof f.refusals === "object" && Object.values(f.refusals).every((r: any) => r && typeof r === "object" && Object.values(r).every(str)) &&
    MODES.includes(f.ceiling);
}
/** A group reference is local to this message. Expand before saving, then validate each row against
 * its own connection in indexGroups. Walk backwards so a reference can never follow another reference. */
function unpackGroups(items: (WorkItem & { threadGroupFrom?: unknown })[]) {
  for (let k = items.length - 1; k >= 0; k--) {
    const row = items[k]!;
    const from = row.threadGroupFrom;
    if (from === undefined) continue;
    delete row.threadGroupFrom;
    if (row.threadGroup !== undefined || typeof from !== "number" || !Number.isInteger(from) || from < 0 || from >= k) continue;
    const source = items[from]!;
    if (source.threadGroupFrom === undefined && source.threadGroup) row.threadGroup = source.threadGroup;
  }
}
/** At most this many lists, each of this many models, are kept from a view: more than any coding app offers. */
const CATALOGS_MAX = 200;
const MODELS_MAX = 200;
/** At most this many project icons, each a small verified raster data URI (<= 32 KB raw ≈ 43 KB base64), or `text:` and
 *  the emoji or monogram its work system shows for it. */
const ICONS_MAX = 100;
const ICON_URI = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const ICON_URI_MAX = 48_000;
const ICON_TEXT = /^text:[^\p{Cc}\s]{1,32}$/u;

function iconsOf(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, uri] of Object.entries(v)) {
    if (Object.keys(out).length >= ICONS_MAX) break;
    if (/^[0-9a-f]{8,32}$/.test(k) && typeof uri === "string" && uri.length <= ICON_URI_MAX && (ICON_URI.test(uri) || ICON_TEXT.test(uri))) out[k] = uri;
  }
  return out;
}
/**
 * A view's `catalogs`, as far as they can be read: a list that isn't one is dropped, and so is a model without an id
 * (1–200 characters, sent back as is) and a name (1–100, said), or a name it has already on that provider (one per
 * name and provider). A provider (1–100) is kept where there's one; any other is none. Never a reason to refuse the
 * view: an odd list costs that list. Absent: the connector sends none (an older one).
 */
function catalogsOf(v: unknown): Record<string, CodingModel[]> | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const text = (s: unknown, max: number): s is string => typeof s === "string" && s.trim() !== "" && s.length <= max;
  return Object.fromEntries(Object.entries(v).filter(([, list]) => Array.isArray(list)).slice(0, CATALOGS_MAX).map(([key, list]: [string, unknown[]]) => {
    const seen = new Set<string>();
    const provider = (m: any): string | undefined => (text(m.provider, 100) ? m.provider.trim() : undefined);
    const once = (m: any) => `${m.name.trim().toLowerCase()}|${provider(m)?.toLowerCase() ?? ""}`;
    const models = list.filter((m: any) => m && text(m.id, 200) && text(m.name, 100) && !seen.has(once(m)) && !!seen.add(once(m)));
    return [key, models.slice(0, MODELS_MAX).map((m: any) => ({ id: m.id, name: m.name.trim(), ...(provider(m) ? { provider: provider(m) } : {}) }))];
  }));
}
const RULES: LaterRules[] = ["off", "send", "start"];
const HELD_STATES = ["waiting", "firing", "sent", "not_sent", "missed", "cancelled", "unknown", "refused"];
const SIGNAL_VERBS = ["ask", "tell", "done"];
const SIGNAL_STATES = ["open", "handed_off", "answered", "cancelled", "expired"];
const SIGNAL_SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const validIso = (v: unknown) => typeof v === "string" && v.length >= 10 && v.length <= 40 && Number.isFinite(Date.parse(v));
const validSignal = (s: any): s is CliSignal => !!(
  s && str(s.id) && s.id.startsWith("s-") && s.id.length <= 80 &&
  SIGNAL_VERBS.includes(s.verb) &&
  str(s.text) && s.text.length <= (s.verb === "ask" ? 240 : 120) &&
  typeof s.steerable === "boolean" &&
  SIGNAL_STATES.includes(s.state) &&
  validIso(s.createdAt) && validIso(s.expiresAt) &&
  (s.threadId === undefined || (str(s.threadId) && s.threadId.length <= 200)) &&
  (s.source === undefined || (typeof s.source === "string" && SIGNAL_SOURCE_RE.test(s.source))) &&
  (s.choices === undefined || (Array.isArray(s.choices) && s.choices.length <= 3 && s.choices.every((c: unknown) => str(c) && (c as string).length <= 40))) &&
  (s.confirm === undefined || s.confirm === true) &&
  (s.wantsCall === undefined || s.wantsCall === true) &&
  (s.yours === undefined || (str(s.yours) && s.yours.length <= 120)) &&
  (s.held === undefined || (str(s.held) && s.held.length <= 120)) &&
  (s.docId === undefined || (str(s.docId) && s.docId.length <= 120)) &&
  (s.detail === undefined || (str(s.detail) && s.detail.length <= 1000))
);
const optStr = (v: unknown) => v === undefined || (typeof v === "string" && v.length <= 2000);
/** A held row the brain can read: its id and state, and every field it has of the shape it should be; others are left out. */
const validHeld = (h: any): h is Held => h && str(h.id) && h.id.length <= 200 && HELD_STATES.includes(h.state) && optStr(h.code) && optStr(h.why) && optStr(h.app) && optStr(h.at) && optStr(h.firedAt) &&
  (h.receipt === undefined || validReceipt(h.receipt)) && (h.after === undefined || (h.after && (h.after.lastRunAt === null || str(h.after.lastRunAt)) && (h.after.questionId === null || str(h.after.questionId))));
const validFirstAsk = (f: any): f is FirstAsk | null => f === null || (f && str(f.text) && str(f.at) && typeof f.complete === "boolean");
const validDocument = (d: any): d is DocumentText => d && str(d.id) && str(d.name) && typeof d.text === "string" && str(d.contentHash);
const validDocSummary = (d: any): d is DocSummary => d && str(d.id) && str(d.name) && Number.isFinite(d.minutes) && Array.isArray(d.headings) && d.headings.every((h: unknown) => typeof h === "string") && str(d.contentHash);
const validUsageSnapshot = (s: any): s is UsageSnapshot => s && typeof s === "object" && str(s.readAt) && str(s.timeZone) && str(s.sinceDay) && str(s.untilDay)
  && (s.buckets === undefined || Array.isArray(s.buckets))
  && (s.sources === undefined || Array.isArray(s.sources))
  && (s.accessRequests === undefined || Array.isArray(s.accessRequests))
  && (s.limits === undefined || Array.isArray(s.limits));
const validReceipt = (r: any): r is Receipt => r && (r.ok === true ? r.itemId === undefined || str(r.itemId) : r.ok === false && str(r.error));
/** The fields the briefing diffs on, and what a question waits on; an updatedAt-only change means nothing to it. */
const briefed = (i: WorkItem) => JSON.stringify([i.status, i.title, i.settled, i.snoozedUntil, i.pendingQuestion, i.questionId ?? null, i.questionKind ?? null, i.lastRunAt ?? null, i.group, i.parentId, i.visitedAt ?? null]);
/** Absent from a connector that lists every settled thread and doesn't say. */
const olderOf = (v: any): Older | undefined =>
  v && typeof v === "object" && Number.isSafeInteger(v.left) && v.left >= 0 && (v.days === null || (Number.isSafeInteger(v.days) && v.days >= 1)) ? { days: v.days, left: v.left } : undefined;
const inInbox = (i: WorkItem) => i.parentId === null && !i.settled;
const spoken = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
const targetOf = (a: Action) => (a.kind === "start_work" ? a.placeId : a.itemId);

type RemoteOptions = {
  timeoutMs: number; writeTimeoutMs: number; listTimeoutMs: number; staleMs: number;
  now: () => number; log: (m: string) => void;
  /** A work view has changed ids (or "all" for a full replacement). Other state saves omit the second argument. */
  onSaved?: (s: Saved, changed?: "all" | readonly string[]) => void;
  onRefreshing?: () => void;
};

export class RemoteAdapter implements Adapter {
  readonly name: string;
  private wire: Wire | null = null;
  /** The handshake is done on the current wire: tools listed, subscribed, first view read. */
  private live = false;
  private loaded = false;
  private state: Saved = { rev: null, items: [], places: [], connections: [], refusals: {}, ceiling: "approval-required", actions: [] };
  private groups = new Map<string, WorkItem["threadGroup"]>();
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private readonly laterListeners = new Set<(why: "linked" | "report") => void>();
  private readonly signalListeners = new Set<(why: "linked" | "signals") => void>();
  private reading: Promise<void> | null = null;
  private readAgain = false;
  private readonly ready: Promise<void>;
  private markReady!: () => void;
  private firstList: Promise<void> | null = null;
  private readonly opts: RemoteOptions;

  constructor(name: string, opts: Partial<RemoteOptions> = {}) {
    this.name = name;
    this.opts = { timeoutMs: opts.timeoutMs ?? REQUEST_MS, writeTimeoutMs: opts.writeTimeoutMs ?? opts.timeoutMs ?? WRITE_MS, listTimeoutMs: opts.listTimeoutMs ?? 15_000, staleMs: opts.staleMs ?? STALE_MS, now: opts.now ?? (() => Date.now()), onSaved: opts.onSaved, onRefreshing: opts.onRefreshing, log: opts.log ?? (() => {}) };
    this.ready = new Promise((r) => { this.markReady = r; });
  }

  // --- the link ---

  /** What the brain last knew, from before a restart or hibernation; reads are answered from it at once. */
  restore(saved: Saved) {
    this.state = structuredClone(saved);
    this.state.reach = reportedReach(saved.reach);
    // An older brain may have saved message-local offsets from several deltas. Only a fresh
    // whole view can resolve them. Never treat a delta's index as an index into the saved list.
    for (const i of this.state.items) {
      if ("threadGroupFrom" in i) {
        delete i.threadGroupFrom;
        this.state.rev = null;
      }
    }
    this.indexGroups();
    this.loaded = true;
    this.markReady();
  }
  get saved(): Saved { return structuredClone(this.state); }
  /** The rows as they are, for a host's list, which copies each: nobody changes what's in one (`gate`, `typed`). */
  get items(): readonly Readonly<WorkItem>[] { return this.state.items; }

  /** Applies equally to a read and a hibernated link, which resumes without a handshake. */
  private indexGroups() {
    const previous = this.groups;
    this.groups = new Map();
    for (const i of this.state.items) {
      if (i.threadGroup === undefined) continue;
      const c = this.connectionOf(i.id);
      if (!c?.connected || c.threadGroups?.enabled !== true) {
        delete i.threadGroup;
        continue;
      }
      // Deltas retain untouched rows. Reuse the already validated, frozen membership by identity.
      if (previous.get(i.id) !== i.threadGroup) {
        const group = readThreadGroup(i.threadGroup);
        if (group === undefined) { delete i.threadGroup; continue; }
        i.threadGroup = group && Object.freeze(group);
      }
      this.groups.set(i.id, i.threadGroup);
    }
  }
  threadGroupOf(itemId: string) { return this.groups.get(itemId); }

  /**
   * A new link for this machine. `resumed`: the same socket after hibernation, already initialized, so nothing is asked
   * again. Otherwise the brain initializes, lists tools, subscribes and reads; until then the machine isn't connected.
   */
  attach(wire: Wire, resumed = false) {
    if (this.wire && this.wire !== wire) {
      const previous = this.wire;
      this.detach(previous);
      previous.close(CLOSE.replaced, "replaced");
    }
    this.wire = wire;
    this.live = resumed && this.loaded;
    if (!resumed) void this.handshake(wire);
    else if (this.live && this.state.rev === null) void this.read(wire).catch(() => {});
  }

  private async handshake(wire: Wire) {
    try {
      const init = await this.request("initialize", { protocolVersion: MCP_VERSION, capabilities: { experimental: { "tenandtwo/signals": true } }, clientInfo: { name: "10and2-brain", version: "1" } }, wire);
      if (init?.protocolVersion !== MCP_VERSION) throw new RpcFailure(-32600, `the connector speaks MCP ${init?.protocolVersion}, not ${MCP_VERSION}`);
      // Saved with the tool list, next.
      this.state.timeZone = validZone(init?.serverInfo?.timeZone);
      this.state.version = isVersion(init?.serverInfo?.version) ? init.serverInfo.version : undefined;
      this.state.updatesItself = init?.serverInfo?.updatesItself === true || undefined;
      this.notify("notifications/initialized", wire);
      await this.listTools(wire);
      await this.request("resources/subscribe", { uri: WORK_URI }, wire);
      await this.read(wire);
      // The handshake ends with the first set of sends and starts for later (stage 4b), sent even when it's empty: until
      // one is applied on this link, the computer fires none (Stop always wins).
      if (this.wire === wire) {
        this.emitLater("linked");
        this.emitSignals("linked");
      }
    } catch (e) {
      if (this.wire !== wire) return;
      this.opts.log(`${this.name}: connector handshake failed (${e instanceof Error ? e.message : e})`);
      wire.close(CLOSE.protocol, "handshake failed");
      this.detach(wire);
    }
  }

  /** A frame from the connector (keep-alives are the host's). False when it breaks the protocol: close with 4003. */
  receive(wire: Wire, text: string): boolean {
    if (wire !== this.wire) return true;
    let m: any;
    try { m = JSON.parse(text); } catch { return false; }
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return false;
    if (typeof m.method === "string") {
      if (m.id !== undefined) {
        // The brain serves nothing; answer so the connector isn't left waiting.
        wire.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "The brain serves no requests." } }));
        return true;
      }
      if (m.method === "notifications/resources/updated" && m.params?.uri === WORK_URI) { if (this.live) void this.read(wire).catch(() => {}); return true; }
      if (m.method === "notifications/tools/list_changed") { if (this.live) void this.listTools(wire).catch(() => {}); return true; }
      return true;
    }
    if (typeof m.id !== "number") return false;
    const p = this.pending.get(m.id);
    if (!p) return true;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new RpcFailure(typeof m.error.code === "number" ? m.error.code : -32603, String(m.error.message ?? "The connector failed.")));
    else p.resolve(m.result);
    return true;
  }

  /** The link closed: whatever it was asked and hasn't answered may or may not have happened. */
  detach(wire: Wire) {
    if (wire !== this.wire) return;
    this.wire = null; this.live = false;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new LinkLost(`The link to ${spoken(this.name)} dropped; the outcome may be unknown.`)); }
    this.pending.clear();
    this.emit(this.state.items.map((i) => i.id));
  }

  revoke() {
    const wire = this.wire;
    if (wire) { this.detach(wire); wire.close(CLOSE.revoked, "revoked"); }
  }

  private async listTools(wire: Wire) {
    const r = await this.request("tools/list", {}, wire);
    const tools: any[] = Array.isArray(r?.tools) ? r.tools : [];
    const names: unknown[] = tools.map((t) => t?.name);
    this.state.actions = ACTIONS.filter((a) => names.includes(a));
    const schema = tools.find((t) => t?.name === "start_work")?.inputSchema;
    const required = schema?.required;
    this.state.names = Array.isArray(required) && !required.includes("title");
    // A start on a chosen model goes only to a connector that takes one: an older one refuses the field.
    this.state.models = !!schema?.properties && typeof schema.properties === "object" && Object.hasOwn(schema.properties, "model");
    this.state.firstAsks = names.includes("first_ask");
    this.state.checksReplies = tools.find((t) => t?.name === "read_report")?._meta?.["tenandtwo/checkReply"] === true;
    this.state.asks = !!tools.find((t) => t?.name === "follow_up")?.inputSchema?.properties?.questionId;
    this.state.schedules = names.includes("set_schedules");
    // Commands that wait: it holds them (its list isn't empty), and lets one run or stops it with `answer_hold`.
    this.state.holds = names.includes("answer_hold");
    this.state.attachments = names.includes("put_attachment");
    this.state.documents = names.includes("read_document");
    this.state.findsDocuments = names.includes("find_documents");
    this.state.usage = names.includes("read_usage");
    this.state.hasSignals = names.includes("ack_signal") && names.includes("answer_signal");
    this.opts.onSaved?.(this.saved);
  }

  /** Reads the view (a delta since the last rev), one read at a time; a notice during a read reads once more after. */
  private read(wire: Wire): Promise<void> {
    if (this.live) this.opts.onRefreshing?.();
    if (this.reading) { this.readAgain = true; return this.reading; }
    this.reading = (async () => {
      do {
        this.readAgain = false;
        // A revision belongs to its link. A new one must give us the whole list,
        // even if this computer had a saved view from a previous connection.
        const uri = this.live && this.state.rev ? `${WORK_URI}?since=${encodeURIComponent(this.state.rev)}` : WORK_URI;
        const r = await this.request("resources/read", { uri }, wire);
        let f: any;
        try { f = JSON.parse(r?.contents?.[0]?.text); } catch { f = null; }
        if (!validRead(f)) throw new RpcFailure(-32600, "the connector's view isn't valid");
        if (wire !== this.wire) return;
        unpackGroups(f.items);
        this.apply(f);
        if (this.readAgain) this.opts.onRefreshing?.();
      } while (this.readAgain && wire === this.wire);
    })().finally(() => { this.reading = null; });
    return this.reading;
  }

  private apply(f: { limitedProjects?: unknown; org?: unknown; rev: string; full: boolean; items: WorkItem[]; removed: string[]; groupOnly?: unknown; places: WirePlace[]; catalogs?: unknown; icons?: unknown; connections: Connection[]; refusals: Refusals; ceiling: Mode; rules?: unknown; schedules?: unknown; reach?: unknown; signals?: unknown; signalsRev?: unknown; older?: unknown }) {
    const before = new Map(this.state.items.map((i) => [i.id, i]));
    const wasLive = this.live;
    let next: Map<string, WorkItem>;
    let changed: string[];
    if (f.full) {
      next = new Map(f.items.map((i) => [i.id, i]));
      // A machine that just linked is briefed in full; afterwards only what the briefing diffs on counts.
      changed = [...new Set([...before.keys(), ...next.keys()])].filter((id) => !wasLive || !before.has(id) || !next.has(id) || briefed(before.get(id)!) !== briefed(next.get(id)!));
    } else {
      next = new Map(before);
      for (const id of f.removed) next.delete(id);
      for (const i of f.items) next.set(i.id, i);
      // Group-only deltas update the live index without waking report readers, waits or callbacks.
      // Only the connector sees touches and the original names. Two different names can mask to the same text.
      const quiet = new Set(Array.isArray(f.groupOnly) ? f.groupOnly : []);
      changed = [...f.items.filter((i) => {
        const old = before.get(i.id);
        return !wasLive || !old || !quiet.has(i.id) || briefed(old) !== briefed(i);
      }).map((i) => i.id), ...f.removed.filter((id) => before.has(id))];
    }
    // A computer can link before its coding app has any work. Show its first open thread
    // as promptly as on the initial link, so setup can't send the phone to an empty Inbox.
    const firstThread = wasLive && f.items.some(inInbox) && !this.state.items.some(inInbox);
    const urgent = f.items.some((i) => i.pendingQuestion && (!before.get(i.id)?.pendingQuestion || (before.get(i.id)?.questionId ?? null) !== (i.questionId ?? null)));
    // What it holds for later and lets them do (stage 4a's connector on; an older one has neither): whole each time.
    const rules = RULES.includes(f.rules as LaterRules) ? (f.rules as LaterRules) : null;
    const held = Array.isArray(f.schedules) ? f.schedules.filter(validHeld) : [];
    const signals = Array.isArray(f.signals)
      ? f.signals.filter(validSignal)
      : (f.full || !this.state.hasSignals ? [] : (this.state.signals ?? []));
    const signalsRev = typeof f.signalsRev === "number" && Number.isInteger(f.signalsRev)
      ? f.signalsRev
      : (f.full || !this.state.hasSignals ? 0 : (this.state.signalsRev ?? 0));
    const signalsChanged = signalsRev !== (this.state.signalsRev ?? 0) || (f.full && (this.state.signals?.length ?? 0) !== signals.length);
    const incomingIcons = iconsOf(f.icons);
    const mergedIcons = f.full ? incomingIcons : { ...(this.state.icons ?? {}), ...incomingIcons };
    const usedIcons = new Set([...next.values()].map((i) => i.icon).filter((k): k is string => typeof k === "string"));
    const icons: Record<string, string> = {};
    for (const k of usedIcons) if (Object.hasOwn(mergedIcons, k)) icons[k] = mergedIcons[k]!;
    // The catalogs come whole with every read, as the places do.
    const org = Array.isArray(f.org) && f.org.length <= 32 && f.org.every(str) ? f.org : undefined;
    this.state = { ...this.state, org, limitedProjects: f.limitedProjects === true ? true : undefined, rev: f.rev, items: [...next.values()], places: f.places, catalogs: catalogsOf(f.catalogs), ...(Object.keys(icons).length ? { icons } : { icons: undefined }), connections: f.connections, refusals: f.refusals, ceiling: f.ceiling, rules, held, reach: reportedReach(f.reach), signals, signalsRev, older: olderOf(f.older) };
    this.indexGroups();
    this.loaded = true; this.live = true; this.markReady();
    // Only a work view (even an empty one) confirms the link. Saving tools or schedules does not.
    this.opts.onSaved?.(this.saved, f.full ? "all" : changed);
    if (changed.length) this.emit(changed, urgent || !wasLive || firstThread);
    // The handshake's own first read says it's linked once it's done; any later one is a report.
    if (wasLive) this.emitLater("report");
    if (wasLive && signalsChanged) this.emitSignals("signals");
  }

  private request(method: string, params: object, wire = this.wire, timeoutMs = this.opts.timeoutMs): Promise<any> {
    if (!wire || wire !== this.wire) return Promise.reject(new LinkLost(`${spoken(this.name)} isn't connected right now.`));
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new RpcFailure(-32000, `${spoken(this.name)} has too many requests waiting.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new LinkLost(`${spoken(this.name)} didn't answer in time; the outcome may be unknown.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { wire.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new LinkLost(`${spoken(this.name)} isn't connected right now.`)); }
    });
  }
  private notify(method: string, wire: Wire) { wire.send(JSON.stringify({ jsonrpc: "2.0", method })); }

  // --- the adapter ---

  get isLoaded() { return this.loaded; }
  get documentsEnabled() { return !!this.state.documents; }
  get actions(): readonly ActionKind[] { return this.state.actions; }
  /**
   * The machine itself is reporting: its link is up and heard from within `staleMs`, whatever its agent apps say (a
   * computer offline, docs/launch/engine.md §11 item 7, is this false, never T3 Code down on a live computer).
   */
  linked(): boolean { return this.live && !!this.wire && this.opts.now() - this.wire.lastSeen() <= this.opts.staleMs; }
  /** When the current link last heard from the machine (a frame, a ping, its opening); null with none (the host knows when the last one closed). */
  heardAt(): number | null { return this.wire ? this.wire.lastSeen() : null; }
  connected(itemId?: string): boolean {
    if (!this.linked()) return false;
    const conns = this.state.connections;
    if (itemId === undefined) return conns.some((c) => c.connected);
    return this.connectionOf(itemId)?.connected ?? false;
  }
  /** The work system holding `itemId` by its own name ("T3 Code"), as this machine's view last listed it, or null. */
  appOf(itemId: string): string | null {
    const c = this.connectionOf(itemId);
    return c ? (Object.hasOwn(APPS, c.name) ? APPS[c.name as App] : c.name) : null;
  }
  private connectionOf(itemId: string): Connection | undefined {
    return connectionFor(this.state.connections, itemId);
  }
  /**
   * Whether this computer has commands that wait for the user (its list isn't empty), as it last said. Undefined when it
   * hasn't said, or said none and is offline: a list made there meanwhile isn't known here yet.
   */
  holdsCommands(): boolean | undefined { return this.state.holds || (this.linked() ? this.state.holds : undefined); }
  /** The 10and2 this computer ran when it last linked; undefined until it links and says. */
  get version(): string | undefined { return this.state.version; }
  get updatesItself(): true | undefined { return this.state.updatesItself; }
  /**
   * Which threads this computer lists; undefined until it has sent any. One from before 0.17.0 doesn't say what it leaves
   * out: it lists every settled thread, so that's none, however old.
   */
  threadsListed(): ListedThreads | undefined {
    const { older = { days: null, left: 0 }, items, rev } = this.state;
    if (rev === null && !items.length) return undefined;
    const top = items.filter((i) => i.parentId === null);
    const settled = top.filter((i) => i.settled).length;
    return { ...older, open: top.length - settled, settled };
  }
  async list(): Promise<WorkItem[]> {
    this.firstList ??= new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.opts.listTimeoutMs);
      void this.ready.then(() => { clearTimeout(timer); resolve(); });
    });
    await this.firstList;
    return this.items.map((i) => ({ ...i }));
  }
  /**
   * Each place with its models, from the catalog it names (none named: none offered); a connector that sends no
   * catalogs gives places with no `models` at all.
   */
  places(): Place[] {
    const catalogs = this.state.catalogs;
    return this.state.places.map(({ catalog, models: _, ...p }: WirePlace & { models?: unknown }) =>
      catalogs ? { ...p, models: typeof catalog === "string" && Object.hasOwn(catalogs, catalog) ? catalogs[catalog].map((m) => ({ ...m })) : [] } : p);
  }
  icons(): Record<string, string> {
    return this.state.icons ? { ...this.state.icons } : {};
  }
  /** An ordinary report may contain saved words after a read failure. Only ask a connector
   * that offers a fresh, content-free setup check on the current link. */
  get checksReplies() { return this.state.checksReplies === true; }

  async checkReply(id: string): Promise<SetupResult> {
    if (!this.checksReplies || !this.connected(id)) return "failed";
    try {
      const r = await this.request("tools/call", { name: "read_report", arguments: { id }, _meta: { "tenandtwo/checkReply": true } }, this.wire, 3_000);
      if (r?.error !== undefined || (r?.isError !== undefined && r.isError !== false)) return "failed";
      const result = r?.structuredContent;
      if (!result || !Object.hasOwn(result, "setup") || Object.keys(result).length !== 1 || !Array.isArray(r.content) || r.content.length) return "failed";
      return result.setup === "read" || result.setup === "empty" ? result.setup : "failed";
    } catch { return "failed"; }
  }
  async report(id: string): Promise<Report> {
    const { checks, checksUnread, running, runningSince, runningId, ...r } = (await this.tool("read_report", { id })) as Report;
    // Tests passed or failed (docs/launch/engine.md §11 stage 3.10): only what a receipt may carry, whatever the machine
    // sent (an older connector sends none).
    const clean = cleanChecks(checks), now = cleanChecks(running);
    const since = now && typeof runningSince === "string" && Number.isFinite(Date.parse(runningSince)) ? runningSince : null;
    const run = now && typeof runningId === "string" && runningId.length > 0 && runningId.length <= 200 ? runningId : null;
    return { ...r, ...(clean ? { checks: clean } : checksUnread === true ? { checksUnread: true as const } : {}), ...(now ? { running: now, ...(since ? { runningSince: since } : {}), ...(run ? { runningId: run } : {}) } : {}) };
  }
  async replies(id: string): Promise<PastReply[]> { return ((await this.tool("past_replies", { id })) as { replies: PastReply[] }).replies; }
  /** Null from a connector before 0.10.0, which has no `first_ask`. */
  async firstAsk(id: string): Promise<FirstAsk | null> {
    if (!this.state.firstAsks) return null;
    const first = ((await this.tool("first_ask", { id })) as { first?: unknown } | undefined)?.first ?? null;
    if (!validFirstAsk(first)) throw new Error(`${spoken(this.name)} answered with a first message the app doesn't understand.`);
    return first;
  }
  /** Null from a connector that hasn't opted into linked documents or predates `read_document`. */
  async readDocument(id: string, docId: string): Promise<DocumentText | null> {
    if (!this.state.documents && this.state.org?.includes("documents")) throw new Error(ORG_REFUSAL);
    if (!this.state.documents) return null;
    const doc = await this.tool("read_document", { id, docId });
    if (!validDocument(doc)) throw new Error(`${spoken(this.name)} answered with a document the app doesn't understand.`);
    return doc;
  }
  /** Null from a connector that hasn't opted into documents or predates `find_documents` (0.17.0). */
  async findDocuments(id: string, query: string): Promise<DocSummary[] | null> {
    if (!this.state.documents && this.state.org?.includes("documents")) throw new Error(ORG_REFUSAL);
    if (!this.state.findsDocuments) return null;
    const docs = ((await this.tool("find_documents", { id, query: query.slice(0, 200) })) as { docs?: unknown } | undefined)?.docs;
    if (!Array.isArray(docs) || !docs.every(validDocSummary)) throw new Error(`${spoken(this.name)} answered with documents the app doesn't understand.`);
    return docs;
  }
  /** Null from a connector without `read_usage` (older version or no usage-capable work system on that computer). */
  async readUsage(query: UsageQuery): Promise<UsageSnapshot[] | null> {
    if (!this.state.usage) return null;
    const res = (await this.tool("read_usage", query)) as { snapshots?: unknown } | undefined;
    if (!Array.isArray(res?.snapshots) || !res.snapshots.every(validUsageSnapshot)) {
      throw new Error(`${spoken(this.name)} answered with usage data the app doesn't understand.`);
    }
    return res.snapshots.map((s) => ({ ...s, machine: spoken(this.name) }));
  }
  /** Every item here is on this one machine. */
  timeZone(): string | null { return this.state.timeZone ?? null; }

  orgRefusalFor(target: string, kind: ActionKind): string | null {
    const org = this.state.org;
    if (!org) return null;
    const prefix = target.includes(":") ? target.split(":")[0] : "";
    return org.includes(kind) || org.includes("agent:" + prefix) ? ORG_REFUSAL : null;
  }

  /** A stale proposal can outlive a policy change, including the removal of its whole work system. */
  orgRefusal(action: Action, scheduled = false): string | null {
    const org = this.state.org;
    if (!org) return null;
    if (this.orgRefusalFor(targetOf(action), action.kind)) return ORG_REFUSAL;
    if (scheduled && org.includes("rules") && (this.state.rules === "off" || (action.kind === "start_work" && this.state.rules !== "start"))) return ORG_REFUSAL;
    if (action.kind === "start_work" && org.includes("maxRuntimeMode") && MODES.indexOf(action.profile.runtimeMode) > MODES.indexOf(this.state.ceiling)) return ORG_REFUSAL;
    return null;
  }

  /** From what the machine last said: no round trip, so a proposal never waits on the link. Execute checks again. */
  async check(action: Action): Promise<string | null> {
    if (this.orgRefusal(action)) return ORG_REFUSAL;
    if (!this.connected(targetOf(action))) return `${spoken(this.name)} isn't connected right now, so the app can't change anything there.`;
    return this.allows(action);
  }

  /** The machine's own saved word on `action` (its tools, its ceiling, its refusals), whether or not it's connected now. */
  allows(action: Action): string | null {
    if (this.orgRefusal(action)) return ORG_REFUSAL;
    const target = targetOf(action);
    if (!this.state.actions.includes(action.kind)) {
      if (action.kind === "stop" && this.state.actions.includes("follow_up")) return `10 & 2 on ${spoken(this.name)} can't stop a running thread until it's updated.`;
      return `The app isn't allowed to ${action.kind.replaceAll("_", " ")} on ${spoken(this.name)}.`;
    }
    if (action.kind === "start_work" && MODES.indexOf(action.profile.runtimeMode) > MODES.indexOf(this.state.ceiling)) return `The ${action.profile.name} profile asks for more access than ${spoken(this.name)} allows.`;
    if (action.kind === "start_work" && action.model !== undefined) {
      // A view with catalogs is from a connector that takes a model (they came together): a link resumed with what an
      // older brain saved has never listed its tools again, so has no `models` yet.
      if (!(this.state.models ?? this.state.catalogs !== undefined)) return `10 & 2 on ${spoken(this.name)} can't start a thread on a chosen model until it's updated. Ask the user whether to start it as usual.`;
      // Which models it takes now is the connector's to say (it checks before sending anything): a model the brain chose
      // from this list may be listed under another of T3's providers by the yes, and T3 still takes it.
    }
    return this.state.refusals[target]?.[action.kind] ?? null;
  }

  // --- sends and starts for later (docs/launch/engine.md §5; contracts §2; stage 4b) ---

  /**
   * This machine as the brain hands it sends and starts for later (`LaterLink`, without its name and prefix, which the
   * adapter spanning it adds): what it last said, read when asked.
   */
  laterLink(): Omit<LaterLink, "machine" | "prefix"> {
    const self = this;
    return {
      get tool() { return !!self.state.schedules; },
      get rules() { return self.state.rules ?? null; },
      get ceiling() { return self.state.ceiling; },
      get held() { return (self.state.held ?? []).map((h) => ({ ...h })); },
      linked: () => this.linked(),
      orgRefusal: (action) => this.orgRefusal(action, true),
      allows: (action) => this.allows(action),
      set: (seq, schedules, now) => this.setSchedules(seq, schedules, now),
    };
  }

  /**
   * Hands the machine its whole set (`set_schedules`), with the brain's clock for its check: what it holds now, or a
   * refusal of the whole set. A set that times out, or fails on the wire, closes the wire (`CLOSE.protocol`): the
   * computer may never have seen it, and an older set mustn't stay in force; the reconnect's first set decides.
   */
  async setSchedules(seq: number, schedules: Schedule[], now: number): Promise<SetAnswer> {
    const wire = this.wire;
    if (!wire || !this.live || !this.state.schedules) return { lost: true };
    const closing = (why: string): SetAnswer => {
      this.opts.log(`${this.name}: set_schedules ${why}; closing the link`);
      if (this.wire === wire) {
        wire.close(CLOSE.protocol, "set_schedules failed");
        this.detach(wire);
      }
      return { lost: true };
    };
    let r: any;
    try {
      r = await this.request("tools/call", { name: "set_schedules", arguments: { seq, schedules }, _meta: { "tenandtwo/now": now } }, wire);
    } catch (e) {
      return closing(`failed (${e instanceof Error ? e.message : e})`);
    }
    const v = r?.structuredContent;
    if (r?.isError && (v?.refused === "stale" || v?.refused === "clock") && str(v.error)) {
      return { refused: v.refused, error: v.error, ...(typeof v.minutes === "number" && Number.isFinite(v.minutes) ? { minutes: v.minutes } : {}) };
    }
    if (r?.isError || !Array.isArray(v?.held)) return closing("answered with something the app doesn't understand");
    const held = (v.held as unknown[]).filter(validHeld);
    if (this.wire === wire) {
      this.state.held = held;
      this.opts.onSaved?.(this.saved);
    }
    return { held };
  }

  onLater(l: (why: "linked" | "report") => void) { this.laterListeners.add(l); return () => { this.laterListeners.delete(l); }; }
  private emitLater(why: "linked" | "report") { for (const l of [...this.laterListeners]) l(why); }

  signalLink(): Omit<SignalLink, "deviceId" | "machine" | "prefix"> {
    const self = this;
    return {
      get tool() { return !!self.state.hasSignals; },
      get reach() { return self.state.hasSignals || self.state.reach === "off" ? self.state.reach : undefined; },
      get signals() { return (self.state.signals ?? []).map((s) => ({ ...s })); },
      get signalsRev() { return self.state.signalsRev ?? 0; },
      linked: () => this.linked(),
      ackSignal: (ack) => this.ackSignal(ack),
      answerSignal: (ans) => this.answerSignal(ans),
    };
  }

  onSignals(l: (why: "linked" | "signals") => void) { this.signalListeners.add(l); return () => { this.signalListeners.delete(l); }; }
  private emitSignals(why: "linked" | "signals") { for (const l of [...this.signalListeners]) l(why); }

  async ackSignal(ack: SignalAck): Promise<Receipt> {
    if (!this.state.hasSignals || !this.linked()) return { ok: false, error: `${spoken(this.name)} isn't connected right now.` };
    try {
      const r = await this.request("tools/call", { name: "ack_signal", arguments: ack });
      const v = r?.structuredContent;
      return validReceipt(v) ? v : { ok: false, unknown: true, error: "The connector's answer wasn't a receipt." };
    } catch (e) { return this.failed(e); }
  }

  async answerSignal(ans: SignalAnswer): Promise<Receipt> {
    if (!this.state.hasSignals || !this.linked()) return { ok: false, error: `${spoken(this.name)} isn't connected right now, so nothing was sent.` };
    try {
      const r = await this.request("tools/call", { name: "answer_signal", arguments: ans });
      const v = r?.structuredContent;
      return validReceipt(v) ? v : { ok: false, unknown: true, error: "The connector's answer wasn't a receipt." };
    } catch (e) { return this.failed(e); }
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (!this.connected(targetOf(action))) return { ok: false, error: this.orgRefusal(action) ?? `${spoken(this.name)} isn't connected right now, so nothing was sent.` };
    if (action.kind === "follow_up" && action.questionId !== undefined && !this.state.asks) {
      return { ok: false, error: "Update 10 & 2 on your computer before answering this question." };
    }
    const sent = action.kind === "start_work" && !action.title && !this.state.names ? { ...action, title: titleFrom(action.message) } : action;
    const { kind, ...args } = sent;
    // Keep MCP arguments compatible with connectors that predate this extra check. In particular
    // an explicit null means an ordinary message mustn't become an answer to a newly arrived prompt.
    const prompt = action.kind === "follow_up" ? action.replyPrompt : undefined;
    if ("replyPrompt" in args) delete args.replyPrompt;
    try {
      const ms = WRITES.has(kind) ? this.opts.writeTimeoutMs : this.opts.timeoutMs;
      const meta = { "tenandtwo/key": key, "tenandtwo/ttlMs": ms, ...(prompt !== undefined ? { "tenandtwo/replyPrompt": prompt } : {}) };
      const r = await this.request("tools/call", { name: kind, arguments: args, _meta: meta }, this.wire, ms);
      if (!validReceipt(r?.structuredContent)) return { ok: false, unknown: true, error: `${spoken(this.name)} answered with something the app doesn't understand; the outcome may be unknown.` };
      const receipt: Receipt = r.structuredContent;
      // The connector answers a start once its own view has the thread; read that view now, rather than on its notice,
      // so the new thread is listed, with its name, as Driver says it started (14 November).
      if (receipt.ok && receipt.itemId && !this.state.items.some((i) => i.id === receipt.itemId) && this.wire) await this.read(this.wire).catch(() => {});
      return receipt;
    } catch (e) { return this.failed(e); }
  }

  attachmentRefusal(target: string): string | null {
    const c = this.connectionOf(target), name = spoken(this.name);
    if (!this.linked() || !c?.connected) return `${name} isn't connected right now, so files can't be sent there.`;
    if (!this.state.attachments) return `Update 10 & 2 on ${name} to send files there.`;
    return c.attaches ? null : `${this.appOf(target)} can't take files from 10 & 2 yet.`;
  }

  /** A stretch at a time, going on from what the computer says it has: one sent before, or half sent, isn't sent again. */
  async putAttachment(target: string, id: string, bytes: Uint8Array): Promise<void> {
    const why = this.attachmentRefusal(target);
    if (why) throw new Error(why);
    const size = bytes.byteLength;
    // Every answer but the last leaves less to send; a computer that keeps losing its place is given up on.
    for (let offset = 0, turns = 2 * Math.ceil(size / ATTACHMENT_PART) + 2; offset < size; turns--) {
      if (!turns) throw new Error(`${spoken(this.name)} couldn't keep that file. Nothing was sent.`);
      const data = base64(bytes.subarray(offset, offset + ATTACHMENT_PART));
      const { have } = (await this.tool("put_attachment", { id, size, offset, data }) ?? {}) as { have?: unknown };
      if (!Number.isInteger(have) || (have as number) < 0 || (have as number) > size) throw new Error(`${spoken(this.name)} answered with something the app doesn't understand.`);
      offset = have as number;
    }
  }

  async markRead(id: string, watermark: string, key: string): Promise<Receipt | "unsupported"> {
    if (!this.connected(id)) return { ok: false, error: `${spoken(this.name)} isn't connected right now.` };
    try {
      const r = await this.request("tools/call", { name: "mark_read", arguments: { id, watermark }, _meta: { "tenandtwo/key": key } });
      const v = r?.structuredContent;
      if (v?.unsupported === true) return "unsupported";
      return validReceipt(v) ? v : { ok: false, unknown: true, error: "The connector's answer wasn't a receipt." };
    } catch (e) { return this.failed(e); }
  }

  /**
   * Answers a held command (Commands that wait; connector/src/gate.ts): lets it run, or stops it, for that hold only.
   * "unsupported": this computer's 10and2 holds no commands (no `answer_hold`).
   */
  async answerHold(id: string, questionId: string, run: boolean): Promise<Receipt | "unsupported"> {
    if (!this.state.holds) return "unsupported";
    if (!this.connected(id)) return { ok: false, error: `${spoken(this.name)} isn't connected right now, so nothing was sent.` };
    try {
      const r = await this.request("tools/call", { name: "answer_hold", arguments: { itemId: id, questionId, run } });
      const v = r?.structuredContent;
      if (v?.unsupported === true) return "unsupported";
      return validReceipt(v) ? v : { ok: false, unknown: true, error: "The connector's answer wasn't a receipt." };
    } catch (e) { return this.failed(e); }
  }

  /** Only an answer that says nothing was done is a known failure; anything else may have happened. */
  private failed(e: unknown): Receipt {
    const error = e instanceof Error ? e.message : String(e);
    return e instanceof RpcFailure && NOTHING_DONE.has(e.code) ? { ok: false, error } : { ok: false, error, unknown: true };
  }

  private async tool(name: string, args: object): Promise<unknown> {
    const r = await this.request("tools/call", { name, arguments: args });
    if (r?.isError) throw new Error(String(r?.content?.[0]?.text ?? "The connector couldn't do that."));
    return r?.structuredContent;
  }

  watch(l: (ids: string[], urgent: boolean) => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit(ids: string[], urgent = false) { for (const l of this.listeners) l(ids, urgent); }
  async close() { const wire = this.wire; if (wire) { this.detach(wire); wire.close(1001, "closing"); } this.markReady(); }
}
