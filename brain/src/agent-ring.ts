// Brain-side Ring Me Back settings and CLI signal router (docs/launch/agent-cli.md).
// Security-sensitive agent-ring settings live in a dedicated brain-validated store key (never `/api/preferences`)
// with a separate agent-ring pause so one missed agent ring never disables user-asked voice callbacks.
import type { Adapter, CliSignal, Receipt, SignalAck, SignalAnswer, SignalLink, SignalReason } from "./adapter.ts";
import { sayKey } from "./handles.ts";
import type { Store } from "./store.ts";

const SETTINGS_KEY = "agent_ring_settings";
const DAILY_COUNT_KEY = "agent_ring_daily";
const HANDLED_KEY = "cli_signals_handled";
const HANDLED_TTL_MS = 7 * 86_400_000;
const DEFAULT_DAILY_CAP = 3;
const MAX_DAILY_CAP = 20;
/**
 * `dailyCap` for no daily limit: only ever the user's own choice. A number no day can reach (`AGENT_RING_FUSE`), so an app
 * from before the choice shows "999 a day" for it, where 0 would read as none allowed.
 */
export const NO_DAILY_CAP = 999;
/** However many a day are allowed, and whatever sources they name: this many agent rings in this long, then notifications. */
export const AGENT_RING_FUSE = { rings: 3, inMs: 10 * 60_000 };

export type AgentRingSettings = {
  /** Whether local agents running `10and2 --call` may request rings (off by default). */
  cliEnabled: boolean;
  /** Whether unbound standalone scripts (`--source`) may request rings when matched by rules (off by default). */
  allowScripts: boolean;
  /**
   * Maximum agent-timed rings per UTC day (1..20), or `NO_DAILY_CAP`. Bounded further by the account's level either way.
   * With no limit, a runaway script still needs `cliEnabled`, its computer allowed, `allowScripts` for a script and a
   * matching rule; only one agent ring is out at a time and few in a row (`Engine.canAgentRing`), the first one missed or
   * declined pauses them all (`pauseAgentRing`), and none costs anything until it's answered.
   */
  dailyCap: number;
  /** Per-machine allowlist overrides (`false` blocks that machine; absent/true allows when cliEnabled is on). */
  allowedMachines: Record<string, boolean>;
  /** Epoch ms when agent ringing was paused after a missed agent ring (separate from phone's voice-callback pause). */
  pausedAt: number | null;
};

/** Join only by the authenticated device id. An offline computer can still have a last known setting.
 * Never infer a connector or permission from a thread's display name, tool list or account defaults. */
export function agentRingDevices(adapter: Pick<Adapter, "devices" | "signalLinks">) {
  const links = new Map((adapter.signalLinks?.() ?? []).map((link) => [link.deviceId, link]));
  const paired = adapter.devices?.() ?? [...links.values()].map(({ deviceId, machine }) => ({ deviceId, name: machine }));
  return paired.map(({ deviceId: id, name }) => {
    const link = links.get(id);
    return { id, name, connected: link?.linked() ?? false, ...(link?.reach ? { reach: link.reach } : {}) };
  });
}

export const DEFAULT_AGENT_RING: AgentRingSettings = {
  cliEnabled: false,
  allowScripts: false,
  dailyCap: DEFAULT_DAILY_CAP,
  allowedMachines: {},
  pausedAt: null,
};

const isDailyCap = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && (v === NO_DAILY_CAP || (v >= 1 && v <= MAX_DAILY_CAP));

export function readAgentRing(store: Pick<Store, "get">): AgentRingSettings {
  try {
    const raw = JSON.parse(store.get(SETTINGS_KEY) ?? "null");
    if (!raw || typeof raw !== "object") return { ...DEFAULT_AGENT_RING, allowedMachines: {} };
    const machines: Record<string, boolean> = {};
    if (raw.allowedMachines && typeof raw.allowedMachines === "object" && !Array.isArray(raw.allowedMachines)) {
      for (const [k, v] of Object.entries(raw.allowedMachines)) {
        if (typeof k === "string" && k.length > 0 && k.length <= 100 && typeof v === "boolean") machines[k] = v;
      }
    }
    const cap = isDailyCap(raw.dailyCap) ? raw.dailyCap : DEFAULT_DAILY_CAP;
    const pausedAt = typeof raw.pausedAt === "number" && Number.isFinite(raw.pausedAt) && raw.pausedAt > 0 ? raw.pausedAt : null;
    return {
      cliEnabled: raw.cliEnabled === true,
      allowScripts: raw.allowScripts === true,
      dailyCap: cap,
      allowedMachines: machines,
      pausedAt,
    };
  } catch {
    return { ...DEFAULT_AGENT_RING, allowedMachines: {} };
  }
}

export function validateAgentRingPatch(body: unknown): Partial<AgentRingSettings> | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "an object is required";
  const b = body as Record<string, unknown>;
  const out: Partial<AgentRingSettings> = {};
  for (const k of Object.keys(b)) {
    if (!["cliEnabled", "allowScripts", "dailyCap", "allowedMachines"].includes(k)) return `unknown field "${k}"`;
  }
  if (b.cliEnabled !== undefined) {
    if (typeof b.cliEnabled !== "boolean") return "cliEnabled must be a boolean";
    out.cliEnabled = b.cliEnabled;
  }
  if (b.allowScripts !== undefined) {
    if (typeof b.allowScripts !== "boolean") return "allowScripts must be a boolean";
    out.allowScripts = b.allowScripts;
  }
  if (b.dailyCap !== undefined) {
    if (!isDailyCap(b.dailyCap)) return `dailyCap must be an integer between 1 and ${MAX_DAILY_CAP}, or ${NO_DAILY_CAP} for no limit`;
    out.dailyCap = b.dailyCap;
  }
  if (b.allowedMachines !== undefined) {
    if (!b.allowedMachines || typeof b.allowedMachines !== "object" || Array.isArray(b.allowedMachines)) return "allowedMachines must be an object";
    const m: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(b.allowedMachines as Record<string, unknown>)) {
      if (k.length === 0 || k.length > 100 || typeof v !== "boolean") return "allowedMachines values must be booleans";
      m[k] = v;
    }
    out.allowedMachines = m;
  }
  return out;
}

export function saveAgentRing(store: Pick<Store, "get" | "set">, patch: Partial<AgentRingSettings>): AgentRingSettings {
  const cur = readAgentRing(store);
  const next: AgentRingSettings = {
    ...cur,
    ...(patch.cliEnabled !== undefined ? { cliEnabled: patch.cliEnabled } : {}),
    ...(patch.allowScripts !== undefined ? { allowScripts: patch.allowScripts } : {}),
    ...(patch.dailyCap !== undefined ? { dailyCap: patch.dailyCap } : {}),
    ...(patch.allowedMachines !== undefined ? { allowedMachines: { ...cur.allowedMachines, ...patch.allowedMachines } } : {}),
  };
  // Toggling cliEnabled off/on clears any prior agent-ring pause.
  if (patch.cliEnabled !== undefined && patch.cliEnabled !== cur.cliEnabled) next.pausedAt = null;
  store.set(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function pauseAgentRing(store: Pick<Store, "get" | "set">, now = Date.now()): AgentRingSettings {
  const cur = readAgentRing(store);
  const next: AgentRingSettings = { ...cur, pausedAt: now };
  store.set(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function resumeAgentRing(store: Pick<Store, "get" | "set">): AgentRingSettings {
  const cur = readAgentRing(store);
  const next: AgentRingSettings = { ...cur, pausedAt: null };
  store.set(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function agentRingsToday(store: Pick<Store, "get">, now = Date.now()): number {
  try {
    const raw = JSON.parse(store.get(DAILY_COUNT_KEY) ?? "null");
    return raw && raw.day === utcDay(now) && Number.isInteger(raw.count) ? raw.count : 0;
  } catch {
    return 0;
  }
}

export function recordAgentRing(store: Pick<Store, "get" | "set">, now = Date.now()): number {
  const count = agentRingsToday(store, now) + 1;
  store.set(DAILY_COUNT_KEY, JSON.stringify({ day: utcDay(now), count }));
  return count;
}

/**
 * True when `reachOut` belongs to an agent-timed or standing-rule ring whose pickup must NEVER incur a
 * Connect-while-ringing missed-call charge (`POST /api/session` rejects `staged: true` for these).
 */
export function isAgentTimedReachOut(reachOut: string | null | undefined, store?: Pick<Store, "reachOut">): boolean {
  if (!reachOut) return false;
  if (reachOut.startsWith("sig:") || reachOut.startsWith("agent:")) return true;
  if (store) {
    const r = store.reachOut(reachOut);
    if (r?.ringOrigin === "agent" || r?.ringOrigin === "rule") return true;
    if (r?.duties.some((d) => d.via === "rule" && (d.calls || d.ring))) return true;
  }
  return false;
}

export type RingEvalInput = {
  settings: AgentRingSettings;
  /** Authenticated device id (falls back to `machine` if callers pass legacy field in tests). */
  deviceId?: string;
  machine?: string;
  isScript: boolean;
  inCall: boolean;
  canPush: boolean;
  canRingPhone: boolean;
  outsideHours: boolean;
  ruleMatched: boolean;
  ringsToday: number;
};

// The same directions for every refusal, even when no pause exists. Only the phone sees which settings apply.
const CHECK_RING = "In Settings → Calls → Ring Me Back, look for “Resume agent ringing” and check your rules and limits.";
const NOT_ALLOWED_NOTE = `Didn't ring. ${CHECK_RING} Do not retry.`;

/**
 * Evaluates whether a CLI `--call` may ring, returning only the 4 coarse, privacy-safe reasons
 * (`outside_hours`, `not_allowed`, `in_call`, `no_push`). Authorization is checked FIRST — before live-call
 * presence, hold-backs, and quiet hours — so disallowed machines never probe schedule or presence boundaries
 * (docs/launch/agent-cli.md §3).
 */
export function evaluateCliRing(i: RingEvalInput): { channel: "call" | "ring" | "notification" | "kept"; rang: boolean; quiet?: boolean; downgraded?: boolean; reason?: SignalReason; note: string } {
  const id = i.deviceId ?? i.machine ?? "";
  // 1. Authorization BEFORE presence and hold-backs, with one unified note so internal stages don't leak.
  if (
    !i.settings.cliEnabled ||
    (id !== "" && i.settings.allowedMachines[id] === false) ||
    (i.isScript && !i.settings.allowScripts) ||
    i.settings.pausedAt !== null ||
    i.ringsToday >= i.settings.dailyCap ||
    !i.ruleMatched
  ) {
    return { channel: i.canPush ? "notification" : "kept", rang: false, downgraded: true, reason: "not_allowed", note: NOT_ALLOWED_NOTE };
  }
  // 2. Live call (authorized caller only).
  if (i.inCall) {
    return { channel: "call", rang: false, reason: "in_call", note: "Delivered in your live 10 & 2 call." };
  }
  // 3. Push capability (e.g. self-hosted Lattice with no push key).
  if (!i.canPush) {
    return { channel: "kept", rang: false, downgraded: true, reason: "no_push", note: "Kept for your next call (this brain has no push key)." };
  }
  if (!i.canRingPhone) {
    return { channel: "notification", rang: false, downgraded: true, reason: "not_allowed", note: NOT_ALLOWED_NOTE };
  }
  // 4. Quiet / Focus / Car / Night hold-back.
  if (i.outsideHours) {
    return { channel: "notification", rang: false, quiet: true, downgraded: true, reason: "outside_hours", note: "Didn't ring: outside ringing hours. Sent quietly; do not retry." };
  }
  return { channel: "ring", rang: true, note: "Ringing your phone (connects when you answer)." };
}

/** Only the final delivery knows whether a notification went out or the news stayed here. */
function deliveryNote(sig: CliSignal, actual: DeliveryOutcome, decision: ReturnType<typeof evaluateCliRing>, watchMatched: boolean): string {
  if (actual.rang) return "Ringing your phone (connects when you answer).";
  if (actual.channel === "call") return "Delivered in your live 10 & 2 call.";
  if (watchMatched) return "Recorded completion for your watch; 10 & 2 will ring or notify according to your watch settings.";
  const kept = "Kept for your next call.";
  if (decision.reason === "not_allowed") {
    const where = actual.channel === "kept" ? kept : "Sent as a notification.";
    const pending = sig.verb === "ask" ? " Still waiting for an answer." : "";
    return `Didn't ring. ${where}${pending} ${CHECK_RING} Do not retry.`;
  }
  if (decision.reason === "outside_hours" && actual.channel === "kept") return `Didn't ring: outside ringing hours. ${kept} Do not retry.`;
  if (decision.downgraded) return decision.note;
  if (actual.channel === "notification") return actual.quiet ? "Sent quietly as a notification." : "Sent as a notification.";
  return kept;
}

export type TrackedSignal = {
  link: SignalLink;
  deviceId: string;
  machine: string;
  signal: CliSignal;
  /** Full brain item id (bound thread id or synthetic `script:<deviceId>:<slug>` pseudo-item). */
  itemId: string;
  acked: boolean;
  answered: boolean;
};

export type DeliveryOutcome = {
  channel: "call" | "ring" | "notification" | "kept";
  rang: boolean;
  quiet: boolean;
};

type HandledRecord = { acked: boolean; closed?: boolean; at: number };

export type SignalRouterDeps = {
  store: Pick<Store, "get" | "set">;
  inCall: () => boolean;
  canPush: () => boolean;
  canRingPhone: () => boolean;
  outsideHours: () => boolean;
  hasMatchingRule?: (sig: CliSignal, fullItemId: string) => boolean;
  /** Real engine delivery hook; when omitted (minimal unit tests), defaults to honest `kept` unless `inCall`. */
  deliver?: (entry: TrackedSignal, wantRing: boolean) => Promise<DeliveryOutcome>;
  /** Called for `done` signals on a bound thread; reports whether an Option A `declaredDone` watch matched and is ready to ring. */
  onDone?: (entry: TrackedSignal, evalResult: ReturnType<typeof evaluateCliRing>) => Promise<{ matched: boolean; readyToRing: boolean } | boolean | void> | { matched: boolean; readyToRing: boolean } | boolean | void;
  onAsk?: (entry: TrackedSignal, evalResult: ReturnType<typeof evaluateCliRing>) => Promise<void> | void;
  onTell?: (entry: TrackedSignal) => Promise<void> | void;
  onCancel?: (entry: TrackedSignal, by: "answered" | "cancelled") => Promise<void> | void;
  log?: (s: string) => void;
  now?: () => number;
};

/**
 * Brain-side router for connector CLI signals: durably reconciles `signalsRev` deltas per authenticated device ID,
 * delivers through the real Engine, sends truthful `ack_signal` receipts back to the connector, maps `s-` question
 * IDs (for both bound threads and standalone scripts), and dispatches phone answers via `answer_signal`.
 */
export class SignalRouter {
  private readonly deps: SignalRouterDeps;
  private readonly tracked = new Map<string, TrackedSignal>();
  private readonly lastRevByDevice = new Map<string, number>();
  /** Computers removed from the account; a device id is never used again. */
  private readonly removed = new Set<string>();
  /** Global serialization chain across ALL devices so daily cap & durable `cli_signals_handled` store never race. */
  private syncChain: Promise<void> = Promise.resolve();

  constructor(deps: SignalRouterDeps) {
    this.deps = deps;
  }

  private fullItemId(link: SignalLink, sig: CliSignal): string {
    if (sig.threadId) return `${link.prefix}${sig.threadId}`;
    return `script:${link.deviceId}:${sig.source ?? "program"}`;
  }

  private loadHandled(now: number): Record<string, HandledRecord> {
    try {
      const raw = JSON.parse(this.deps.store.get(HANDLED_KEY) ?? "{}");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out: Record<string, HandledRecord> = {};
      for (const [k, v] of Object.entries(raw as Record<string, any>)) {
        if (v && typeof v.at === "number" && now - v.at <= HANDLED_TTL_MS) {
          out[k] = { acked: v.acked === true, ...(v.closed ? { closed: true } : {}), at: v.at };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private saveHandled(map: Record<string, HandledRecord>) {
    this.deps.store.set(HANDLED_KEY, JSON.stringify(map));
  }

  findAsk(questionId: string): TrackedSignal | undefined {
    const entry = this.tracked.get(questionId);
    if (!entry || entry.signal.verb !== "ask" || entry.answered || entry.signal.state === "answered" || entry.signal.state === "cancelled" || entry.signal.state === "expired") {
      return undefined;
    }
    return entry;
  }

  openAsks(): TrackedSignal[] {
    return [...this.tracked.values()].filter((e) => e.signal.verb === "ask" && !e.answered && (e.signal.state === "open" || e.signal.state === "handed_off"));
  }

  /** Match one question. Devices may have identical script names or local thread IDs. */
  findOpenAskForVoice(handleOrItemId: string): TrackedSignal | undefined {
    const raw = handleOrItemId.trim();
    const q = sayKey(raw);
    if (!q) return undefined;
    const matches = this.openAsks().filter(({ itemId, machine, signal }) => {
      if (itemId === raw || signal.threadId === raw) return true;
      return signal.source && (sayKey(signal.source) === q || sayKey(`${signal.source} on ${machine}`) === q);
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Globally serialized signal reconciliation across devices (prevents concurrent cap races and kv overwrite). */
  syncLink(link: SignalLink): Promise<void> {
    const next = this.syncChain.catch(() => {}).then(() => this.reconcile(link));
    this.syncChain = next;
    return next;
  }

  /** A computer was removed: what it still asks is called off, at once and again after a look under way at its signals. */
  forget(deviceId: string): Promise<void> {
    this.removed.add(deviceId);
    this.lastRevByDevice.delete(deviceId);
    const callOff = async () => {
      const its = [...this.tracked].filter(([, e]) => e.deviceId === deviceId);
      for (const [id] of its) this.tracked.delete(id);
      for (const [, e] of its) if (e.signal.verb === "ask" && !e.answered) await this.deps.onCancel?.(e, "cancelled");
    };
    const now = callOff();
    return (this.syncChain = this.syncChain.catch(() => {}).then(() => now).then(callOff));
  }

  private async reconcile(link: SignalLink): Promise<void> {
    if (!link.tool) return;
    const devId = link.deviceId;
    const now = this.deps.now?.() ?? Date.now();
    const handled = this.loadHandled(now);
    let handledDirty = false;

    const prevRev = this.lastRevByDevice.get(devId);
    const allKnown = link.signals.every((s) => this.tracked.has(s.id) && handled[`${devId}:${s.id}`]?.acked);
    if (prevRev === link.signalsRev && allKnown) return;

    const seen = new Set<string>();
    for (const sig of link.signals) {
      if (this.removed.has(devId)) break;
      seen.add(sig.id);
      const hKey = `${devId}:${sig.id}`;
      const prev = this.tracked.get(sig.id);
      const itemId = this.fullItemId(link, sig);
      const isClosed = sig.state === "answered" || sig.state === "cancelled" || sig.state === "expired";

      if (prev) {
        const wasOpen = prev.signal.state === "open" || prev.signal.state === "handed_off";
        prev.signal = sig;
        prev.link = link;
        if (wasOpen && isClosed && !prev.answered && !handled[hKey]?.closed) {
          const by = sig.state === "answered" ? "answered" : "cancelled";
          if (by === "answered") prev.answered = true;
          await this.deps.onCancel?.(prev, by);
          handled[hKey] = { acked: handled[hKey]?.acked ?? true, closed: true, at: now };
          handledDirty = true;
        }
        if (prev.acked || handled[hKey]?.acked) continue;
      }

      if (isClosed) {
        if (handled[hKey] && !handled[hKey].closed) {
          const entry: TrackedSignal = { link, deviceId: devId, machine: link.machine, signal: sig, itemId, acked: true, answered: sig.state === "answered" };
          await this.deps.onCancel?.(entry, sig.state === "answered" ? "answered" : "cancelled");
          handled[hKey] = { ...handled[hKey], closed: true, at: now };
          handledDirty = true;
        }
        continue;
      }

      const entry: TrackedSignal = prev ?? { link, deviceId: devId, machine: link.machine, signal: sig, itemId, acked: false, answered: false };
      this.tracked.set(sig.id, entry);

      // Already durably processed & acked before a restart/hibernation: restore tracking without re-delivering or double-counting.
      if (handled[hKey]?.acked) {
        entry.acked = true;
        continue;
      }

      const settings = readAgentRing(this.deps.store);
      const wantsCall = sig.wantsCall === true && sig.verb !== "tell";
      const evalResult = wantsCall
        ? evaluateCliRing({
            settings,
            deviceId: devId,
            machine: link.machine,
            isScript: !sig.threadId,
            inCall: this.deps.inCall(),
            canPush: this.deps.canPush(),
            canRingPhone: this.deps.canRingPhone(),
            outsideHours: this.deps.outsideHours(),
            ruleMatched: this.deps.hasMatchingRule?.(sig, itemId) ?? false,
            ringsToday: agentRingsToday(this.deps.store, now),
          })
        : {
            channel: this.deps.inCall() ? "call" as const : "kept" as const,
            rang: false,
            note: this.deps.inCall() ? "Delivered in your live 10 & 2 call." : "Kept for your next call.",
          };

      let watchMatched = false;
      if (sig.verb === "ask") await this.deps.onAsk?.(entry, evalResult);
      else if (sig.verb === "done") {
        const res = await this.deps.onDone?.(entry, evalResult);
        if (typeof res === "boolean") watchMatched = res;
        else if (res && typeof res === "object") watchMatched = res.matched;
      } else await this.deps.onTell?.(entry);

      // Deliver through the real engine unless an Option A `declaredDone` watch already owns this `done` delivery.
      let actual: DeliveryOutcome;
      if (watchMatched) {
        // Never claim `channel: "ring"`, `rang: true`, or promise a ring inside `syncLink` before the Ringer has
        // accepted delivery (it evaluates quiet hours, plan limits, mute, notBefore, and device reachability itself).
        const outside = this.deps.outsideHours();
        actual = this.deps.inCall()
          ? { channel: "call", rang: false, quiet: false }
          : { channel: "kept", rang: false, quiet: outside };
      } else if (this.deps.deliver) {
        actual = await this.deps.deliver(entry, evalResult.rang);
      } else {
        actual = { channel: evalResult.channel, rang: evalResult.rang, quiet: !!evalResult.quiet };
      }

      // Count against daily agent cap ONLY when a ring actually succeeded (and wasn't already handled by user's Option A watch).
      if (actual.rang && !watchMatched) recordAgentRing(this.deps.store, now);

      // Only expose `quiet` when an authorized caller was held back (`outside_hours`), never leaking quiet hours to unauthorized callers.
      const ack: SignalAck = {
        id: sig.id,
        status: sig.verb === "ask" ? "pending" : "delivered",
        channel: actual.channel,
        ...(evalResult.reason === "outside_hours" && actual.channel === "notification" ? { quiet: true } : {}),
        rang: actual.rang,
        ...(wantsCall && !actual.rang && actual.channel !== "call" ? { downgraded: true } : {}),
        ...(wantsCall && !actual.rang && evalResult.reason ? { reason: evalResult.reason } : {}),
        note: deliveryNote(sig, actual, evalResult, watchMatched),
      };
      const ackReceipt = await link.ackSignal(ack).catch((e): Receipt => {
        this.deps.log?.(`signals: ack_signal ${sig.id} failed (${e instanceof Error ? e.message : e})`);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      });
      if (ackReceipt.ok) {
        entry.acked = true;
        handled[hKey] = { acked: true, at: now };
        handledDirty = true;
      }
    }

    // Prune signals removed from this device's list: ONLY open `ask` signals leaving the snapshot are cancellations
    // (acked `tell`/`done` rows are intentionally omitted by the connector after ack and must stay kept/delivered).
    for (const [id, entry] of [...this.tracked]) {
      if (entry.deviceId === devId && !seen.has(id)) {
        const hKey = `${devId}:${id}`;
        if (entry.signal.verb === "ask" && !entry.answered && !handled[hKey]?.closed) {
          await this.deps.onCancel?.(entry, "cancelled");
          handled[hKey] = { acked: handled[hKey]?.acked ?? true, closed: true, at: now };
          handledDirty = true;
        }
        this.tracked.delete(id);
      }
    }

    if (handledDirty) this.saveHandled(handled);
    if (link.signals.every((s) => s.state !== "open" && s.state !== "handed_off" || this.tracked.get(s.id)?.acked)) {
      this.lastRevByDevice.set(devId, link.signalsRev);
    }
  }

  /** Dispatches a phone tap or spoken answer to the owning connector's `answer_signal` tool. */
  async answer(questionId: string, ans: Omit<SignalAnswer, "id" | "questionId">): Promise<Receipt> {
    const entry = this.findAsk(questionId);
    if (!entry) return { ok: false, error: "Already answered." };
    if (!entry.link.linked()) return { ok: false, error: `Not sent: ${entry.machine} is offline.` };
    const receipt = await entry.link.answerSignal({ id: entry.signal.id, questionId: entry.signal.id, ...ans });
    if (receipt.ok) {
      entry.answered = true;
      await this.deps.onCancel?.(entry, ans.by === "cancel" ? "cancelled" : "answered");
      const now = this.deps.now?.() ?? Date.now();
      const handled = this.loadHandled(now);
      handled[`${entry.deviceId}:${entry.signal.id}`] = { acked: true, closed: true, at: now };
      this.saveHandled(handled);
    }
    return receipt;
  }
}
