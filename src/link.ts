// One outbound socket to the brain, serving MCP down it (docs/launch/contracts.md §2). The brain is the client: it
// initializes, lists tools, reads `tenandtwo://work` and calls tools. The connector speaks first only to say the view
// changed, and otherwise sends nothing but a keep-alive every 30 s (and one when a notice has had nothing back), so a
// brain with nothing to do can sleep.
import { WebSocket } from "ws";
import { readReplyPrompt, type Older, type PastReply, type Receipt } from "./contract.ts";
import type { Ledger } from "./ledger.ts";
import type { Local } from "./local.ts";
import type { Attachments } from "./attachments.ts";
import { actionOf, ATTACHMENT_PART, CLOSE, reportOut, ERR, MAX_DOC_QUERY, MAX_FRAME, MAX_REQUESTS, MAX_TTL_MS, MCP_VERSION, PING, PING_MS, PONG, SILENCE_MS, SUBPROTOCOL, text, tools, TOOL_ACTIONS, VERSION, WORK_URI } from "./protocol.ts";
import { answers, linkAgent } from "./net.ts";
import { defaultPolicyPath, ORG_REFUSAL, type PolicyCeiling } from "./policy.ts";
import { redactOutbound, redactText } from "./redact.ts";
import { describe } from "./util.ts";
import { encodeRead, newest, Sent, type View } from "./view.ts";
import type { Schedules } from "./schedules.ts";
import type { Signals } from "./signals.ts";

type Options = {
  url: string;
  token: string;
  /** Managed connections serve no tools or data before the server sends its ceiling. */
  requireCeiling?: boolean;
  onCeiling?: (ceiling: PolicyCeiling) => void;
  adapter: Local;
  ledger: Ledger;
  /** Files kept here for the messages that name them. Without it, none are taken. */
  attachments?: Attachments;
  log: (s: string) => void;
  onFatal: (code: number) => void;
  /** This computer was disconnected from 10 & 2 (its credential refused, or revoked on the link), before it stops. */
  onRevoked?: () => void;
  /** What this computer holds for later (schedules.ts): `set_schedules`, and the view's `schedules`. */
  schedules?: Schedules;
  /** Connector-wide CLI signals (`signals.ts`): `ack_signal`, `answer_signal`, and the view's `signals`. */
  signals?: Signals;
  /** Told when the link comes up (initialized) and goes down, for `10and2 status`. */
  onState?: (s: { linked: boolean; error?: string }) => void;
  /** After each read, a delta too: how much 10 & 2 can see here (the whole view), for `setup` and `status`. */
  onView?: (n: { threads: number; projects: number; older?: Older; cut?: boolean }) => void;
  /** Tests can reconnect promptly without changing the production backoff. */
  retryMs?: number;
  /** Tests can override the configured fallback in milliseconds. Events still wake the link directly. */
  stateMs?: number;
  /** The shortest gap between two change notifications that aren't urgent. */
  notifyMs?: number;
  pingMs?: number;
  /**
   * How long after starting the first view waits for every work system to load. A view without T3's threads would tell
   * the brain they'd all gone, so it waits for them; past this, a work system that's still down can't hold back the rest.
   */
  loadGraceMs?: number;
};

/**
 * Whether an HTTP answer to the link's upgrade is the brain refusing this computer's credential (revoked, or unknown):
 * a 401 with the cloud's `sign_in` error, or a bare one (a brain of your own answers just the status line). A 403, or
 * a 401 with anything else in it, came from something in between (a firewall, VPN, proxy or captive portal).
 */
export function refusedByBrain(status: number, body: string): boolean {
  if (status !== 401) return false;
  if (!body.trim()) return true;
  try { return JSON.parse(body)?.code === "sign_in"; } catch { return false; }
}

/**
 * The most a thread's past replies may come to (as JSON), for every work system: the link carries a message of at most
 * 8 MB (`MAX_FRAME`), and one over it would close the link, so a long session's replies are cut well below that.
 */
export const REPLIES_BYTES = 2 << 20;
const size = (r: PastReply) => Buffer.byteLength(JSON.stringify(r));

/** The most of a prompt that's sent when a thread's replies don't all fit: what a phone shows of one. */
const PROMPT_CHARS = 20_000;
/** Masked before it's cut, from a little more than is kept: a cut could leave part of a credential no mask knows. */
const shortPrompt = (r: PastReply): PastReply => r.prompt && r.prompt.length > PROMPT_CHARS
  ? { ...r, prompt: `${redactText(r.prompt.slice(0, 2 * PROMPT_CHARS)).slice(0, PROMPT_CHARS)}…` } : r;

/**
 * Replies (newest first) within `max` bytes. When they don't all fit, long prompts are cut first: a pasted log mustn't
 * cost the replies before it, without which the brain won't read the thread out (`earlier`). Then the newest that fit,
 * older ones dropped. The newest is always given, its text and prompt cut short (marked "…") when it alone is over.
 */
export function capReplies(replies: PastReply[], max = REPLIES_BYTES): PastReply[] {
  const out: PastReply[] = [];
  let bytes = 0;
  const fit = replies.reduce((n, r) => n + size(r), 0) <= max;
  for (const r of fit ? replies : replies.map(shortPrompt)) {
    const n = size(r);
    if (bytes + n > max) { if (!out.length) out.push(clip(r, max)); break; }
    out.push(r); bytes += n;
  }
  return out;
}
function clip(r: PastReply, max: number): PastReply {
  let c = r;
  for (let n = size(c); n > max; n = size(c)) {
    const keep = (s: string | null) => s && s.length > 64 ? `${s.slice(0, Math.floor(s.length * (max / n) * 0.9))}…` : s;
    const next = { ...c, text: keep(c.text) ?? "", prompt: keep(c.prompt) };
    if (next.text === c.text && next.prompt === c.prompt) return { ...c, text: "", prompt: null };
    c = next;
  }
  return c;
}

/** The most a work view may come to as sent, with room for the message around it. */
const VIEW_BYTES = MAX_FRAME - (64 << 10);
/** A view's bytes once it's text inside a JSON message, which escapes its quotes again. */
const frameBytes = (text: string) => Buffer.byteLength(JSON.stringify(text));
const fits = (text: string) => text.length < VIEW_BYTES / 8 || frameBytes(text) <= VIEW_BYTES;

/** How long after a dial is given up it may still reach the brain: the system goes on sending what was already written. */
const LATE_MS = 300_000;
const recent = (at: number) => performance.now() - at < LATE_MS;
/** The most lost dials kept, and the most times one may answer for a 4002 in `LATE_MS`, so two copies soon come to rest. */
const LATE_MAX = 3;
const BACKOFF_MS = 1000;
/** A link up this long was accepted, even by a brain that sends no `set_schedules` to say so. */
const STEADY_MS = 60_000;

/**
 * A link that has gone without closing is noticed before `SILENCE_MS` when a notice or a ping has had not a byte back
 * and the brain answers elsewhere (docs/launch/connector.md, "A link that has gone"). Never one that may only have been
 * cut off for a while, by this: when a ping is answered, all that either side sent before it has arrived, so nothing
 * still being tried again on the link was sent before that ping. TCP doubles its wait at each try. So if the network
 * has been good since `good` after that ping, each side has tried again on it by twice `good`, and its first wait.
 */
const DOUBT_MS = 1000;
/** The network is good while each new connection is answered within `QUICK_MS`, and within `EVEN_MS` of the quickest: most lost packets cost at least TCP's shortest wait, 200 ms. */
const QUICK_MS = 2000;
const EVEN_MS = 200;
/** This many in a row at least, and on until the link is given up. */
const ANSWERS = 10;
/** TCP's first wait, and the way there and back with `UPLOAD_BYTES` still to send. */
const RETRY_MS = 5000;
/** One silence is asked about this often at most, and the brain itself once: its limit is shared with everyone's dials. */
const QUESTIONS = 45;
const BRAIN_MS = 5000;
/** The brain answered, so it's awake: this long for what it had still to say on the link. */
const GRACE_MS = 2000;
/** With more sent since the last answered ping, silence may only be the upload. */
const UPLOAD_BYTES = 32 << 10;
/** One link is given up early in this long, so nothing between here and the brain can make it go round. */
const EARLY_MS = 600_000;
/** A moment, and the time since it: with the time the computer slept, which one of the clocks leaves out. */
const mark = () => ({ ran: performance.now(), wall: Date.now() });
const since = (m: ReturnType<typeof mark>) => Math.max(performance.now() - m.ran, Date.now() - m.wall);

/** A JSON-RPC error answered to the brain. `-32602`/`-32601` mean nothing was done. */
class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
const invalid = (m: string) => new RpcError(ERR.invalidParams, m);

/** Whether this 10and2 is the one in 10 & 2 Connect, run by the Node in it (mac/), which keeps itself up to date. */
export const updatesItself = (node = process.execPath) => node.includes("/10 & 2 Connect.app/Contents/Helpers/");
/**
 * This machine's time zone as `serverInfo.timeZone`, what the brain says times in ("yesterday at 8 AM"): an IANA name
 * ("Europe/Copenhagen", "UTC"), or null when the system's isn't one (unset, "Etc/Unknown", an offset).
 */
export function ianaZone(zone: unknown): string | null {
  if (typeof zone !== "string" || !/^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/.test(zone) || zone === "Etc/Unknown") return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return null; }
}
/**
 * The zone this machine is in now. Node reads the computer's zone once and keeps it, so a connector left running while
 * its computer moves zone (travel) would say the old one; unsetting TZ, which isn't set, makes it read the zone again.
 * A TZ that is set is the user's choice, and kept. Node on Windows doesn't read it again that way, so there the zone is
 * the one the connector started in, until it next starts (at sign-in).
 */
function hostZone(): string {
  if (process.env.TZ === undefined) delete process.env.TZ;
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export class Link {
  private readonly opts: Options;
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry: NodeJS.Timeout | null = null;
  private timers: NodeJS.Timeout[] = [];
  private unwatch: (() => void) | null = null;
  /** The next redial's wait: doubles at each close, and starts over once the brain has accepted a view (or `STEADY_MS`). */
  private backoff = BACKOFF_MS;
  /** How many threads fit in one message, once a list hasn't. Kept across links, so the next one starts within it. */
  private most = Infinity;
  /** When a link was last given up before `SILENCE_MS` (`performance.now()`). */
  private early = -Infinity;
  private readonly startedAt = Date.now();
  /**
   * When each dial that was sent but never opened was given up (`performance.now()`). The brain takes the last link to
   * arrive, so each may replace a newer one of ours, once: even in the next process, which `close` leaves them to.
   */
  private late: number[] = [];
  /** When each was last taken to be what replaced the link. */
  private taken: number[] = [];
  /** The current dial was sent and hasn't opened. */
  private unanswered = false;
  /**
   * Whether a schedule may fire now (docs/launch/engine.md §5, "Stop always wins"): the link is up and initialized, a
   * frame came in the last 75 s, and the last `set_schedules` the brain sent on it was applied (`synced`, cleared the
   * moment one arrives, even one refused as busy, and reset at every close).
   */
  fireable: () => boolean = () => false;

  constructor(opts: Options) {
    this.opts = opts;
    // Anything wrong here (a full disk, a damaged file) means none were left: it never keeps the connector from starting.
    try {
      const db = opts.ledger.handle;
      db.exec("CREATE TABLE IF NOT EXISTS lost_dials (at INTEGER NOT NULL)");
      this.late = db.prepare("DELETE FROM lost_dials RETURNING at").all().map((r) => performance.now() - Math.max(0, Date.now() - Number(r.at)));
    } catch (e) { opts.log(`connector: couldn't read its lost dials (${describe(e)})`); }
  }
  /**
   * Dials once every work system has loaded (or the grace is over), so the brain's first read is answered at once
   * rather than held past its request timeout while T3 loads.
   */
  start() {
    if (this.ws || this.stopped || this.retry) return;
    // Managed builders wait for the first ceiling before contacting their hosts.
    if (this.opts.requireCeiling || this.ready()) { this.connect(); return; }
    this.retry = setTimeout(() => { this.retry = null; this.start(); }, 100);
  }
  private ready() { return this.opts.adapter.allLoaded || Date.now() - this.startedAt >= (this.opts.loadGraceMs ?? 25_000); }

  private connect() {
    // Through the company's proxy (HTTPS_PROXY), when there is one: pairing's fetch already goes through it (net.ts).
    const agent = linkAgent(this.opts.url);
    const ws = new WebSocket(this.opts.url, SUBPROTOCOL, { headers: { authorization: `Bearer ${this.opts.token}` }, maxPayload: MAX_FRAME, handshakeTimeout: 10_000, ...(agent ? { agent } : {}),
      finishRequest: (req) => { req.once("finish", () => { this.unanswered = true; }); req.end(); } });
    this.ws = ws;
    let sent = new Sent();
    let awaitingCeiling = !!this.opts.requireCeiling;
    const adapter = this.opts.adapter;
    const signalTools = () => !!this.opts.signals && adapter.reach !== "off";
    const capabilities = () => JSON.stringify([adapter.actions, adapter.holds, adapter.documentsEnabled, adapter.supportsUsage, signalTools()]);
    let initialized = false;
    let requests = 0;
    let lastFrame = Date.now();
    const openedAt = Date.now();
    /** A notification is out and the brain hasn't read since; one is enough. */
    let notified = false;
    let lastNotice = -Infinity;
    let listed = "";
    let checkQueued = false;
    let trailing: NodeJS.Timeout | undefined;
    let synced = false;
    /** Bytes sent; and when each ping still unanswered went, and the last one answered (at first, the dial), with the bytes then. */
    let out = 0, heard = { out: 0, at: mark() };
    /** The longest a ping took to be answered on this link: TCP on either side may have learnt to wait that long, and an eighth, at first. */
    let late = 0;
    const pings: (typeof heard)[] = [];
    /** What had arrived on the socket when a notice or a ping began to wait for an answer; null when none waits. */
    let doubt: { read: number } | null = null;
    let looking: NodeJS.Timeout | undefined;
    this.fireable = () => this.ws === ws && ws.readyState === WebSocket.OPEN && initialized && synced && Date.now() - lastFrame <= SILENCE_MS;

    const send = (frame: object | string) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const data = typeof frame === "string" ? frame : JSON.stringify(redactOutbound(frame));
      const bytes = Buffer.byteLength(data);
      // One answer too big to send fails alone. The work view is cut to fit as it is read, below.
      if (bytes > MAX_FRAME && typeof frame === "object" && "result" in frame && "id" in frame) {
        this.opts.log(`connector: an answer of ${(bytes / 1048576).toFixed(1)} MB is over the 8 MB a message may be; not sent`);
        send({ jsonrpc: "2.0", id: frame.id, error: { code: ERR.internal, message: "That answer is too big to send." } });
        return;
      }
      if (bytes > MAX_FRAME) {
        // Bytes are at least the brain's characters, so this refuses before the brain would. It retries with backoff,
        // as the view may shrink; the log and `10and2 status` say what to do meanwhile.
        const why = `this machine's view is ${(bytes / 1048576).toFixed(1)} MB, over the 8 MB a message may be: list fewer folders in "projects" (${defaultPolicyPath()})`;
        this.opts.log(`connector: ${why}`);
        this.opts.onState?.({ linked: false, error: why });
        this.opts.signals?.setLinkState(false, false);
        ws.close(1009, "view too large");
        return;
      }
      if (ws.bufferedAmount > MAX_FRAME) { ws.close(1009, "the brain isn't reading"); return; }
      ws.send(data);
      out += bytes;
      if (data === PING) pings.push({ out, at: mark() });
    };
    // Bytes, not only whole messages: one big message on a slow network is minutes of life. Where the socket doesn't say, whole messages.
    const arrived = () => (ws as unknown as { _socket?: { bytesRead?: number } })._socket?.bytesRead ?? 0;
    /** A notice or a ping was sent: looks into it if nothing comes back. */
    const expect = async (pinged: boolean) => {
      if (doubt || out - heard.out > UPLOAD_BYTES || performance.now() - this.early < EARLY_MS) return;
      const d = doubt = { read: arrived() };
      const silent = () => {
        if (doubt === d && arrived() !== d.read) doubt = null; // A later ping may ask again.
        return doubt === d && this.ws === ws && ws.readyState === WebSocket.OPEN;
      };
      const wait = (ms: number) => new Promise<void>((r) => { looking = setTimeout(r, ms); });
      await wait(DOUBT_MS);
      if (!silent()) return;
      // The brain answers a notice once it's awake; a ping needs nothing of it.
      if (!pinged) send(PING);
      let row = 0, good = 0, quickest = Infinity, gap = 500;
      for (let asked = 1; ; asked++) {
        const step = mark();
        const took = await answers(this.opts.url, "/health", null, QUICK_MS);
        // Out of questions, `doubt` stays: this silence is left to `SILENCE_MS`.
        if (!silent() || asked === QUESTIONS) return;
        gap = took === null ? Math.min(gap * 2, 8000) : 500;
        if (took === null || took > quickest + EVEN_MS) row = 0;
        else {
          if (took < quickest - EVEN_MS) row = 0;
          if (!row++) good = since(heard.at);
          quickest = Math.min(quickest, took);
        }
        const left = 2 * good + RETRY_MS + 1.25 * late - since(heard.at);
        if (row >= ANSWERS && left <= GRACE_MS) break;
        const pause = row >= ANSWERS ? Math.min(left - GRACE_MS, 2000) : gap;
        await wait(pause);
        if (!silent()) return;
        // The computer slept, or was too busy to look: the network may have been away meanwhile.
        if (since(step) > pause + QUICK_MS + 1000) row = 0;
      }
      const last = mark();
      if (await answers(this.opts.url, "/connector/me", this.opts.token, BRAIN_MS) === null) return;
      await wait(Math.max(GRACE_MS, 2 * good + RETRY_MS + 1.25 * late - since(heard.at)));
      // After a stall here, whatever has arrived is read first.
      setImmediate(() => {
        if (!silent() || out - heard.out > UPLOAD_BYTES || since(last) > BRAIN_MS + GRACE_MS + 1000) return;
        this.early = performance.now();
        this.opts.log(`connector: nothing back on the link for ${Math.round(since(heard.at) / 1000)} s, though 10 & 2 answers a new connection; reconnecting`);
        ws.terminate();
      });
    };
    const ready = () => this.ready();
    const stateMs = this.opts.stateMs ?? this.opts.adapter.pollMs;
    let wake: NodeJS.Timeout | undefined;
    // Keep the periodic fallback independent of events. One earlier check suffices for the
    // nearest deadline, and the next snapshot replaces it if a snooze was moved or cancelled.
    const wakeBy = (at: number) => {
      if (this.ws !== ws) return;
      if (wake) clearTimeout(wake);
      const delay = at - Date.now();
      wake = delay < stateMs ? setTimeout(() => check(), Math.max(0, delay)) : undefined;
    };
    const view = async (): Promise<View> => {
      try {
        const started = Date.now();
        const local = await this.opts.adapter.view(this.most);
        const schedules = this.opts.schedules?.view();
        const sigs = this.opts.signals;
        const signals = sigs?.list();
        // Recheck a deadline crossed during this read, but never spin on an already stale row.
        let next = local.nextSnooze > started ? local.nextSnooze : Infinity;
        for (const s of signals ?? []) {
          if (s.state !== "open" && s.state !== "handed_off") continue;
          const at = Date.parse(s.expiresAt);
          if (at > started && at < next) next = at;
        }
        wakeBy(next);
        // Off is explicit even without signal tools. A missing or failed socket mustn't look like calls are on.
        const reach = adapter.reach === "off" || sigs?.listening ? adapter.reach : undefined;
        return { ...local, reach, ...(schedules ? { schedules } : {}), ...(sigs ? { signals, signalsRev: sigs.signalsRev } : {}) };
      } catch (e) {
        wakeBy(Date.now() + 5000); // Keep the short retry after a failed check or read.
        throw e;
      }
    };
    // A slow adapter can outlive a second request. Commit snapshots in request order, without
    // serializing pings or tool calls. An error in one read mustn't prevent the next.
    let views = Promise.resolve();
    const inOrder = <T>(fn: () => Promise<T>): Promise<T> => {
      const result = views.then(fn);
      views = result.then(() => {}, () => {});
      return result;
    };
    // Hand Sent only the ids known when the snapshot starts. A reply announced while list() is
    // pending must survive for the next delta, even when it didn't change any listed field.
    const pending = new Set<string>();
    const snapshot = () => {
      if (pending.size) { sent.touch([...pending]); pending.clear(); }
      return view();
    };
    const remaining = () => (this.opts.notifyMs ?? 1000) - (performance.now() - lastNotice);
    const later = () => {
      trailing ??= setTimeout(() => { trailing = undefined; check(); }, Math.max(0, remaining()));
    };
    /** One queued check suffices for a burst. Questions and signals can bypass the usual interval. */
    const check = (immediate = true) => {
      if (checkQueued || !initialized || awaitingCeiling || this.ws !== ws || !ready()) return;
      if (!immediate && remaining() > 0) { later(); return; }
      checkQueued = true;
      void inOrder(async () => {
        checkQueued = false;
        if (this.ws !== ws) return;
        const now = capabilities();
        if (now !== listed) { listed = now; send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }); }
        if (notified) return;
        const { any, urgent } = sent.changed(await snapshot());
        if (!any || this.ws !== ws) return;
        if (!urgent && remaining() > 0) { later(); return; }
        notified = true; lastNotice = performance.now();
        send({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: WORK_URI } });
        void expect(false);
      }).catch((e) => this.opts.log(`connector: reading this machine failed (${describe(e)})`));
    };

    const handle = async (m: any): Promise<unknown> => {
      const p = m.params ?? {};
      if (m.method === "ping") return {};
      if (m.method === "initialize") {
        initialized = true;
        const brainSignals = p?.capabilities?.experimental?.["tenandtwo/signals"] === true;
        this.opts.signals?.setLinkState(true, brainSignals);
        this.opts.onState?.({ linked: true });
        listed = capabilities();
        const unwatch = this.opts.adapter.watch((ids, urgent) => {
          for (const id of ids) pending.add(id);
          check(urgent || !ids.length);
        }, () => check()); // A first load may already be in this read. Only real updates need a forced resend.
        const unheld = this.opts.schedules?.watch(() => void check());
        const unsig = this.opts.signals?.watch(() => void check());
        this.unwatch = () => { unwatch(); unheld?.(); unsig?.(); if (trailing) clearTimeout(trailing); if (wake) clearTimeout(wake); };
        this.timers.push(setInterval(() => void check(), stateMs));
        const timeZone = ianaZone(hostZone());
        return { protocolVersion: MCP_VERSION, capabilities: { tools: { listChanged: true }, resources: { subscribe: true }, ...(this.opts.signals ? { experimental: { "tenandtwo/signals": true } } : {}) }, serverInfo: { name: "10and2", version: VERSION, ...(timeZone ? { timeZone } : {}), ...(updatesItself() ? { updatesItself: true } : {}) } };
      }
      if (awaitingCeiling) throw invalid("Waiting for your organization’s policy.");
      if (!initialized) throw new RpcError(ERR.invalidRequest, "The session isn't initialized.");
      switch (m.method) {
        case "tools/list": listed = capabilities(); return { tools: tools(adapter.actions, !!this.opts.schedules, adapter.holds, adapter.documentsEnabled, signalTools(), adapter.supportsUsage, !!this.opts.attachments) };
        case "resources/list": return { resources: [{ uri: WORK_URI, name: "work", mimeType: "application/json", description: "This machine's threads, places and work-system health." }] };
        case "resources/subscribe": case "resources/unsubscribe":
          if (p.uri !== WORK_URI) throw invalid("There's no such resource.");
          return {};
        case "resources/read": {
          const uri = typeof p.uri === "string" ? new URL(p.uri) : null;
          if (!uri || `${uri.protocol}//${uri.host}` !== WORK_URI) throw invalid("There's no such resource.");
          return inOrder(async () => {
            // Until every work system has loaded (or the grace is over), a view would say their threads had gone.
            while (!ready() && this.ws === ws) await new Promise((r) => setTimeout(r, 100));
            if (this.ws !== ws) throw new Error("The link closed before the read.");
            if (trailing) { clearTimeout(trailing); trailing = undefined; }
            // This request answers the notice. If the snapshot fails, the next check must
            // be able to announce it again. Sent keeps the touches until a successful read.
            notified = false;
            let current: Sent, now: View;
            do { current = sent; now = await snapshot(); } while (current !== sent);
            const first = sent.rev === null;
            if (this.ws !== ws) throw new Error("The link closed during the read.");
            let read = sent.read(now, uri.searchParams.get("since"));
            let text = encodeRead(read);
            // Too big for one message: the whole view when a delta says more than it, then fewer threads, never no link.
            if (!fits(text) && !read.full) { sent = new Sent(); read = sent.read(now, null); text = encodeRead(read); }
            while (!fits(text) && now.items.length) {
              this.most = Math.floor(now.items.length * Math.min(0.9, VIEW_BYTES / frameBytes(text)));
              const { items, left } = newest({ items: now.items, left: now.older?.left ?? 0 }, this.most);
              now = { ...now, items, older: { days: now.older?.days ?? null, left } };
              sent = new Sent(); read = sent.read(now, null); text = encodeRead(read);
              this.opts.log(`connector: this computer's list is too big for one message; sending the ${items.length} threads that are open or most recent`);
            }
            this.opts.onView?.({ threads: now.items.length, projects: now.places.length, older: now.older, cut: this.most < Infinity });
            if (first) this.opts.log(`connector: linked; first view ${read.items.length} items, ${read.places.length} places, ${Math.round(Buffer.byteLength(text) / 1024)} KB`);
            return { contents: [{ uri: WORK_URI, mimeType: "application/json", text }] };
          });
        }
        case "tools/call": return p?.name === "set_schedules" && this.opts.schedules ? setSchedules(p) : this.call(p);
        default: throw new RpcError(ERR.noMethod, `${m.method} isn't supported.`);
      }
    };

    /**
     * The brain's full set for this computer, applied before anything else can run (no await), so sets apply in the order
     * they arrive. Applied: this link may fire again. Refused (stale, the clock): nothing on it fires until the next.
     */
    const setSchedules = (p: any) => {
      const args = p.arguments ?? {};
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((k) => k !== "seq" && k !== "schedules")) throw invalid("A set takes seq and schedules.");
      let answer;
      try { answer = this.opts.schedules!.set(args.seq, args.schedules, p._meta?.["tenandtwo/now"]); }
      catch (e) { throw invalid(describe(e)); }
      if ("refused" in answer) return { content: [{ type: "text", text: answer.error }], structuredContent: answer, isError: true };
      synced = true;
      this.backoff = BACKOFF_MS; // The brain sends a set only once it has accepted this link's view.
      this.opts.schedules!.poke();
      return { content: [{ type: "text", text: `Holding ${answer.held.filter((h) => h.state === "waiting").length}.` }], structuredContent: answer, isError: false };
    };

    ws.on("open", () => {
      this.unanswered = false;
      // Not time since opening, measured at the close: a socket can spend 30 s closing.
      this.timers.push(setTimeout(() => { if (ws.readyState === WebSocket.OPEN) this.backoff = BACKOFF_MS; }, STEADY_MS));
      this.timers.push(setInterval(() => {
        if (Date.now() - lastFrame > SILENCE_MS || (!initialized && Date.now() - openedAt >= 10_000)) ws.terminate();
        else { send(PING); void expect(true); }
      }, this.opts.pingMs ?? PING_MS));
    });
    ws.on("message", (data, binary) => {
      lastFrame = Date.now();
      if (doubt) { doubt = null; clearTimeout(looking); }
      const raw = String(data);
      if (raw === PONG) { heard = pings.shift() ?? heard; late = Math.max(late, since(heard.at)); return; }
      let m: any;
      try { if (binary) throw new Error("binary frame"); m = JSON.parse(raw); } catch { ws.close(1002, "invalid frame"); return; }
      if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
        // The connector sends no requests, so the brain never owes it a response.
        ws.close(1002, "JSON-RPC request required"); return;
      }
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (m.id === undefined && m.method === "driver/policyCeiling") {
        try {
          const ceiling = m.params?.policyCeiling;
          if (!ceiling) throw new Error("Missing organization policy.");
          adapter.setCeiling(ceiling);
          this.opts.onCeiling?.(ceiling);
          this.opts.signals?.policyChanged(adapter);
          this.opts.schedules?.policyChanged();
          awaitingCeiling = false;
        } catch (e) {
          this.opts.log(`connector: cannot apply organization policy (${describe(e)})`);
          ws.close(CLOSE.protocol, "invalid organization policy");
          return;
        }
        // Force a full view, including removal of cached signals and icons. A
        // change in authority must not wait on a pending notice or the timer.
        sent = new Sent();
        listed = capabilities();
        if (initialized) {
          send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          send({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: WORK_URI } });
        }
        return;
      }
      // Before anything else, a busy answer included: a set this link may never apply can't leave an older one in force.
      if (m.method === "tools/call" && m.params?.name === "set_schedules") synced = false;
      if (m.id === undefined) return; // notifications/initialized, notifications/cancelled: nothing to do
      if (requests >= MAX_REQUESTS) { send({ jsonrpc: "2.0", id: m.id, error: { code: ERR.busy, message: "Too many requests are waiting on this machine." } }); return; }
      requests++;
      const revision = adapter.policyRevision;
      const reading = m.method === "tools/call" && ["read_report", "past_replies", "first_ask", "read_document", "find_documents", "read_usage"].includes(m.params?.name);
      void handle(m).then((result) => {
        if (reading && revision !== adapter.policyRevision) send({ jsonrpc: "2.0", id: m.id, error: { code: ERR.invalidParams, message: ORG_REFUSAL } });
        else send({ jsonrpc: "2.0", id: m.id, result });
      }, (e) => send({ jsonrpc: "2.0", id: m.id, error: {
        code: e instanceof RpcError ? e.code : ERR.internal,
        message: describe(e),
      } })).finally(() => requests--);
    });
    let failure: string | undefined;
    ws.on("unexpected-response", (_req, res) => {
      // Read what answered first (a little of it): only the brain's own refusal stops this computer for good.
      const status = res.statusCode ?? 0;
      this.unanswered = false;
      let body = "";
      let decided = false;
      const decide = () => {
        if (decided) return;
        decided = true;
        clearTimeout(timer);
        if (refusedByBrain(status, body)) { this.opts.log("connector: the brain refused this machine's credential (revoked?); stopping"); this.opts.onRevoked?.(); this.fatal(); }
        else if (status === 426) { this.opts.log(`connector: the brain doesn't speak ${SUBPROTOCOL}; update the connector`); this.fatal(); }
        else if (status === 401 || status === 403) {
          // A firewall, VPN, company proxy or captive portal answers like this too: never taken as a revocation.
          failure = `HTTP ${status} from something between this computer and 10 & 2 (a firewall, VPN or proxy?); trying again`;
          this.opts.log(`connector: ${failure}`);
        }
        else failure = `HTTP ${status} on connecting; trying again`;
        ws.terminate();
      };
      const timer = setTimeout(decide, 2000);
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { if (body.length < 4096) body += chunk; });
      res.once("end", decide);
      res.once("error", decide);
      res.once("close", decide);
    });
    // What answered the upgrade says more than the error its closing then gives.
    ws.on("error", (e) => { failure ??= describe(e); this.opts.log(`connector: link failed (${describe(e)})`); });
    ws.on("close", (code, reason) => {
      clearTimeout(looking);
      if (this.ws !== ws) return;
      if (initialized) this.opts.log(`connector: link closed (${code}${reason.length ? ` ${reason}` : ""})`);
      this.opts.onState?.({ linked: false, error: failure ?? (code === CLOSE.protocol ? "the brain closed the link (protocol)" : undefined) });
      this.opts.signals?.setLinkState(false, false);
      this.ws = null;
      this.clear();
      if (this.stopped) return;
      this.countLost();
      if (code === CLOSE.replaced && this.maybeOurs()) this.opts.log("connector: a newer link took over, maybe this connector's own earlier try arriving late; reconnecting");
      else if (code === CLOSE.revoked || code === CLOSE.replaced) {
        this.opts.log(code === CLOSE.revoked ? "connector: this machine was revoked; stopping" : "connector: another copy of this connector took over; stopping");
        if (code === CLOSE.revoked) this.opts.onRevoked?.();
        this.fatal(); return;
      }
      const delay = this.opts.retryMs ?? Math.round(this.backoff * (0.75 + Math.random() * 0.5));
      this.backoff = Math.min(this.backoff * 2, 60_000);
      this.retry = setTimeout(() => { this.retry = null; this.connect(); }, delay);
    });
  }

  /** One `tools/call`. Reading tools answer with the work system's data; acting tools with a receipt. */
  private async call(p: any): Promise<unknown> {
    const a = this.opts.adapter;
    const args = p.arguments ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid("Arguments must be an object.");
    const result = (structuredContent: object, words: string, isError = false) => ({ content: [{ type: "text", text: words }], structuredContent, isError });
    const keyOf = () => { const key = p._meta?.["tenandtwo/key"]; if (!text(key)) throw invalid("An operation key is required."); return key; };
    switch (p.name) {
      case "read_report": {
        if (!text(args.id)) throw invalid("A thread is required.");
        if (p._meta?.["tenandtwo/checkReply"] === true) {
          return { content: [], structuredContent: { setup: await a.checkReply(args.id) } };
        }
        const raw = await a.report(args.id);
        const declared = this.opts.signals?.declaredFor(args.id);
        const report = reportOut(declared ? { ...raw, declared } : raw);
        return result(report, report.text);
      }
      case "past_replies": {
        if (!text(args.id)) throw invalid("A thread is required.");
        const all = await a.replies(args.id);
        const replies = capReplies(all);
        if (replies.length < all.length || replies[0] !== all[0]) this.opts.log(`connector: thread ${args.id} has ${all.length} replies; giving the newest ${replies.length} (${REPLIES_BYTES >> 20} MB)`);
        return result({ replies }, "");
      }
      case "first_ask": {
        if (!text(args.id)) throw invalid("A thread is required.");
        return result({ first: await a.firstAsk(args.id) }, "");
      }
      case "read_document": {
        if (a.orgDocumentsOff) throw invalid(ORG_REFUSAL);
        if (!a.documentsEnabled) throw new RpcError(ERR.noMethod, "There's no such tool.");
        if (!text(args.id) || !text(args.docId)) throw invalid("A thread and a document id are required.");
        const doc = await a.readDocument(args.id, args.docId);
        return result(doc, doc.text);
      }
      case "find_documents": {
        if (a.orgDocumentsOff) throw invalid(ORG_REFUSAL);
        if (!a.documentsEnabled) throw new RpcError(ERR.noMethod, "There's no such tool.");
        if (!text(args.id) || !text(args.query) || args.query.length > MAX_DOC_QUERY) throw invalid("A thread and a document's name are required.");
        return result({ docs: await a.findDocuments(args.id, args.query) }, "");
      }
      case "read_usage": {
        if (!a.supportsUsage) throw new RpcError(ERR.noMethod, "There's no such tool.");
        const allowedKeys = new Set(["kind", "sinceDay", "untilDay", "timeZone", "refresh"]);
        if (Object.keys(args).some((k) => !allowedKeys.has(k))) throw invalid("Unknown read_usage fields aren't supported.");
        if (args.kind !== "tokens" && args.kind !== "limits" && args.kind !== "all") throw invalid("kind must be tokens, limits, or all.");
        if (args.sinceDay !== undefined && (!text(args.sinceDay) || !/^\d{4}-\d{2}-\d{2}$/.test(args.sinceDay))) throw invalid("sinceDay must be YYYY-MM-DD.");
        if (args.untilDay !== undefined && (!text(args.untilDay) || !/^\d{4}-\d{2}-\d{2}$/.test(args.untilDay))) throw invalid("untilDay must be YYYY-MM-DD.");
        if (args.timeZone !== undefined && (!text(args.timeZone) || args.timeZone.length > 100)) throw invalid("timeZone must be a valid zone name.");
        if (args.refresh !== undefined && typeof args.refresh !== "boolean") throw invalid("refresh must be a boolean.");
        const snapshots = (await a.readUsage({
          kind: args.kind,
          ...(args.sinceDay !== undefined ? { sinceDay: args.sinceDay } : {}),
          ...(args.untilDay !== undefined ? { untilDay: args.untilDay } : {}),
          ...(args.timeZone !== undefined ? { timeZone: args.timeZone } : {}),
          ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
        })) ?? [];
        return result({ snapshots }, "");
      }
      case "mark_read": {
        if (!text(args.id) || !text(args.watermark) || !Number.isFinite(Date.parse(args.watermark))) throw invalid("A thread and a read watermark are required.");
        const r = await a.markRead(args.id, args.watermark, keyOf());
        return r === "unsupported" ? result({ unsupported: true }, "Unsupported here.") : result(r, r.ok ? "Done." : r.error, !r.ok);
      }
      case "put_attachment": {
        if (!this.opts.attachments) throw new RpcError(ERR.noMethod, "There's no such tool.");
        if (!a.actions.includes("follow_up") && !a.actions.includes("start_work")) throw invalid("10 & 2 isn't allowed to send messages on this machine.");
        if (Object.keys(args).some((k) => !["id", "size", "offset", "data"].includes(k)) || !Number.isInteger(args.offset) || args.offset < 0 || typeof args.data !== "string"
          || args.data.length > 4 * Math.ceil(ATTACHMENT_PART / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(args.data)) throw invalid("A file's id, size, offset and data are required.");
        try { return result({ have: this.opts.attachments!.put(args.id, args.size, args.offset, Buffer.from(args.data, "base64")) }, ""); }
        catch (e) { throw invalid(describe(e)); }
      }
      // Commands that wait: the release path, for one hold only (gate.ts). Never through the Ledger: it sends nothing to
      // the thread, and a hold lives only as long as its hook's connection.
      case "answer_hold": {
        if (!text(args.itemId) || !text(args.questionId) || args.questionId.length > 200 || typeof args.run !== "boolean" || Object.keys(args).some((k) => !["itemId", "questionId", "run"].includes(k))) throw invalid("A thread, its held command's questionId and run are required.");
        const r = await a.answerHold(args.itemId, args.questionId, args.run);
        return r === "unsupported" ? result({ unsupported: true }, "Nothing is held there.", true) : result(r, r.ok ? "Done." : r.error, !r.ok);
      }
      case "ack_signal": {
        if (!this.opts.signals) throw new RpcError(ERR.noMethod, "There's no such tool.");
        if (!text(args.id) || !["delivered", "pending", "cancelled"].includes(args.status) || !["call", "ring", "notification", "kept"].includes(args.channel) || typeof args.rang !== "boolean") {
          throw invalid("ack_signal requires id, status, channel and rang.");
        }
        const r = this.opts.signals.ackSignal({
          id: args.id, status: args.status, channel: args.channel, rang: args.rang,
          ...(typeof args.quiet === "boolean" ? { quiet: args.quiet } : {}),
          ...(typeof args.downgraded === "boolean" ? { downgraded: args.downgraded } : {}),
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          ...(typeof args.note === "string" ? { note: args.note } : {}),
        });
        return result(r, r.ok ? "Done." : r.error, !r.ok);
      }
      case "answer_signal": {
        if (!this.opts.signals) throw new RpcError(ERR.noMethod, "There's no such tool.");
        if (!text(args.id) || !text(args.questionId) || typeof args.answer !== "string" || !["tap", "reply", "voice", "cancel"].includes(args.by)) {
          throw invalid("answer_signal requires id, questionId, answer and by.");
        }
        if (args.choiceIndex !== undefined && (typeof args.choiceIndex !== "number" || !Number.isInteger(args.choiceIndex) || args.choiceIndex < 0)) {
          throw invalid("choiceIndex must be a non-negative integer.");
        }
        const r = await this.opts.signals.answerSignal({
          id: args.id, questionId: args.questionId, answer: args.answer,
          ...(typeof args.choiceIndex === "number" ? { choiceIndex: args.choiceIndex } : {}),
          by: args.by,
        });
        return result(r, r.ok ? "Done." : r.error, !r.ok);
      }
    }
    if (!TOOL_ACTIONS.includes(p.name)) throw new RpcError(ERR.noMethod, "There's no such tool.");
    let action;
    try { action = actionOf({ ...args, kind: p.name }); } catch (e) { throw invalid(describe(e)); }
    const prompt = p._meta?.["tenandtwo/replyPrompt"];
    if (prompt !== undefined) {
      const replyPrompt = readReplyPrompt(prompt);
      if (action.kind !== "follow_up" || replyPrompt === undefined ||
        (replyPrompt?.kind === "input" ? replyPrompt.id || undefined : undefined) !== action.questionId) {
        throw invalid("The reply doesn't match its question.");
      }
      action.replyPrompt = replyPrompt;
    }
    const org = a.orgRefusal(action);
    if (org) throw invalid(org);
    if (!a.actions.includes(p.name)) throw invalid(`10 & 2 isn't allowed to ${String(p.name).replaceAll("_", " ")} on this machine.`);
    if ("kind" in args) throw invalid("Unknown action fields aren't supported.");
    const key = keyOf();
    const ttl = p._meta?.["tenandtwo/ttlMs"];
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) throw invalid("A time to live is required.");
    const deadline = Date.now() + Math.min(ttl, MAX_TTL_MS);
    const receipt: Receipt = await this.opts.ledger.execute(action, key, {
      retrySafe: a.retrySafe(action),
      // Asked last thing before dispatch; a refusal here isn't kept, so the next yes can still send it.
      // Its files too: with the coding app before anything is recorded, so one that can't be handed over sent nothing.
      refuse: async () => {
        const gone = "attachments" in action && action.attachments ? this.opts.attachments?.missing(action.attachments) : undefined;
        const why = gone ? `This computer no longer has “${gone.name}”. Nothing was sent. Send it again.` : await a.refusal(action, deadline) ?? await a.prepare(action, key)
          // Handing them over takes time too: never sent once the brain may have stopped waiting for it.
          ?? ("attachments" in action && action.attachments ? await a.refusal(action, deadline) : null);
        return why ? { ok: false, error: why } : null;
      },
      execute: () => a.dispatch(action, key),
      leftOut: () => a.sendLeftOut(action, key),
    });
    return result(receipt, receipt.ok ? "Done." : receipt.error, !receipt.ok);
  }

  private countLost() {
    if (this.unanswered) this.late.push(performance.now());
    this.unanswered = false;
    this.late = this.late.filter(recent).slice(-LATE_MAX);
  }
  /** Whether a lost dial of ours may be what replaced the link. Each answers for one: with none left, it was another copy. */
  private maybeOurs() {
    this.taken = this.taken.filter(recent);
    if (this.taken.length >= LATE_MAX || this.late.shift() === undefined) return false;
    this.taken.push(performance.now());
    return true;
  }
  private leaveLost() {
    this.countLost();
    try {
      const left = this.opts.ledger.handle.prepare("INSERT INTO lost_dials (at) VALUES (?)");
      for (const at of this.late) left.run(Math.round(Date.now() - (performance.now() - at)));
    } catch (e) { this.opts.log(`connector: couldn't keep its lost dials (${describe(e)})`); }
  }
  private clear() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.unwatch?.(); this.unwatch = null;
  }
  private fatal() { if (this.stopped) return; this.close(); this.opts.onFatal(78); }
  close() {
    if (!this.stopped) this.leaveLost();
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.clear();
    this.opts.signals?.setLinkState(false, false);
    this.ws?.close();
    this.ws = null;
  }
}
