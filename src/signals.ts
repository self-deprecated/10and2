// Connector-wide agent CLI signals (`10and2 ask|tell|done|wait|cancel|mcp`, docs/launch/agent-cli.md):
// SQLite-backed durable outbox, local IPC socket (`cli.sock` / Windows `cli.pipe`), typed pre-persistence redaction,
// strict session/owner binding (no CWD guessing), and a thin stdio MCP shim over the same socket.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { CliSignal, DeclaredHint, Receipt, SignalAck, SignalAnswer } from "./contract.ts";
import { cliSocket, databasePath, stateDirectory } from "./paths.ts";
import type { Local } from "./local.ts";
import { ORG_REFUSAL, type ReachAccess } from "./policy.ts";
import { hasHardSecret, redactText } from "./redact.ts";
import { describe, proof, proves, randomHex } from "./util.ts";

export const SIGNAL_HEADLINE_MAX = 120;
export const SIGNAL_QUESTION_MAX = 240;
export const SIGNAL_CHOICE_MAX = 40;
export const SIGNAL_CHOICES_MAX = 3;
export const SIGNAL_DETAIL_MAX = 1000;
export const SIGNAL_TTL_MS = 24 * 3600_000;
export const SIGNAL_MAX_WAIT_MS = (21_600 - 60) * 1000; // 5h 59m, matching GATE_MS
export const SIGNAL_DEFAULT_STEERABLE_WAIT_MS = 90_000;
export const SIGNAL_DEFAULT_SCRIPT_WAIT_MS = 5 * 60_000;
export const SIGNAL_ACK_TIMEOUT_MS = 15_000;
export const SIGNAL_BURST_WINDOW_MS = 5 * 60_000;
export const SIGNAL_BURST_MAX = 5;

const SOURCE_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REACH_ORDER: Record<ReachAccess, number> = { off: 0, notify: 1, ask: 2, call: 3 };

/** Parse a short duration like `90s`, `5m`, `2h` into milliseconds, or null when invalid. */
export function parseDurationMs(raw: string): number | null {
  const m = /^(\d+)(s|m|h)$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2]!.toLowerCase();
  const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : 3600_000;
  return n * mult;
}

/**
 * Parses CLI argv for `ask`, `tell`, `done`, `wait`, `cancel` supporting both `--flag=value` and `--flag value`,
 * boolean switches, and repeatable `--choice`.
 */
export function parseSignalArgs(argv: string[]): { positionals: string[]; flags: Map<string, string[]>; error?: string } {
  const BOOL_FLAGS = new Set(["call", "require-call", "confirm", "async", "json", "stdin", "help"]);
  const VALUE_FLAGS = new Set(["choice", "wait", "timeout", "key", "token", "source", "yours", "held", "read", "detail"]);
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const add = (k: string, v: string) => {
    const arr = flags.get(k) ?? [];
    arr.push(v);
    flags.set(k, arr);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { add("help", "true"); continue; }
    if (!a.startsWith("--")) { positionals.push(a); continue; }
    const eq = a.indexOf("=");
    const key = (eq >= 0 ? a.slice(2, eq) : a.slice(2));
    if (key === "thread") return { positionals, flags, error: "--thread is not supported; thread identity is bound automatically by your session." };
    if (BOOL_FLAGS.has(key)) {
      if (eq >= 0) {
        const val = a.slice(eq + 1);
        if (val !== "true" && val !== "false") return { positionals, flags, error: `--${key} takes no value.` };
        if (val === "true") add(key, "true");
      } else add(key, "true");
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (val === undefined) return { positionals, flags, error: `--${key} requires a value.` };
      add(key, val);
      continue;
    }
    return { positionals, flags, error: `Unknown flag --${key}.` };
  }
  return { positionals, flags };
}

export type SubmitRequest = {
  op: "submit";
  verb: "ask" | "tell" | "done";
  text: string;
  choices?: string[];
  confirm?: boolean;
  yours?: string;
  held?: string;
  readPath?: string;
  detail?: string;
  wantsCall?: boolean;
  requireCall?: boolean;
  key?: string;
  source?: string;
  async?: boolean;
  waitMs?: number;
  envThread?: string;
  envSecret?: string;
  t3ThreadId?: string;
  callerPid?: number;
};

export type WaitRequest = { op: "wait"; id: string; ownerToken?: string; envThread?: string; envSecret?: string; t3ThreadId?: string; source?: string; timeoutMs?: number };
export type CancelRequest = { op: "cancel"; id: string; ownerToken?: string; envThread?: string; envSecret?: string; t3ThreadId?: string; source?: string };
export type IpcRequest = (SubmitRequest | WaitRequest | CancelRequest) & { pipeSecret?: string };

export type IpcEvent =
  | { event: "accepted"; id: string; ownerToken: string; status: "queued_local" | "pending"; steerable: boolean; existing?: boolean }
  | { event: "ack"; ack: SignalAck }
  | { event: "answered"; id: string; answer: string; choiceIndex?: number; by: SignalAnswer["by"] }
  | { event: "handed_off"; id: string; delivery: "thread"; note: string }
  | { event: "cancelled"; id: string; note: string }
  | { event: "timeout"; id: string }
  | { event: "error"; code: number; error: string };

type StoredRow = {
  id: string;
  key: string | null;
  canonHash: string | null;
  ownerToken: string;
  signal: CliSignal;
  ack: SignalAck | null;
  answer: SignalAnswer | null;
  createdMs: number;
  expiresMs: number;
};

type Waiter = {
  socket: Socket;
  cancelOnClose: boolean;
  closeOnAck?: boolean;
  timer?: NodeJS.Timeout;
};

export type SignalsDeps = {
  dbPath?: string;
  socketPath?: string;
  /** Pairing-scoped device identity (same as `Schedules`), preventing cross-account replay across re-pairings. */
  device?: string;
  reach: () => ReachAccess;
  /** Checks whether a T3/bound thread exists and whether it accepts follow_up steering. */
  resolveThread?: (info: { envThread?: string; envSecret?: string; t3ThreadId?: string; callerPid?: number }) => Promise<{ threadId: string; steerable: boolean } | { error: string } | null> | { threadId: string; steerable: boolean } | { error: string } | null;
  /** Delivers an answer to a thread after the CLI has handed off to `delivery: "thread"`. */
  deliverToThread?: (threadId: string, questionId: string, answer: string) => Promise<Receipt>;
  /** Registers a linked document for `done --read <file>` (enforcing `policy.documents`). */
  registerReadDoc?: (threadId: string, filePath: string) => Promise<{ docId: string } | { error: string }>;
  /** Session secret registry for connector-started / hooked sessions. */
  verifySessionSecret?: (threadId: string, secret: string) => boolean;
  /** Whether the connected brain supports `tenandtwo/signals`. */
  brainSupported?: () => boolean;
  /** Whether the link to the brain is currently up. */
  linked?: () => boolean;
  log?: (s: string) => void;
  now?: () => number;
};

const normLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Connector-wide CLI Signals store & IPC server. Owns `cli.sock` / `cli.pipe`, durable SQLite state,
 * monotonic `signalsRev`, and brain `ack_signal` / `answer_signal` routing.
 */
export class Signals {
  private readonly db: DatabaseSync;
  private readonly anyRow: StatementSync;
  private lastListEmpty: boolean;
  private readonly visibleRows: StatementSync;
  private readonly dueRows: StatementSync;
  private readonly deps: SignalsDeps;
  private readonly device: string;
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly recentByOwner = new Map<string, number[]>();
  private readonly declaredByThread = new Map<string, DeclaredHint>();
  private readonly sessionSecrets = new Map<string, string>();
  private server: Server | null = null;
  private pipeSecret: string | null = null;
  private pipeFilePath: string | null = null;
  private socketPath: string | null = null;
  private rev = 0;
  private local?: Local;

  policyChanged(local: Local) {
    this.local = local;
    this.rev++; // Link sends a full update once the schedules and signals have both changed.
  }
  private hidden(signal: CliSignal) {
    const local = this.local;
    if (!local) return false;
    return local.reach === "off" || (signal.verb === "ask" && (local.reach === "notify" || local.orgAnswerOff)) ||
      (signal.threadId && local.threadBlocked(signal.threadId));
  }
  private brainSupportsSignals = false;
  private linkUp = false;

  constructor(deps: SignalsDeps) {
    this.deps = deps;
    this.device = deps.device ?? "default";
    const path = deps.dbPath ?? join(stateDirectory(), "signals.db");
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(databasePath(path));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        device TEXT NOT NULL DEFAULT 'default',
        dedup_scope TEXT NOT NULL DEFAULT '',
        owner_key TEXT,
        canon_hash TEXT,
        owner_token TEXT NOT NULL,
        payload TEXT NOT NULL,
        ack TEXT,
        answer TEXT,
        created_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL
      );
    `);
    // Migrate older or partially migrated signals.db tables atomically before ensuring the exact unique index.
    const cols = this.db.prepare("PRAGMA table_info(signals)").all() as { name: string }[];
    const needsDevice = !cols.some((c) => c.name === "device");
    const needsDedup = !cols.some((c) => c.name === "dedup_scope");
    const needsBackfill = needsDedup || !!(this.db.prepare("SELECT 1 FROM signals WHERE dedup_scope = '' LIMIT 1").get());
    const idxCols = (this.db.prepare("PRAGMA index_info('idx_signals_owner_key')").all() as { name: string }[]).map((c) => c.name);
    const needsIndex = idxCols.length !== 3 || idxCols[0] !== "device" || idxCols[1] !== "dedup_scope" || idxCols[2] !== "owner_key";
    if (needsDevice || needsDedup || needsBackfill || needsIndex) {
      this.db.exec("BEGIN");
      try {
        if (needsDevice) {
          this.db.exec("ALTER TABLE signals ADD COLUMN device TEXT NOT NULL DEFAULT 'default'");
        }
        if (needsDedup) {
          this.db.exec("ALTER TABLE signals ADD COLUMN dedup_scope TEXT NOT NULL DEFAULT ''");
        }
        const legacyRows = this.db.prepare("SELECT id, device, owner_token, owner_key, payload FROM signals WHERE dedup_scope = ''").all() as {
          id: string; device: string; owner_token: string; owner_key: string | null; payload: string;
        }[];
        const updScope = this.db.prepare("UPDATE signals SET dedup_scope = ? WHERE id = ?");
        const seenKeys = new Set<string>();
        const existingScoped = this.db.prepare("SELECT device, dedup_scope, owner_key FROM signals WHERE dedup_scope != '' AND owner_key IS NOT NULL").all() as {
          device: string; dedup_scope: string; owner_key: string;
        }[];
        for (const e of existingScoped) seenKeys.add(`${e.device}\0${e.dedup_scope}\0${e.owner_key}`);
        for (const r of legacyRows) {
          let scope = r.owner_token;
          if (r.owner_token.startsWith("t3:")) {
            try {
              const p = JSON.parse(r.payload) as { threadId?: string };
              if (p.threadId) scope = `thread:${p.threadId}`;
            } catch { /* fall back to owner_token */ }
          }
          // Avoid unique index violation if legacy DB already had two T3 rows with the same (device, thread, key).
          if (r.owner_key !== null) {
            const k = `${r.device}\0${scope}\0${r.owner_key}`;
            if (seenKeys.has(k)) scope = r.owner_token;
            else seenKeys.add(k);
          }
          updScope.run(scope, r.id);
        }
        if (needsIndex) {
          this.db.exec("DROP INDEX IF EXISTS idx_signals_owner_key");
          this.db.exec("CREATE UNIQUE INDEX idx_signals_owner_key ON signals(device, dedup_scope, owner_key) WHERE owner_key IS NOT NULL");
        }
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw e;
      }
    }
    this.anyRow = this.db.prepare("SELECT 1 FROM signals WHERE device = ? LIMIT 1");
    this.lastListEmpty = !this.anyRow.get(this.device);
    if (!this.lastListEmpty) this.rev = 1;
    this.visibleRows = this.db.prepare("SELECT payload, ack FROM signals WHERE device = ? ORDER BY created_ms ASC");
    this.dueRows = this.db.prepare("SELECT id, payload, expires_ms, created_ms FROM signals WHERE device = ? AND (expires_ms <= ? OR created_ms < ?)");
  }

  private now() { return this.deps.now?.() ?? Date.now(); }
  private log(s: string) { this.deps.log?.(s); }

  get signalsRev(): number { return this.rev; }

  /** Records whether the active brain advertised `tenandtwo/signals` during `initialize`. */
  setLinkState(linked: boolean, brainSupported: boolean) {
    this.linkUp = linked;
    this.brainSupportsSignals = linked && brainSupported;
  }

  /** Issues a per-session random secret for a thread the connector starts or hooks. */
  issueSessionSecret(threadId: string): string {
    const existing = this.sessionSecrets.get(threadId);
    if (existing) return existing;
    const secret = randomBytes(16).toString("hex");
    this.sessionSecrets.set(threadId, secret);
    return secret;
  }

  private verifySecret(threadId: string, secret: string): boolean {
    if (this.deps.verifySessionSecret) return this.deps.verifySessionSecret(threadId, secret);
    return this.sessionSecrets.get(threadId) === secret;
  }

  watch(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private bump() {
    this.rev++;
    for (const fn of this.listeners) fn();
  }

  /** Latest additive declared hint for `threadId` (`10and2 done`), attached to `Report.declared`. */
  declaredFor(threadId: string): DeclaredHint | undefined {
    if (this.local?.reach === "off" || this.local?.threadBlocked(threadId)) return undefined;
    const hint = this.declaredByThread.get(threadId);
    if (hint?.docId && this.local && !this.local.documentsEnabled) {
      const { docId, ...rest } = hint;
      return rest;
    }
    return hint;
  }

  /** Active (non-pruned) signals for this pairing surfaced in `tenandtwo://work` (acked tell/done omitted to avoid view bloat). */
  list(): CliSignal[] {
    // An empty list suggests a cheaper query. Always ask SQLite again, including
    // after a second connection writes without changing this instance's revision.
    if (this.lastListEmpty && !this.anyRow.get(this.device)) return [];
    this.prune();
    const rows = this.visibleRows.all(this.device) as { payload: string; ack: string | null }[];
    this.lastListEmpty = rows.length === 0;
    const out: CliSignal[] = [];
    for (const r of rows) {
      const sig = JSON.parse(r.payload) as CliSignal;
      // Acked tell/done signals stay in SQLite for `--key` dedup, but no longer need to ride every tenandtwo://work snapshot.
      if (sig.verb !== "ask" && r.ack !== null) continue;
      if (this.hidden(sig)) continue;
      if (this.local && this.local.reach !== "call") delete sig.wantsCall;
      if (this.local && !this.local.documentsEnabled) delete sig.docId;
      if (this.local?.orgBlocksAction("follow_up")) sig.steerable = false;
      out.push(sig);
    }
    return out;
  }

  /** Retires all persisted signals for the current pairing (called on local or remote revoke). */
  revoke() {
    for (const [id] of this.waiters) this.notifyWaiters(id, { event: "cancelled", id, note: "This computer was disconnected from 10 & 2." }, true);
    this.db.prepare("DELETE FROM signals WHERE device = ?").run(this.device);
    this.declaredByThread.clear();
    this.sessionSecrets.clear();
    this.bump();
  }

  private prune() {
    const now = this.now();
    const cutoff = now - SIGNAL_TTL_MS;
    let changed = false;
    // A DELETE takes a write lock even when it removes nothing. Most linked views need only reads.
    const due = this.dueRows.all(this.device, now, cutoff) as { id: string; payload: string; expires_ms: number; created_ms: number }[];
    let remove = false;
    for (const row of due) {
      if (row.created_ms < cutoff) remove = true;
      if (row.expires_ms > now) continue;
      const sig = JSON.parse(row.payload) as CliSignal;
      if (sig.state === "open" || sig.state === "handed_off") {
        sig.state = "expired";
        this.db.prepare("UPDATE signals SET payload = ? WHERE id = ?").run(JSON.stringify(sig), row.id);
        this.notifyWaiters(row.id, { event: "timeout", id: row.id }, true);
        changed = true;
      }
    }
    if (remove) {
      const deleted = this.db.prepare("DELETE FROM signals WHERE device = ? AND created_ms < ?").run(this.device, cutoff);
      if (deleted.changes > 0) changed = true;
    }
    if (changed) this.bump();
  }

  private readRow(id: string): StoredRow | null {
    const r = this.db.prepare("SELECT * FROM signals WHERE id = ? AND device = ?").get(id, this.device) as any;
    if (!r) return null;
    return {
      id: r.id, key: r.owner_key, canonHash: r.canon_hash, ownerToken: r.owner_token,
      signal: JSON.parse(r.payload), ack: r.ack ? JSON.parse(r.ack) : null, answer: r.answer ? JSON.parse(r.answer) : null,
      createdMs: r.created_ms, expiresMs: r.expires_ms,
    };
  }

  private saveSignal(sig: CliSignal) {
    this.db.prepare("UPDATE signals SET payload = ? WHERE id = ? AND device = ?").run(JSON.stringify(sig), sig.id, this.device);
  }

  /** Probes whether an existing Unix socket has a live connector listening so we never displace a running daemon. */
  private probeUnixSocket(path: string): Promise<boolean> {
    return new Promise((resolve) => {
      const probe = createConnection(path);
      const done = (alive: boolean) => { clearTimeout(t); probe.destroy(); resolve(alive); };
      const t = setTimeout(() => done(false), 300);
      probe.once("connect", () => done(true));
      probe.once("error", () => done(false));
    });
  }

  get listening() { return this.server?.listening === true; }

  private started(server: Server) {
    this.server = server;
    // Managed machines can receive their first work read before the CLI socket opens.
    for (const fn of this.listeners) fn();
  }

  /** Starts listening on `cli.sock` (Unix) or random `cli.pipe` + mutual HMAC-nonce secret (Windows). */
  async start(): Promise<string> {
    if (this.server && this.socketPath) return this.socketPath;
    if (process.platform === "win32" && !this.deps.socketPath) {
      const secret = randomBytes(16).toString("hex");
      const pipe = `\\\\.\\pipe\\10and2-cli-${randomBytes(8).toString("hex")}`;
      this.pipeSecret = secret;
      this.socketPath = pipe;
      const srv = createServer((sock) => this.handleSocket(sock));
      await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(pipe, () => res()); });
      mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 });
      this.pipeFilePath = join(stateDirectory(), "cli.pipe");
      writeFileSync(this.pipeFilePath, `${pipe}\n${secret}\n`, { mode: 0o600 });
      this.started(srv);
      return pipe;
    }
    const target = this.deps.socketPath ?? cliSocket()?.path ?? join(stateDirectory(), "cli.sock");
    // On Windows a given socketPath is a named pipe (tests): no file to make, probe, remove or chmod, and a pipe
    // name already in use fails to listen.
    const file = process.platform !== "win32";
    if (file) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      if (await this.probeUnixSocket(target)) {
        throw new Error(`Another 10 & 2 connector is already listening on ${target}.`);
      }
      try { rmSync(target, { force: true }); } catch { /* absent */ }
    }
    const srv = createServer((sock) => this.handleSocket(sock));
    await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(target, () => res()); });
    if (file) chmodSync(target, 0o600);
    this.socketPath = target;
    this.started(srv);
    return target;
  }

  close() {
    for (const [id] of this.waiters) this.notifyWaiters(id, { event: "cancelled", id, note: "10 & 2 connector stopped." }, true);
    this.server?.close();
    this.server = null;
    if (this.socketPath && process.platform !== "win32") {
      try { rmSync(this.socketPath, { force: true }); } catch { /* ignore */ }
    }
    if (this.pipeFilePath) {
      try { rmSync(this.pipeFilePath, { force: true }); } catch { /* ignore */ }
      this.pipeFilePath = null;
    }
    this.db.close();
  }

  private send(sock: Socket, ev: IpcEvent) {
    if (!sock.destroyed && sock.writable) sock.write(JSON.stringify(ev) + "\n");
  }

  private notifyWaiters(id: string, ev: IpcEvent, closeAfter = false) {
    const set = this.waiters.get(id);
    if (!set) return;
    for (const w of [...set]) {
      this.send(w.socket, ev);
      if (closeAfter || (ev.event === "ack" && w.closeOnAck)) {
        if (w.timer) clearTimeout(w.timer);
        set.delete(w);
        w.socket.end();
      }
    }
    if (set.size === 0) this.waiters.delete(id);
  }

  private registerWaiter(id: string, sock: Socket, opts: { cancelOnClose: boolean; closeOnAck?: boolean; timeoutMs?: number; handoffOnTimeout?: boolean }) {
    let set = this.waiters.get(id);
    if (!set) { set = new Set(); this.waiters.set(id, set); }
    const waiter: Waiter = { socket: sock, cancelOnClose: opts.cancelOnClose, closeOnAck: opts.closeOnAck };
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        set!.delete(waiter);
        if (opts.handoffOnTimeout) {
          const row = this.readRow(id);
          if (row && row.signal.state === "open") {
            row.signal.state = "handed_off";
            this.saveSignal(row.signal);
            this.bump();
            this.send(sock, { event: "handed_off", id, delivery: "thread", note: "Not answered yet. End your turn; the answer will arrive in this thread." });
          }
        } else {
          this.send(sock, { event: "timeout", id });
        }
        sock.end();
      }, opts.timeoutMs);
    }
    set.add(waiter);
    sock.once("close", () => {
      if (waiter.timer) clearTimeout(waiter.timer);
      const stillPresent = set!.delete(waiter);
      if (set!.size === 0) this.waiters.delete(id);
      if (stillPresent && waiter.cancelOnClose) {
        const row = this.readRow(id);
        if (row && row.signal.state === "open" && !row.answer) {
          row.signal.state = "cancelled";
          this.saveSignal(row.signal);
          this.bump();
        }
      }
    });
  }

  private handleSocket(sock: Socket) {
    let buf = "";
    let handled = false;
    let authed = !this.pipeSecret;
    sock.setEncoding("utf8");
    // Always attach an error listener so a CLI killed mid-write can never crash the connector daemon.
    sock.on("error", () => { /* ignore client resets */ });
    const headerTimer = setTimeout(() => {
      if (!handled) { this.send(sock, { event: "error", code: 5, error: "IPC request timed out." }); sock.destroy(); }
    }, 5000);
    sock.once("close", () => clearTimeout(headerTimer));

    sock.on("data", (chunk: string) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > 64_000) {
        clearTimeout(headerTimer);
        this.send(sock, { event: "error", code: 64, error: "Request too large." });
        sock.end();
        handled = true;
        return;
      }
      for (let nl = buf.indexOf("\n"); nl >= 0 && !handled; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try { msg = JSON.parse(line); } catch {
          clearTimeout(headerTimer);
          this.send(sock, { event: "error", code: 64, error: "Invalid JSON request." });
          sock.end();
          handled = true;
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
          clearTimeout(headerTimer);
          this.send(sock, { event: "error", code: 64, error: "Invalid IPC message." });
          sock.end();
          handled = true;
          return;
        }
        // Windows mutual auth (matching claude/hooks.ts): answer client's nonce with HMAC proof BEFORE client sends request.
        if (!authed && this.pipeSecret) {
          if (typeof msg.nonce === "string" && msg.nonce.length >= 16 && msg.nonce.length <= 128) {
            if (!sock.destroyed && sock.writable) sock.write(proof(this.pipeSecret, msg.nonce) + "\n");
            authed = true;
            continue;
          }
          clearTimeout(headerTimer);
          this.send(sock, { event: "error", code: 5, error: "IPC authentication failed." });
          sock.end();
          handled = true;
          return;
        }
        clearTimeout(headerTimer);
        handled = true;
        const req = msg as IpcRequest;
        if (this.pipeSecret && req.pipeSecret !== this.pipeSecret) {
          this.send(sock, { event: "error", code: 5, error: "IPC authentication failed." });
          sock.end();
          return;
        }
        if (req.op !== "submit" && req.op !== "wait" && req.op !== "cancel") {
          this.send(sock, { event: "error", code: 64, error: "Unknown IPC operation." });
          sock.end();
          return;
        }
        void this.dispatch(req, sock).catch((e) => {
          this.send(sock, { event: "error", code: 5, error: describe(e) });
          sock.end();
        });
      }
    });
  }

  /** Derives the authenticated owner token for a wait/cancel caller from explicit token, bound session, or --source. */
  private async callerMatchesOwner(row: StoredRow, req: WaitRequest | CancelRequest): Promise<boolean> {
    if (req.ownerToken && row.ownerToken === req.ownerToken) return true;
    if (req.envThread && req.envSecret && this.verifySecret(req.envThread, req.envSecret)) {
      const resolved = await this.deps.resolveThread?.({ envThread: req.envThread, envSecret: req.envSecret });
      const tid = resolved && !("error" in resolved) ? resolved.threadId : req.envThread;
      const expected = `sess:${createHash("sha256").update(`${tid}:${req.envSecret}`).digest("hex").slice(0, 24)}`;
      if (row.ownerToken === expected) return true;
    }
    if (req.source && SOURCE_SLUG.test(req.source) && row.ownerToken === `source:${req.source}`) return true;
    return false;
  }

  /** Processes a single IPC request (`submit`, `wait`, `cancel`). */
  async dispatch(req: IpcRequest, sock: Socket): Promise<void> {
    this.prune();
    if (req.op === "cancel") {
      const row = this.readRow(req.id);
      if (!row || !(await this.callerMatchesOwner(row, req))) {
        this.send(sock, { event: "error", code: 5, error: "Signal not found or not owned by this caller." });
        sock.end();
        return;
      }
      if (row.signal.state === "open" || row.signal.state === "handed_off") {
        row.signal.state = "cancelled";
        this.saveSignal(row.signal);
        this.bump();
        this.notifyWaiters(row.id, { event: "cancelled", id: row.id, note: "Cancelled by caller." }, true);
      }
      this.send(sock, { event: "cancelled", id: row.id, note: "Cancelled." });
      sock.end();
      return;
    }

    if (req.op === "wait") {
      const row = this.readRow(req.id);
      if (!row || !(await this.callerMatchesOwner(row, req))) {
        this.send(sock, { event: "error", code: 5, error: "Signal not found or not owned by this caller." });
        sock.end();
        return;
      }
      if (row.answer && row.signal.state === "answered") {
        this.send(sock, { event: "answered", id: row.id, answer: row.answer.answer, choiceIndex: row.answer.choiceIndex, by: row.answer.by });
        sock.end();
        return;
      }
      if (row.signal.state === "cancelled") {
        this.send(sock, { event: "cancelled", id: row.id, note: "No longer waiting." });
        sock.end();
        return;
      }
      if (row.signal.state === "expired") {
        this.send(sock, { event: "timeout", id: row.id });
        sock.end();
        return;
      }
      const waitMs = Math.min(req.timeoutMs ?? SIGNAL_DEFAULT_SCRIPT_WAIT_MS, SIGNAL_MAX_WAIT_MS);
      this.registerWaiter(row.id, sock, { cancelOnClose: false, timeoutMs: waitMs });
      return;
    }

    // op === "submit"
    await this.handleSubmit(req, sock);
  }

  private async handleSubmit(req: SubmitRequest, sock: Socket): Promise<void> {
    // 0. Reject flags that don't apply to this verb.
    if (req.verb === "tell" && (req.wantsCall || req.requireCall || req.choices?.length || req.confirm || req.async || req.waitMs || req.yours || req.held || req.readPath)) {
      this.send(sock, { event: "error", code: 64, error: "10and2 tell only accepts a message, optional --key, --source, and --detail (never --call or question flags)." });
      sock.end();
      return;
    }
    if (req.verb === "done" && (req.choices?.length || req.confirm || req.async || req.waitMs)) {
      this.send(sock, { event: "error", code: 64, error: "10and2 done does not accept --choice, --confirm, --async, or --wait." });
      sock.end();
      return;
    }
    if (req.verb === "ask" && (req.yours || req.held || req.readPath)) {
      this.send(sock, { event: "error", code: 64, error: "10and2 ask does not accept --yours, --held, or --read." });
      sock.end();
      return;
    }

    const reach = this.local?.reach ?? this.deps.reach();
    if (req.verb === "ask" && this.local?.orgAnswerOff) {
      this.send(sock, { event: "error", code: 5, error: ORG_REFUSAL });
      sock.end();
      return;
    }
    const minLevel = req.wantsCall ? "call" : req.verb === "ask" ? "ask" : "notify";
    if (REACH_ORDER[reach] < REACH_ORDER[minLevel]) {
      if (req.wantsCall && REACH_ORDER[reach] >= REACH_ORDER[req.verb === "ask" ? "ask" : "notify"]) {
        // Local ceiling lowers `--call` rather than dropping the message.
        if (req.requireCall) {
          this.send(sock, { event: "error", code: 6, error: this.local?.orgReachLimited ? ORG_REFUSAL : `This computer's policy sets reach="${reach}", so calling is disabled here.` });
          sock.end();
          return;
        }
        req = { ...req, wantsCall: false };
      } else {
        this.send(sock, { event: "error", code: 5, error: this.local?.orgReachLimited ? ORG_REFUSAL : `This computer's policy sets reach="${reach}", so ${req.verb} is disabled here.` });
        sock.end();
        return;
      }
    }

    const linked = this.deps.linked ? this.deps.linked() : this.linkUp;
    const supported = this.deps.brainSupported ? this.deps.brainSupported() : this.brainSupportsSignals;
    if (linked && !supported) {
      this.send(sock, { event: "error", code: 5, error: "This brain doesn't support agent CLI signals yet." });
      sock.end();
      return;
    }

    // 1. Strict caller identity binding (no CWD guessing).
    let threadId: string | undefined;
    let steerable = false;
    let ownerToken: string;
    let dedupScope: string;

    if (req.envThread) {
      if (!req.envSecret || !this.verifySecret(req.envThread, req.envSecret)) {
        this.send(sock, { event: "error", code: 5, error: "Invalid or missing TENANDTWO_SESSION_SECRET for bound thread." });
        sock.end();
        return;
      }
      const resolved = await this.deps.resolveThread?.({ envThread: req.envThread, envSecret: req.envSecret });
      if (resolved && "error" in resolved) {
        this.send(sock, { event: "error", code: 5, error: resolved.error });
        sock.end();
        return;
      }
      threadId = resolved?.threadId ?? req.envThread;
      steerable = resolved?.steerable ?? true;
      ownerToken = `sess:${createHash("sha256").update(`${threadId}:${req.envSecret}`).digest("hex").slice(0, 24)}`;
      dedupScope = ownerToken;
    } else if (req.t3ThreadId || req.callerPid) {
      const resolved = await this.deps.resolveThread?.({ t3ThreadId: req.t3ThreadId, callerPid: req.callerPid });
      if (resolved && "error" in resolved) {
        this.send(sock, { event: "error", code: 5, error: resolved.error });
        sock.end();
        return;
      }
      if (resolved) {
        threadId = resolved.threadId;
        steerable = resolved.steerable;
        // Mint an unguessable per-submission owner token (never predictable `thread:<id>`) for `wait`/`cancel`,
        // while keeping `dedupScope` scoped to the thread so identical `--key` retries still deduplicate cleanly!
        ownerToken = `t3:${randomBytes(16).toString("hex")}`;
        dedupScope = `thread:${threadId}`;
      } else if (req.source && SOURCE_SLUG.test(req.source)) {
        ownerToken = `source:${req.source}`;
        dedupScope = ownerToken;
      } else {
        ownerToken = `caller:${randomBytes(16).toString("hex")}`;
        dedupScope = ownerToken;
      }
    } else if (req.source && SOURCE_SLUG.test(req.source)) {
      ownerToken = `source:${req.source}`;
      dedupScope = ownerToken;
    } else {
      ownerToken = `caller:${randomBytes(16).toString("hex")}`;
      dedupScope = ownerToken;
    }

    // 2. Validate & sanitize every raw field BEFORE whitespace normalization, persistence, hashing, or sending.
    const combinedRaw = [req.text ?? "", req.yours ?? "", req.held ?? "", req.detail ?? "", ...(req.choices ?? [])].join("\n");
    if (hasHardSecret(combinedRaw)) {
      this.send(sock, { event: "error", code: 5, error: "Refused: submission appears to contain a private key or multiple credentials." });
      sock.end();
      return;
    }
    const maxText = req.verb === "ask" ? SIGNAL_QUESTION_MAX : SIGNAL_HEADLINE_MAX;
    const rawText = normLine(req.text ?? "");
    if (!rawText || rawText.length > maxText) {
      this.send(sock, { event: "error", code: 64, error: `${req.verb} text must be 1–${maxText} characters.` });
      sock.end();
      return;
    }
    const text = redactText(rawText);

    if (req.source !== undefined && !SOURCE_SLUG.test(req.source)) {
      this.send(sock, { event: "error", code: 64, error: "--source must be a lowercase slug (1–32 chars: a-z, 0-9, hyphens)." });
      sock.end();
      return;
    }

    if (req.yours && req.held) {
      this.send(sock, { event: "error", code: 64, error: "--yours and --held are mutually exclusive." });
      sock.end();
      return;
    }

    let yours: string | undefined;
    if (req.yours !== undefined) {
      const y = normLine(req.yours);
      if (!y || y.length > SIGNAL_HEADLINE_MAX) { this.send(sock, { event: "error", code: 64, error: `--yours must be 1–${SIGNAL_HEADLINE_MAX} characters.` }); sock.end(); return; }
      if (hasHardSecret(y)) { this.send(sock, { event: "error", code: 5, error: "Refused: --yours contains credentials." }); sock.end(); return; }
      yours = redactText(y);
    }

    let held: string | undefined;
    if (req.held !== undefined) {
      const h = normLine(req.held);
      if (!h || h.length > SIGNAL_HEADLINE_MAX) { this.send(sock, { event: "error", code: 64, error: `--held must be 1–${SIGNAL_HEADLINE_MAX} characters.` }); sock.end(); return; }
      if (hasHardSecret(h)) { this.send(sock, { event: "error", code: 5, error: "Refused: --held contains credentials." }); sock.end(); return; }
      held = redactText(h);
    }

    let detail: string | undefined;
    if (req.detail !== undefined && req.detail.trim()) {
      const d = req.detail.trim();
      if (d.length > SIGNAL_DETAIL_MAX) { this.send(sock, { event: "error", code: 64, error: `stdin detail must be at most ${SIGNAL_DETAIL_MAX} characters.` }); sock.end(); return; }
      if (hasHardSecret(d)) { this.send(sock, { event: "error", code: 5, error: "Refused: stdin detail contains credentials." }); sock.end(); return; }
      detail = redactText(d);
    }

    let choices: string[] | undefined;
    if (req.verb === "ask") {
      const rawChoices = req.confirm ? ["Yes", "No"] : (req.choices ?? []);
      if (rawChoices.length > SIGNAL_CHOICES_MAX) {
        this.send(sock, { event: "error", code: 64, error: `At most ${SIGNAL_CHOICES_MAX} --choice options are allowed.` });
        sock.end();
        return;
      }
      if (rawChoices.length > 0) {
        choices = [];
        for (const c of rawChoices) {
          const clean = normLine(c);
          if (!clean || clean.length > SIGNAL_CHOICE_MAX) {
            this.send(sock, { event: "error", code: 64, error: `Each --choice must be 1–${SIGNAL_CHOICE_MAX} characters.` });
            sock.end();
            return;
          }
          if (hasHardSecret(clean) || redactText(clean) !== clean) {
            this.send(sock, { event: "error", code: 5, error: "Refused: a --choice label looks like a credential and cannot be safely displayed." });
            sock.end();
            return;
          }
          choices.push(clean);
        }
      }
    }

    let docId: string | undefined;
    if (req.readPath) {
      if (!threadId) {
        this.send(sock, { event: "error", code: 5, error: "--read is only available inside a bound thread." });
        sock.end();
        return;
      }
      if (this.local?.orgDocumentsOff) {
        this.send(sock, { event: "error", code: 5, error: ORG_REFUSAL });
        sock.end();
        return;
      }
      if (!this.deps.registerReadDoc) {
        this.send(sock, { event: "error", code: 5, error: "Document reading isn't enabled on this computer (`10and2 features documents on`)." });
        sock.end();
        return;
      }
      const reg = await this.deps.registerReadDoc(threadId, req.readPath);
      if ("error" in reg) {
        this.send(sock, { event: "error", code: 5, error: reg.error });
        sock.end();
        return;
      }
      docId = reg.docId;
    }

    // 3. Canonical `--key` idempotency check (pairing & owner-scoped).
    const key = req.key?.trim() || null;
    if (key) {
      if (key.length > 100) {
        this.send(sock, { event: "error", code: 64, error: "--key must be at most 100 characters." });
        sock.end();
        return;
      }
      if (hasHardSecret(key) || redactText(key) !== key) {
        this.send(sock, { event: "error", code: 5, error: "Refused: --key appears to contain a credential." });
        sock.end();
        return;
      }
    }
    const canonHash = key ? createHash("sha256").update(JSON.stringify({ verb: req.verb, threadId: threadId ?? null, source: req.source ?? null, text, detail: detail ?? null, choices: choices ?? null, confirm: !!req.confirm, yours: yours ?? null, held: held ?? null, docId: docId ?? null, wantsCall: !!req.wantsCall })).digest("hex") : null;

    if (key) {
      const existing = this.db.prepare("SELECT * FROM signals WHERE device = ? AND dedup_scope = ? AND owner_key = ?").get(this.device, dedupScope, key) as any;
      if (existing) {
        if (existing.canon_hash !== canonHash) {
          this.send(sock, { event: "error", code: 64, error: `Key "${key}" was already used with different arguments.` });
          sock.end();
          return;
        }
        const sig = JSON.parse(existing.payload) as CliSignal;
        const ack = existing.ack ? JSON.parse(existing.ack) as SignalAck : null;
        const ans = existing.answer ? JSON.parse(existing.answer) as SignalAnswer : null;
        const ownerVerified = existing.owner_token === ownerToken;
        if (!ownerVerified) {
          // Deduplicated T3 retry without proving original random ownerToken: prevent duplicate signal/ring,
          // but NEVER expose ownerToken, NEVER leak a stored answer, and NEVER attach a waiter.
          if (req.verb === "ask" && !req.async) {
            this.send(sock, { event: "error", code: 5, error: `Question ${sig.id} already exists for this thread; wait for it using its original owner token.` });
            sock.end();
            return;
          }
          this.send(sock, { event: "accepted", id: sig.id, ownerToken: "", status: ack ? "pending" : "queued_local", steerable: sig.steerable, existing: true });
          if (ack) this.send(sock, { event: "ack", ack });
          sock.end();
          return;
        }
        this.send(sock, { event: "accepted", id: sig.id, ownerToken: existing.owner_token, status: ack ? "pending" : "queued_local", steerable: sig.steerable, existing: true });
        if (ack) this.send(sock, { event: "ack", ack });
        if (ans && sig.state === "answered") {
          this.send(sock, { event: "answered", id: sig.id, answer: ans.answer, choiceIndex: ans.choiceIndex, by: ans.by });
          sock.end();
          return;
        }
        if (sig.state === "cancelled") {
          this.send(sock, { event: "cancelled", id: sig.id, note: "Signal was already cancelled." });
          sock.end();
          return;
        }
        if (sig.state === "expired") {
          this.send(sock, { event: "timeout", id: sig.id });
          sock.end();
          return;
        }
        if (req.verb !== "ask" || req.async) { sock.end(); return; }
        const waitMs = Math.min(req.waitMs ?? (steerable ? SIGNAL_DEFAULT_STEERABLE_WAIT_MS : SIGNAL_DEFAULT_SCRIPT_WAIT_MS), SIGNAL_MAX_WAIT_MS);
        this.registerWaiter(sig.id, sock, { cancelOnClose: !steerable, timeoutMs: waitMs, handoffOnTimeout: steerable });
        return;
      }
    }

    // 4. Local burst rate limits & 1 open blocking ask per thread/source (global machine ceiling too).
    const now = this.now();
    const rateKey = threadId ? `t:${threadId}` : `s:${req.source ?? "anon"}`;
    const stamps = (this.recentByOwner.get(rateKey) ?? []).filter((t) => now - t < SIGNAL_BURST_WINDOW_MS);
    if (stamps.length >= SIGNAL_BURST_MAX) {
      this.send(sock, { event: "error", code: 5, error: "Rate limited: too many CLI signals in 5 minutes from this source." });
      sock.end();
      return;
    }
    if (req.verb === "ask" && !req.async) {
      const openBlocking = this.list().filter((s) => s.verb === "ask" && s.state === "open" && (this.waiters.get(s.id)?.size ?? 0) > 0 && (threadId ? s.threadId === threadId : s.source === req.source));
      if (openBlocking.length > 0) {
        this.send(sock, { event: "error", code: 5, error: "Another blocking CLI question is already open for this thread or source." });
        sock.end();
        return;
      }
    }
    stamps.push(now);
    this.recentByOwner.set(rateKey, stamps);

    // 5. Persist signal & bump revision.
    const id = `s-${randomUUID()}`;
    const waitMs = req.verb === "ask"
      ? Math.min(req.waitMs ?? (steerable ? SIGNAL_DEFAULT_STEERABLE_WAIT_MS : SIGNAL_DEFAULT_SCRIPT_WAIT_MS), SIGNAL_MAX_WAIT_MS)
      : SIGNAL_TTL_MS;
    const expiresMs = now + (req.verb === "ask" && !steerable && !req.async ? waitMs : SIGNAL_TTL_MS);
    const signal: CliSignal = {
      id,
      verb: req.verb,
      ...(threadId ? { threadId } : {}),
      ...(req.source && !threadId ? { source: req.source } : {}),
      text,
      ...(choices ? { choices } : {}),
      ...(req.confirm ? { confirm: true } : {}),
      ...(yours ? { yours } : {}),
      ...(held ? { held } : {}),
      ...(docId ? { docId } : {}),
      ...(detail ? { detail } : {}),
      ...(req.wantsCall ? { wantsCall: true } : {}),
      steerable,
      state: "open",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };

    this.db.prepare("INSERT INTO signals (id, device, dedup_scope, owner_key, canon_hash, owner_token, payload, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, this.device, dedupScope, key, canonHash, ownerToken, JSON.stringify(signal), now, expiresMs);

    if (req.verb === "done" && threadId) {
      this.declaredByThread.set(threadId, { summary: text, ...(yours ? { yours } : {}), ...(held ? { held } : {}), ...(docId ? { docId } : {}), at: signal.createdAt });
    }

    this.bump();
    this.send(sock, { event: "accepted", id, ownerToken, status: linked ? "pending" : "queued_local", steerable });

    // If offline: return honest queued_local receipt for tell/done/ask --async; blocking ask waits until link/timeout.
    if (!linked && (req.verb !== "ask" || req.async)) {
      sock.end();
      return;
    }

    if (req.verb === "ask" && !req.async) {
      this.registerWaiter(id, sock, { cancelOnClose: !steerable, timeoutMs: waitMs, handoffOnTimeout: steerable });
      return;
    }

    // Wait briefly (up to SIGNAL_ACK_TIMEOUT_MS) for the brain's `ack_signal` receipt so tell/done/ask --async return real channel info.
    this.registerWaiter(id, sock, { cancelOnClose: false, closeOnAck: true, timeoutMs: SIGNAL_ACK_TIMEOUT_MS });
  }

  /** Brain → connector: acknowledges routing disposition of a CLI signal (`ack_signal`). */
  ackSignal(ack: SignalAck): Receipt {
    const row = this.readRow(ack.id);
    if (!row) return { ok: false, error: "Signal not found." };
    if (this.hidden(row.signal)) return { ok: false, error: ORG_REFUSAL };
    this.db.prepare("UPDATE signals SET ack = ? WHERE id = ?").run(JSON.stringify(ack), ack.id);
    // For tell/done or async ask, `ack` finishes the caller; for blocking `ask`, emit `ack` on the socket and keep waiting!
    const closeAfter = row.signal.verb !== "ask" || ack.status === "cancelled";
    this.notifyWaiters(ack.id, { event: "ack", ack }, closeAfter);
    return { ok: true };
  }

  /** Brain → connector: delivers the user's answer (or cancellation) to an open CLI `ask` (`answer_signal`). */
  async answerSignal(ans: SignalAnswer): Promise<Receipt> {
    this.prune();
    const row = this.readRow(ans.id);
    if (!row || row.signal.verb !== "ask") return { ok: false, error: "No longer waiting, so nothing was sent." };
    if (this.hidden(row.signal)) return { ok: false, error: ORG_REFUSAL };
    if (row.signal.id !== ans.questionId) return { ok: false, error: "That question is no longer open." };
    if (row.answer || row.signal.state === "answered") return { ok: false, error: "Already answered." };
    if (row.signal.state === "cancelled" || row.signal.state === "expired" || this.now() > row.expiresMs) {
      return { ok: false, error: "No longer waiting, so nothing was sent." };
    }

    // Validate & resolve choice label by opaque index when provided.
    let finalAnswer = ans.answer;
    if (ans.choiceIndex !== undefined) {
      if (!Number.isInteger(ans.choiceIndex) || !row.signal.choices || ans.choiceIndex < 0 || ans.choiceIndex >= row.signal.choices.length) {
        return { ok: false, error: "Invalid choice index for this question." };
      }
      finalAnswer = row.signal.choices[ans.choiceIndex]!;
    }
    const stored: SignalAnswer = { ...ans, answer: finalAnswer };

    if (ans.by === "cancel") {
      row.signal.state = "cancelled";
      this.db.prepare("UPDATE signals SET payload = ?, answer = ? WHERE id = ? AND device = ?")
        .run(JSON.stringify(row.signal), JSON.stringify(stored), row.id, this.device);
      this.bump();
      this.notifyWaiters(row.id, { event: "cancelled", id: row.id, note: "Cancelled from phone." }, true);
      return { ok: true };
    }

    const wasHandedOff = row.signal.state === "handed_off";
    const hasLiveWaiter = (this.waiters.get(row.id)?.size ?? 0) > 0;

    if (hasLiveWaiter) {
      row.signal.state = "answered";
      this.db.prepare("UPDATE signals SET payload = ?, answer = ? WHERE id = ? AND device = ?")
        .run(JSON.stringify(row.signal), JSON.stringify(stored), row.id, this.device);
      this.bump();
      this.notifyWaiters(row.id, { event: "answered", id: row.id, answer: finalAnswer, choiceIndex: ans.choiceIndex, by: ans.by }, true);
      return { ok: true };
    }

    // Handed-off or steerable thread with no live socket: deliver FIRST and commit terminal "answered" state ONLY on success.
    if ((wasHandedOff || row.signal.steerable) && row.signal.threadId && this.deps.deliverToThread) {
      const receipt = await this.deps.deliverToThread(row.signal.threadId, row.id, finalAnswer);
      if (!receipt.ok) return receipt;
      row.signal.state = "answered";
      this.db.prepare("UPDATE signals SET payload = ?, answer = ? WHERE id = ? AND device = ?")
        .run(JSON.stringify(row.signal), JSON.stringify(stored), row.id, this.device);
      this.bump();
      return receipt;
    }

    // Async standalone script (will collect via `10and2 wait <id>`).
    row.signal.state = "answered";
    this.db.prepare("UPDATE signals SET payload = ?, answer = ? WHERE id = ? AND device = ?")
      .run(JSON.stringify(row.signal), JSON.stringify(stored), row.id, this.device);
    this.bump();
    return { ok: true };
  }
}

// --- Local IPC client (used by `10and2 ask|tell|done|wait|cancel` and `10and2 mcp`) ---

export type ClientResult = { exitCode: number; stdout: string; stderr?: string; json?: Record<string, unknown> };

/** Sends one IPC request to the running connector daemon and collects events until completion. */
export async function callSignalsIpc(req: IpcRequest, opts: { json?: boolean; socketPath?: string; pipeSecret?: string | null } = {}): Promise<ClientResult> {
  const target = opts.socketPath ? { path: opts.socketPath, secret: opts.pipeSecret ?? null } : cliSocket();
  if (!target) {
    const err = "10 & 2 isn't running on this computer. Run `10and2 status` to check.";
    return { exitCode: 5, stdout: opts.json ? JSON.stringify({ ok: false, error: err }) : "", stderr: opts.json ? undefined : err };
  }

  return await new Promise<ClientResult>((resolve) => {
    const sock = createConnection(target.path);
    let buf = "";
    let acceptedId = "";
    let ownerToken = "";
    let lastAck: SignalAck | null = null;
    let settled = false;
    const finish = (r: ClientResult) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };

    sock.setEncoding("utf8");
    let awaitingProof = Boolean(target.secret);
    const nonce = target.secret ? randomHex() : "";
    sock.once("error", () => {
      const err = "10 & 2 isn't running on this computer. Start it with `10and2 run` or `10and2 autostart on`.";
      finish({ exitCode: 5, stdout: opts.json ? JSON.stringify({ ok: false, error: err }) : "", stderr: opts.json ? undefined : err });
    });
    sock.once("connect", () => {
      if (target.secret) {
        // Windows mutual auth: verify server proves `secret` on our nonce BEFORE sending request or session secret.
        sock.write(JSON.stringify({ nonce }) + "\n");
      } else {
        sock.write(JSON.stringify(req) + "\n");
      }
    });

    const handleLine = (line: string) => {
      if (awaitingProof) {
        awaitingProof = false;
        if (!proves(line, target.secret!, nonce)) {
          const err = "IPC authentication failed: server did not prove pipe secret.";
          finish({ exitCode: 5, stdout: opts.json ? JSON.stringify({ ok: false, error: err }) : "", stderr: opts.json ? undefined : err });
          return;
        }
        const payload: IpcRequest = { ...req, pipeSecret: target.secret! };
        sock.write(JSON.stringify(payload) + "\n");
        return;
      }
      let ev: IpcEvent;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.event === "error") {
        finish({ exitCode: ev.code, stdout: opts.json ? JSON.stringify({ ok: false, error: ev.error }) : "", stderr: opts.json ? undefined : ev.error });
        return;
      }
      if (ev.event === "accepted") {
        acceptedId = ev.id;
        ownerToken = ev.ownerToken;
        if (ev.status === "queued_local" && req.op === "submit" && (req.verb !== "ask" || req.async)) {
          const requireFailed = Boolean(req.requireCall);
          const obj = { id: ev.id, status: "queued_local", rang: false, ...(req.verb === "ask" ? { ownerToken: ev.ownerToken } : {}) };
          const textOut = req.verb === "ask" && req.async
            ? `Queued locally (${ev.id}). Owner token: ${ev.ownerToken}`
            : `Queued locally (${ev.id}).`;
          finish({ exitCode: requireFailed ? 6 : 0, stdout: opts.json ? JSON.stringify(obj) : textOut, json: obj });
        }
        return;
      }
      if (ev.event === "ack") {
        lastAck = ev.ack;
        if (req.op === "submit" && req.verb === "ask" && !req.async) {
          // Blocking ask: print downgrade note to stderr immediately; exit 6 right away only if --require-call was requested.
          if (req.requireCall && !ev.ack.rang) {
            const obj = { id: ev.ack.id, status: ev.ack.status, channel: ev.ack.channel, rang: false, downgraded: true, ...(ev.ack.reason ? { reason: ev.ack.reason } : {}), ...(ev.ack.note ? { note: ev.ack.note } : {}) };
            finish({ exitCode: 6, stdout: opts.json ? JSON.stringify(obj) : "", stderr: opts.json ? undefined : (ev.ack.note ?? "Could not ring."), json: obj });
            return;
          }
          if (ev.ack.downgraded && ev.ack.note) process.stderr.write(`${ev.ack.note}\n`);
          return;
        }
        const requireFailed = req.op === "submit" && req.requireCall && !ev.ack.rang;
        const obj = {
          id: ev.ack.id,
          status: ev.ack.status,
          channel: ev.ack.channel,
          ...(ev.ack.quiet !== undefined ? { quiet: ev.ack.quiet } : {}),
          rang: ev.ack.rang,
          ...(ev.ack.downgraded ? { downgraded: true } : {}),
          ...(ev.ack.reason ? { reason: ev.ack.reason } : {}),
          ...(ev.ack.note ? { note: ev.ack.note } : {}),
          ...(req.op === "submit" && req.verb === "ask" && req.async ? { ownerToken } : {}),
        };
        const textOut = req.op === "submit" && req.verb === "ask" && req.async
          ? `${ev.ack.id} (token: ${ownerToken})${ev.ack.note ? ` — ${ev.ack.note}` : ""}`
          : (ev.ack.note ?? `${ev.ack.channel} (${ev.ack.id})`);
        finish({
          exitCode: requireFailed ? 6 : 0,
          stdout: opts.json ? JSON.stringify(obj) : textOut,
          stderr: !opts.json && ev.ack.downgraded && ev.ack.note ? ev.ack.note : undefined,
          json: obj,
        });
        return;
      }
      if (ev.event === "answered") {
        const confirmNo = req.op === "submit" && req.confirm && (ev.choiceIndex !== undefined ? ev.choiceIndex === 1 : ev.answer.toLowerCase() === "no");
        const obj = { id: ev.id, status: "answered", answer: ev.answer, ...(ev.choiceIndex !== undefined ? { choiceIndex: ev.choiceIndex } : {}), by: ev.by, ...(lastAck?.reason ? { reason: lastAck.reason, rang: lastAck.rang } : {}) };
        finish({
          exitCode: confirmNo ? 1 : 0,
          stdout: opts.json ? JSON.stringify(obj) : ev.answer,
          stderr: confirmNo && !opts.json ? "The user said no from their phone." : undefined,
          json: obj,
        });
        return;
      }
      if (ev.event === "handed_off") {
        const obj = { id: ev.id, status: "pending", delivery: "thread", note: ev.note, ...(lastAck ? { channel: lastAck.channel, rang: lastAck.rang, ...(lastAck.reason ? { reason: lastAck.reason } : {}) } : {}) };
        finish({ exitCode: 0, stdout: opts.json ? JSON.stringify(obj) : "", stderr: opts.json ? undefined : ev.note, json: obj });
        return;
      }
      if (ev.event === "cancelled") {
        const obj = { id: ev.id, status: "cancelled", note: ev.note };
        finish({ exitCode: req.op === "cancel" ? 0 : 1, stdout: opts.json ? JSON.stringify(obj) : "", stderr: opts.json ? undefined : ev.note, json: obj });
        return;
      }
      if (ev.event === "timeout") {
        if (req.op === "submit" && req.verb !== "ask") {
          const requireFailed = Boolean(req.requireCall);
          const obj = { id: acceptedId, status: "queued_local", rang: false, note: "Accepted locally; brain acknowledgment timed out." };
          finish({ exitCode: requireFailed ? 6 : 0, stdout: opts.json ? JSON.stringify(obj) : obj.note, json: obj });
          return;
        }
        const obj = { id: ev.id || acceptedId, status: "timed_out" };
        finish({ exitCode: 124, stdout: opts.json ? JSON.stringify(obj) : "", stderr: opts.json ? undefined : "Timed out waiting for an answer.", json: obj });
      }
    };

    sock.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handleLine(line);
      }
    });
    sock.once("close", () => {
      if (settled) return;
      if (acceptedId && req.op === "submit" && (req.verb !== "ask" || req.async)) {
        const obj = { id: acceptedId, status: "queued_local", ...(req.verb === "ask" ? { ownerToken } : {}) };
        finish({ exitCode: 0, stdout: opts.json ? JSON.stringify(obj) : `Queued locally (${acceptedId}).`, json: obj });
      } else {
        finish({ exitCode: 5, stdout: opts.json ? JSON.stringify({ ok: false, error: "Connection to 10 & 2 closed unexpectedly." }) : "", stderr: opts.json ? undefined : "Connection to 10 & 2 closed unexpectedly." });
      }
    });
  });
}

/** Concise agent instructions printed by `10and2 instructions`. */
export const AGENT_INSTRUCTIONS = `## Reaching the user (10 & 2)
The user may be driving. Reach them only when it changes what happens next.
- Truly blocked on a human choice: \`10and2 ask "<question>" --choice "A" --choice "B"\`
- Finished multi-step work: \`10and2 done "<one line they'd want to hear>"\` (use \`--yours "<what only they can do>"\` or \`--held "<why not pushed>"\`)
- Minor milestone: \`10and2 tell "<one line>"\` (never rings)
- Add \`--call\` only when a live voice check-in is genuinely warranted and permitted by the user's Ring Me Back rules.
- Never include passwords, API keys, or private keys. Never retry when a call downgrades to a quiet notification.`;

/** Thin host-launched stdio MCP server forwarding `ask_user`, `tell_user`, `mark_done` to `cli.sock`. */
export async function runMcpServer(opts: { socketPath?: string; pipeSecret?: string | null } = {}): Promise<void> {
  const TOOLS = [
    {
      name: "ask_user",
      description: "Ask the user a question via 10 & 2 (lock screen quick answers or voice).",
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string", maxLength: SIGNAL_QUESTION_MAX },
          choices: { type: "array", items: { type: "string", maxLength: SIGNAL_CHOICE_MAX }, maxItems: SIGNAL_CHOICES_MAX },
          confirm: { type: "boolean" },
          call: { type: "boolean" },
          async: { type: "boolean" },
          key: { type: "string" },
          source: { type: "string" },
        },
        required: ["question"],
      },
    },
    {
      name: "tell_user",
      description: "Send a one-line status update via 10 & 2 (never rings).",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", maxLength: SIGNAL_HEADLINE_MAX }, key: { type: "string" }, source: { type: "string" } },
        required: ["text"],
      },
    },
    {
      name: "mark_done",
      description: "Declare multi-step work complete via 10 & 2 (`10and2 done`).",
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string", maxLength: SIGNAL_HEADLINE_MAX },
          yours: { type: "string", maxLength: SIGNAL_HEADLINE_MAX },
          held: { type: "string", maxLength: SIGNAL_HEADLINE_MAX },
          read: { type: "string" },
          call: { type: "boolean" },
          key: { type: "string" },
          source: { type: "string" },
        },
        required: ["summary"],
      },
    },
  ];

  const write = (msg: object) => process.stdout.write(JSON.stringify(msg) + "\n");
  let buf = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === "initialize") {
        write({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "10and2-cli", version: "1" } } });
      } else if (m.method === "ping") {
        write({ jsonrpc: "2.0", id: m.id, result: {} });
      } else if (m.method === "tools/list") {
        write({ jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } });
      } else if (m.method === "tools/call") {
        const name = m.params?.name;
        const a = m.params?.arguments ?? {};
        const env = { envThread: process.env.TENANDTWO_THREAD, envSecret: process.env.TENANDTWO_SESSION_SECRET, t3ThreadId: process.env.T3CODE_THREAD_ID, callerPid: process.ppid };
        let req: SubmitRequest | null = null;
        if (name === "ask_user") req = { op: "submit", verb: "ask", text: String(a.question ?? ""), choices: Array.isArray(a.choices) ? a.choices.map(String) : undefined, confirm: !!a.confirm, wantsCall: !!a.call, async: !!a.async, key: a.key ? String(a.key) : undefined, source: a.source ? String(a.source) : undefined, ...env };
        else if (name === "tell_user") req = { op: "submit", verb: "tell", text: String(a.text ?? ""), key: a.key ? String(a.key) : undefined, source: a.source ? String(a.source) : undefined, ...env };
        else if (name === "mark_done") req = { op: "submit", verb: "done", text: String(a.summary ?? ""), yours: a.yours ? String(a.yours) : undefined, held: a.held ? String(a.held) : undefined, readPath: a.read ? String(a.read) : undefined, wantsCall: !!a.call, key: a.key ? String(a.key) : undefined, source: a.source ? String(a.source) : undefined, ...env };
        if (!req) {
          write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Unknown tool ${name}` } });
          continue;
        }
        // Run tool call concurrently so a blocking `ask_user` doesn't block `ping` or parallel tool calls.
        const reqId = m.id;
        void callSignalsIpc(req, { json: true, ...opts }).then((r) => {
          write({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text: r.stdout || r.stderr || "" }], ...(r.json ? { structuredContent: r.json } : {}), isError: r.exitCode !== 0 } });
        });
      } else {
        write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `${m.method} not supported` } });
      }
    }
  }
}
