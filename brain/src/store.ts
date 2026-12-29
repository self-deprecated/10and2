// Everything that must outlive a voice session lives here: conversation transcripts, proposals,
// the operation ledger, classification cache and session billing.
// `node:sqlite` is only opened for a path (Lattice); in Workers it is an inert stub, and the brain's Durable Object passes
// its own SQLite instead.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { nodeSql, type SqlDb } from "./sql.ts";
import type { LaterCard } from "./later-lines.ts";
import { readReplyPrompt, type Attachment, type FirstAsk, type ItemStatus, type LaunchProfile, type ReplyPrompt, type ReplyRef } from "./adapter.ts";
import { askText, cleanPurpose } from "./purposes.ts";
import type { Segment } from "./reading.ts";
import type { Wait } from "./waits.ts";
import type { Delivery, ReachOut } from "./reach.ts";
import { isNotify, type ThreadNotify } from "./follow.ts";
import { reasonText, type EndReason } from "./voice/endReason.ts";
import type { CostRow } from "./spend.ts";
import { parseBatch, type DictateBatch } from "./dictate-items.ts";
import { markCardTold, parseDecisionWalk, type DecisionWalk, type MemberSnap } from "./decisions.ts";
import type { CallLanguage } from "./voice/language.ts";
import { fromLegacyRundown, markChunkTold, markTold, parseReplyWalk, parseWalk, WALK_KEPT_MS, type ReplyWalk, type Walk } from "./walk.ts";
export type { Walk, WalkScope } from "./walk.ts";
import { cleanTodoNote, cleanTodoProject, cleanTodoQuote, cleanTodoTitle, newTodoChangeId, newTodoId, parseTodoKind, TODO_DELETED_KEPT_MS, type TodoChange, type TodoChangeAction, type TodoDoneVia, type TodoItem, type TodoKind } from "./todos.ts";
export type { TodoChange, TodoChangeAction, TodoDoneVia, TodoItem, TodoKind } from "./todos.ts";

/** Deep audit threads 10 & 2 started, and the threads each was given (`Store.noteAudit`). */
const AUDITS_KEY = "audit_threads_v1";
const AUDIT_KEPT_MS = 30 * 86_400_000;
const AUDITS_MAX = 50;

/** A `dictate_batches` row as a batch: only one that reads as one (`parseBatch`) under its own id and conversation, never another's. */
function batchRow(r: { id: string; conversation_id?: string | null; batch: string }): DictateBatch | null {
  const b = parseBatch(r.batch);
  if (!b || b.id !== r.id) return null;
  if ("conversation_id" in r && (b.conversationId ?? null) !== (r.conversation_id ?? null)) return null;
  return b;
}

/** How long a batch of dictated threads (dictate-split.ts) is kept untouched. */
export const DICTATE_BATCH_KEPT_MS = 14 * 86_400_000;

/** How long a reading (a reply's prepared text, a dictated readback) is kept: on Lattice and in the cloud alike. */
export const READINGS_KEPT_MS = 30 * 86_400_000;

export type Card = {
  itemId: string;
  contentKey: string;
  state: CardState;
  summary: string;
  ask: string | null;
  suggested: "none" | "follow_up" | "settle" | "snooze" | "archive";
  /** Up to three short answers to `ask` the user can tap, in their own voice ("Now", "Tonight at 2"); none when the
   * question is open, or there's no question. A tap makes a draft: nothing is sent by it. */
  answers?: string[];
  classifiedAt: string;
  /** The reply the card was read from, if the system says which. */
  reply?: CardReply | null;
  /** How its thread stood when the card was made, and whether its work system held a prompt open: the card may tell that
   * prompt, in its summary alone too. Null on a card from before this was kept (25 December), until its thread is read. */
  madeOf?: { status: ItemStatus; held: boolean } | null;
};
/** A reply, and the item's `updatedAt` when it was read: what marking it read in the system sends (`markRead`). */
export type CardReply = ReplyRef & { watermark: string };
export type CardState = "needs_decision" | "ready_to_apply" | "blocked" | "running" | "done_unreviewed" | "stale";

/**
 * The conversation every change made by a tap on the phone is kept under (`Proposals.tap`): never a real one (those ids
 * are at least 8 characters), so taps stay out of every conversation's changes, and the timeline finds them all here.
 */
export const TAP = "tap";

/** `scheduled` (stage 4b): a send or a start set up for later, agreed to; its rule (later.ts) holds it from then. */
export type ProposalState = "proposed" | "executing" | "executed" | "partial" | "failed" | "unknown" | "cancelled" | "expired" | "scheduled";
/** Voice targets keep the underlying title as well as the handle and project the user heard. A handle can
 * include a generated suffix, so a live rename can't be checked against the handle alone. */
export type ProposalTarget = {
  itemId: string; handle: string; group?: string; parentId?: string; title?: string; machine?: string;
  /** A schedule can have several recipients. Each keeps its own question from before the readback. */
  replyPrompt?: ReplyPrompt;
};
/** The kv key's start of the claim one write from a reply's notification takes (proposals.ts `wroteClaim`). */
export const WROTE_CLAIM = "wrote:";

/** How a send was agreed to (the Timeline's "how each send was approved"; Fable's 4-F and 4-K). */
export type Approved = "voice" | "tap" | "faceid" | "lock_screen";

export type Proposal = {
  id: string;
  conversationId: string;
  action: string;
  targets: ProposalTarget[];
  /**
   * `draftId`: a reply the user dictated on the phone (drafts.ts), sent as `message`. A `start_work` has no targets: it
   * starts `title` in place `placeId` (said `place`) with `profile`, on `model` when one was chosen (its id, sent as is
   * on every try, and its name, with the provider the readback says with it, if any; `said`: the user named it, rather
   * than Settings), and once started, `itemId` is its new thread. `keptId`: a reply kept for later, sent by this.
   * `confirm`: how the user must agree to it (proposals.ts `Level`); none (a proposal made before levels): the readback
   * heard, then a yes.
   */
  fields: { message?: string; until?: string; /** Read back in this language (voice/language.ts), and its yes checked in it; none, English. */ language?: CallLanguage; /** The zone `until` was read in (stage 3.8): its lines say it there. */ tz?: string; draftId?: string; /** A Point by Point walkthrough whose bundled answers this sends (deleted once sent). */ walkId?: string; placeId?: string; place?: string; title?: string; profile?: LaunchProfile; model?: { id: string; name: string; said: boolean; provider?: string; /** The user named its provider. */ named?: boolean }; itemId?: string; target?: string; keptId?: string; /** Drafts' Send of several kept replies as one message (`/api/reply` with `parts`): each, claimed in its dictated batch before it goes (`claimBatchItem`). */ keptIds?: string[]; /** A tap on a question's own option (a notification's button): sent only while the thread asks it. */ questionId?: string; confirm?: "none" | "yes" | "readback" | "tap"; /** Carried out by the brain on the user's spoken yes (`VoiceSession.yesHeard`). */ heardYes?: boolean; /** When `yesHeard` began carrying out the proposal (ms). */ heardYesAt?: number; /** The user's first answer to its readback was a yes or a keep (`VoiceSession.answered`). */ answered?: boolean; /** Stage 4b: set up for later, due then (ms), its readback's time read in `tz`. */ at?: number; /** Its card in Call mode (later-lines.ts `LaterCard`). */ card?: LaterCard; /** Commands that wait: a message for a thread holding a command, which stops it (its readback said so). */ held?: { matched: string; questionId: string }; /** Fable's 4-K: a write from a reply's notification (a quick reply, Reply…), the reach-out of the reply it answers: sent only while that reply is still the thread's latest. */ afterReply?: string; /** How the user agreed to a send (the Timeline's "how each send was approved"): a spoken yes, Send tapped, Face ID, or from a notification on the lock screen. */ approved?: Approved; /** Sent from a notification (`via: lock_screen`): an answer's button, a quick reply, Reply…, Send now. */ noted?: true; /** Not sent because its computer was offline (carryOut's refusal). */ offline?: true;
    /** The caller's turn used by the last attempt. A second handoff cannot reuse that same yes. */
    attemptTurn?: number;
    /** End of the speech the caller answered, so a retry checks the next question. */
    attemptFrom?: number;
    /** Cancelling a retry cannot tell us whether the original send arrived. */
    retryStopped?: true;
    /** A free-form reply's original work-system prompt, separate from a notification button or CLI answer. */
    replyPrompt?: ReplyPrompt;
    /** A suggested answer tapped on the phone, even to a question inferred from a reply. */
    questionKey?: string;
    /** From a Decision Deck (decisions.ts): each thread as it was when decided; one that moved since is left alone at the yes or tap too. */
    guard?: Record<string, MemberSnap>;
    /** The Decision Deck whose commit this step is (voice/deck.ts): its pending step settles when this is carried out. */
    deckWalkId?: string;
    /** A deep audit thread's start (triage.ts `deepAuditPrompt`): the threads it's given, kept once it starts (`Store.noteAudit`). */
    audit?: { threadIds: string[]; scope: string };
    /** The files that go with a tapped send: names and sizes, never their bytes (docs/launch/attachments.md). */
    attachments?: Attachment[];
    /** A To do item being handed to a thread (`propose.todo` / `POST /api/reply { todoId }`): auto-ticked once sent. */
    todoId?: string;
    /**
     * 4-J, a chain: the thread its first step waits for (its run at the readback, past which a clean finish is the
     * trigger), the time it mustn't go before, the steps after the first, its tail ("and call me when that's done") and
     * how long it watches.
     */
    chain?: { after: ProposalTarget & { lastRunAt: string | null }; notBefore?: number; next: (ProposalTarget & { message: string })[]; tail: "call" | "notify" | "kept" | null; watchMs: number } };
  readback: string;
  /**
   * What the user must have heard: for each group, at least `need` of its words, spoken after `from`; or, with `head`,
   * the readback's action and names word for word, then perhaps `where` (the project), then each of `clauses` (a new
   * thread's profile and model) unless it's optional, followed by `next` (or a clause break when null), with "the thread
   * called" allowed before the name where `named` says it starts. See `saysHead`.
   */
  mustHear: { words: string[]; need: number; from: number; head?: string[]; named?: number; where?: string[]; clauses?: { words: string[]; optional: boolean }[]; next?: string | string[] | null; message?: string; sequence?: string[]; said?: string }[];
  /** Offset into the conversation's assistant transcript when this proposal was made. */
  createdFrom: number;
  expiresAt: number;
  state: ProposalState;
  createdAt: number;
  result: string | null;
};

/**
 * Which of a thread's summaries the user has heard: its reply that finished at `replyAt` (ms; 0 for none), or for a
 * thread with no reply yet, the card read from `contentKey`. A later reply makes it news again.
 */
export type Briefed = { replyAt: number; contentKey: string | null };

/** What the user has heard from a thread: the reply from the run that finished at `runAt`, and question `question`. */
export type Seen = { runAt: number; question: string | null };

export type ConversationSummary = { id: string; startedAt: number; lastActive: number; title: string; turns: number; changes: number };

export type OperationState = "running" | "done" | "failed" | "unknown";

export type LoopHandoff = {
  itemId?: string;
  handle?: string;
  playback: "read" | "point_by_point" | "talk";
  skillPlayback?: "read" | "point_by_point" | "talk";
  longFallback?: "read" | "point_by_point" | "talk";
  longParagraphs?: number;
  timeoutMinutes?: number;
  skillId?: string;
  afterInput?: "confirm" | "auto_send" | "draft";
};

/**
 * What a conversation hung up to hand the phone (`/api/wait`): a thread's name, and which reply to read out
 * (`read_aloud`), which thread to dictate a reply to (`dictate`), or Hold (`hold`), optionally in a Walkie-Talkie `loop`.
 */
export type Handoff =
  | { handle: string; reply: { itemId: string; messageId: string }; loop?: LoopHandoff }
  /** `gishgallop`: several threads dictated at once, split by the brain once they're back (dictate-split.ts). */
  | { handle: string; dictate: { itemId: string; gishgallop?: true; /** The phone works out where it goes (Dictate, docs/launch/dictate-split.md); an older one does as `itemId` says. */ route?: true }; loop?: LoopHandoff }
  /** The session reached its cap: the phone carries the call on in a new one, at once. */
  | { handle: string; rollover: true }
  /** Hold: the phone listens for the wake word to come back, calling back if a wait started after it is ready. */
  | { handle: string; hold: true; loop?: LoopHandoff };

/**
 * A reply kept for later in a call (`keep`), unsent: what the phone's Drafts lists, until it's sent or discarded.
 * `threadName` and `project` as they were when it was kept. `note`: a dictated reply's first line, saying it was
 * dictated, which goes before `text` when it's sent. `draftId`: the phone's draft it was, if it was dictated.
 */
export type KeptReply = {
  id: string; threadId: string; threadName: string; project: string; text: string; note: string | null; draftId: string | null; conversationId: string; keptAt: number;
  /** `faceid`: a send at Face ID every time (Privacy) not tapped in its call, kept so it isn't lost (engine.md §11, 2a item 12). */
  waiting?: "faceid";
  /** A deep audit's start kept for Face ID (docs/launch/decisions.md): started read-only, and noted as an audit of these threads. */
  audit?: { threadIds: string[]; scope: string };
  /** A Decision Deck's answer to one open question, kept for Face ID: sent only while the thread still asks it. */
  questionId?: string;
  /** A free-form reply can be edited. It still goes only to the same prompt, or none if there was none. */
  replyPrompt?: ReplyPrompt;
  /** The question displayed when the user chose a suggested answer. */
  questionKey?: string;
  /** A Decision Deck's thread as it was decided on: one that moved since is left alone when it's sent. */
  guard?: MemberSnap;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cards (
  item_id TEXT PRIMARY KEY, content_key TEXT NOT NULL, state TEXT NOT NULL,
  summary TEXT NOT NULL, ask TEXT, suggested TEXT NOT NULL, classified_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS turns_by_conversation ON turns (conversation_id, id);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, action TEXT NOT NULL, targets TEXT NOT NULL, fields TEXT NOT NULL,
  readback TEXT NOT NULL, must_hear TEXT NOT NULL, created_from INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, result TEXT);
CREATE TABLE IF NOT EXISTS operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id TEXT NOT NULL, item_id TEXT NOT NULL, action TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL, error TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS stars (item_id TEXT PRIMARY KEY, at INTEGER NOT NULL, seen_run_at INTEGER NOT NULL, seen_question TEXT);
CREATE TABLE IF NOT EXISTS heard (
  conversation_id TEXT NOT NULL, item_id TEXT NOT NULL, run_at INTEGER NOT NULL, question TEXT, at INTEGER NOT NULL, PRIMARY KEY (conversation_id, item_id));
CREATE TABLE IF NOT EXISTS briefed (item_id TEXT PRIMARY KEY, reply_at INTEGER NOT NULL, content_key TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS aliases (conversation_id TEXT NOT NULL, name TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (conversation_id, name));
CREATE TABLE IF NOT EXISTS walks (id TEXT PRIMARY KEY, walk TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  billed_seconds REAL, end_reason TEXT, closed_at INTEGER, hangup_failed_at INTEGER,
  fast INTEGER NOT NULL DEFAULT 0, answers INTEGER NOT NULL DEFAULT 0, resume TEXT);
CREATE TABLE IF NOT EXISTS waits (conversation_id TEXT PRIMARY KEY, wait TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS untold (conversation_id TEXT PRIMARY KEY, at INTEGER NOT NULL, replies TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reads (
  item_id TEXT PRIMARY KEY, run_id TEXT, message_id TEXT NOT NULL, reply_at TEXT NOT NULL, watermark TEXT NOT NULL,
  read_at INTEGER NOT NULL, visit_pending INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS handoffs (conversation_id TEXT PRIMARY KEY, handoff TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS call_used (
  conversation_id TEXT NOT NULL, call_id TEXT NOT NULL, seconds INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (conversation_id, call_id));
CREATE TABLE IF NOT EXISTS readings (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, message_id TEXT NOT NULL, style TEXT NOT NULL, segments TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kept (
  id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, thread_name TEXT NOT NULL, project TEXT NOT NULL, text TEXT NOT NULL, note TEXT,
  draft_id TEXT UNIQUE, conversation_id TEXT NOT NULL, kept_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS costs (
  ref TEXT PRIMARY KEY, day TEXT NOT NULL, op TEXT NOT NULL, model TEXT NOT NULL, tier TEXT NOT NULL, own INTEGER NOT NULL,
  requests INTEGER NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL, seconds REAL NOT NULL, chars INTEGER NOT NULL, retries INTEGER NOT NULL, usd REAL NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS costs_by_day ON costs (day);
CREATE TABLE IF NOT EXISTS kept_waiting (id TEXT PRIMARY KEY, waiting TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kept_bound (id TEXT PRIMARY KEY, bound TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS observations (item_id TEXT PRIMARY KEY, obs TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, rule TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS thread_notify (item_id TEXT PRIMARY KEY, notify TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reach_outs (key TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, keep_until INTEGER NOT NULL, reach TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  key TEXT NOT NULL, channel TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, accepted_at INTEGER, missed_at INTEGER, callback TEXT,
  PRIMARY KEY (key, channel));
CREATE TABLE IF NOT EXISTS purposes (
  item_id TEXT PRIMARY KEY, first_ask TEXT, first_ask_at INTEGER, complete INTEGER NOT NULL DEFAULT 0, started_at INTEGER,
  purpose TEXT, about TEXT, made_by TEXT, made_at INTEGER, tried_at INTEGER, tried_run TEXT, missing_at INTEGER);
CREATE TABLE IF NOT EXISTS dictate_batches (
  id TEXT PRIMARY KEY, conversation_id TEXT, batch TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS todos (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL DEFAULT 'task',
  title TEXT NOT NULL, note TEXT, done INTEGER NOT NULL DEFAULT 0, done_at INTEGER, done_via TEXT, sent_to TEXT,
  deleted_at INTEGER, thread_id TEXT, thread_name TEXT, project TEXT, call_id TEXT, call_at INTEGER, quote TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS todos_by_updated ON todos (updated_at DESC);
CREATE TABLE IF NOT EXISTS todo_changes (
  id TEXT PRIMARY KEY, todo_id TEXT NOT NULL, conversation_id TEXT, action TEXT NOT NULL,
  title TEXT NOT NULL, kind TEXT NOT NULL, thread_id TEXT, thread_name TEXT,
  before_json TEXT, after_json TEXT, request_key TEXT UNIQUE, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS todo_changes_by_conv ON todo_changes (conversation_id, at ASC);
CREATE INDEX IF NOT EXISTS proposals_by_conversation ON proposals (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS operations_by_proposal ON operations (proposal_id, at);
CREATE INDEX IF NOT EXISTS sessions_by_conversation ON sessions (conversation_id, started_at);
CREATE INDEX IF NOT EXISTS heard_by_item ON heard (item_id, run_at);
`;

/** How long what's kept for a thread's purpose outlasts the thread on the list (`Store.forgetPurposes`). */
export const PURPOSE_KEPT_MS = 7 * 24 * 3600_000;

/**
 * Why a thread was started (purposes.ts), as the brain keeps it. `firstAsk`: the user's first message, masked, without
 * the line saying it was dictated, at most about 8000 characters (its start and end); `firstAskAt` when it was sent
 * (ms); `complete` false when the work system read only a recent window, so it's the oldest message that window had.
 * `startedAt`: when the brain started the thread itself (ms). `purpose`: one short line ("Getting the App Store
 * screenshots to show the new look"); `about`: a few sentences more, none when the user set the purpose; `by` who wrote
 * them: the model, or the user, whose words are never written over by the model. A thread with none yet may have a row
 * with only when a background pass last tried it (`purposeTries`).
 */
export type ThreadPurpose = {
  itemId: string; firstAsk: string | null; firstAskAt: number | null; complete: boolean; startedAt: number | null;
  purpose: string | null; about: string | null; by: "model" | "user" | null; madeAt: number | null;
};

/** One day's spend on one operation, on Driver's key or the account's own (`own`). */
export type CostDay = { day: string; op: string; own: boolean; usd: number; requests: number; seconds: number };

/** The rules, reach-outs and deliveries as `Store.asOne` first read them, `by`: each fact's deliveries. */
type Shared = { rules?: { id: string; rule: string }[]; reachOuts?: ReachOut[]; deliveries?: Delivery[]; by?: Map<string, Delivery[]> };
const WRITES_SHARED = /^(?!\s*SELECT\b)[^]*\b(rules|reach_outs|deliveries)\b/i;

export class Store {
  readonly db: SqlDb;
  /** Set only while `asOne` runs, until it's misused (`unshare`); `asking`: how many are running, one in another. */
  private shared: Shared | null = null;
  private asking = 0;
  private misuseSaid = false;
  private misuseLog: (m: string) => void = () => {};

  /** A file (or `:memory:`) opened with `node:sqlite`, or a database already open (a Durable Object's). */
  constructor(path: string | SqlDb) {
    if (typeof path === "string" && path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = typeof path === "string" ? nodeSql(new DatabaseSync(path)) : path;
    // Every statement, the store's own and any other through `db`, so no write can leave `asOne` with old rows.
    const checked = (sql: string) => {
      if (this.shared && WRITES_SHARED.test(sql)) this.unshare(`a write (${sql.slice(0, 60)})`);
      return sql;
    };
    this.db = { ...db, exec: (sql) => db.exec(checked(sql)), prepare: (sql) => db.prepare(checked(sql)) };
    if (typeof path === "string") this.db.exec("PRAGMA journal_mode = WAL;");
    // Before the first release the proposals table changed shape; proposals are short-lived, so drop it.
    const cols = (this.db.prepare("PRAGMA table_info(proposals)").all() as any[]).map((c) => c.name);
    if (cols.length && !cols.includes("created_from")) this.db.exec("DROP TABLE proposals");
    // Cards used to carry a model-invented name; threads are now named by their titles. Cards are a cache: drop them.
    const cardCols = (this.db.prepare("PRAGMA table_info(cards)").all() as any[]).map((c) => c.name);
    if (cardCols.includes("handle")) {
      // The opener was written from those cards and names threads the new briefing may leave out.
      this.db.exec("DROP TABLE cards");
      if (this.db.prepare("SELECT name FROM sqlite_master WHERE name = 'kv'").get()) this.db.exec("DELETE FROM kv WHERE key = 'opener'");
    }
    // Hand-offs used to hold the prepared readings; now they say which reply, and the phone asks for its reading. They
    // last an hour at most: drop the old ones.
    if ((this.db.prepare("PRAGMA table_info(handoffs)").all() as any[]).some((c) => c.name === "readings")) this.db.exec("DROP TABLE handoffs");
    // Memory's notes, which the `remember` tool saved, were taken out on 9 December: nothing reads them, so they go.
    this.db.exec("DROP TABLE IF EXISTS memory");
    this.db.exec(SCHEMA);
    if (!(this.db.prepare("PRAGMA table_info(cards)").all() as any[]).some((c) => c.name === "reply")) this.db.exec("ALTER TABLE cards ADD COLUMN reply TEXT");
    // The answers a card offers to tap (the look, 12 November): a card read before has none until its thread reports again.
    if (!(this.db.prepare("PRAGMA table_info(cards)").all() as any[]).some((c) => c.name === "answers")) this.db.exec("ALTER TABLE cards ADD COLUMN answers TEXT");
    if (!(this.db.prepare("PRAGMA table_info(cards)").all() as any[]).some((c) => c.name === "made_of")) this.db.exec("ALTER TABLE cards ADD COLUMN made_of TEXT");
    // Sessions used to count as over once the brain stopped using them. Now one is over only when OpenAI says so
    // (`closed_at`); a session that reported its billed seconds got OpenAI's session.closed, so that counts.
    const sessionCols = (this.db.prepare("PRAGMA table_info(sessions)").all() as any[]).map((c) => c.name);
    if (!sessionCols.includes("closed_at")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN closed_at INTEGER; ALTER TABLE sessions ADD COLUMN hangup_failed_at INTEGER;");
      this.db.exec("UPDATE sessions SET closed_at = ended_at WHERE ended_at IS NOT NULL AND billed_seconds IS NOT NULL");
    }
    // How many answers each session's backend gave, and whether in Fast mode: the phone's usage line.
    if (!sessionCols.includes("answers")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN fast INTEGER NOT NULL DEFAULT 0; ALTER TABLE sessions ADD COLUMN answers INTEGER NOT NULL DEFAULT 0;");
    }
    // What a brain restarted mid-call needs to take the session back (`liveSessions`).
    if (!(this.db.prepare("PRAGMA table_info(sessions)").all() as any[]).some((c) => c.name === "resume")) this.db.exec("ALTER TABLE sessions ADD COLUMN resume TEXT");
    // What the phone showed of each call as it ended (callview.ts `final`): the call's record in History.
    if (!(this.db.prepare("PRAGMA table_info(sessions)").all() as any[]).some((c) => c.name === "view")) this.db.exec("ALTER TABLE sessions ADD COLUMN view TEXT");
    // The few sessions not confirmed over (`unclosedSessions`, asked at every request in the cloud). Here, not in SCHEMA:
    // an older table has no `closed_at` until the migration above.
    this.db.exec("CREATE INDEX IF NOT EXISTS sessions_unclosed ON sessions (started_at) WHERE closed_at IS NULL");
    // What Driver said that didn't happen, with its correction (`correctLastTurn`).
    if (!(this.db.prepare("PRAGMA table_info(turns)").all() as any[]).some((c) => c.name === "corrected")) this.db.exec("ALTER TABLE turns ADD COLUMN corrected TEXT");
    // 24 November: conversation-scoped `rundowns` moved to per-user `walks` with an explicit cursor (docs/launch/walk.md).
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rundowns'").get()) {
      const old = this.db.prepare("SELECT conversation_id, rundown, at FROM rundowns").all() as { conversation_id: string; rundown: string; at: number }[];
      for (const row of old) {
        const w = fromLegacyRundown(row.rundown, row.conversation_id);
        if (w) this.db.prepare("INSERT INTO walks (id, walk, at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(`w-${row.conversation_id}`, JSON.stringify(w), row.at);
      }
      this.db.exec("DROP TABLE rundowns");
    }
  }

  // --- cards and briefing ---
  cards(): Card[] {
    return this.db.prepare("SELECT * FROM cards").all().map((r: any) => ({
      itemId: r.item_id, contentKey: r.content_key, state: r.state,
      summary: r.summary, ask: r.ask, suggested: r.suggested, classifiedAt: r.classified_at,
      reply: r.reply ? JSON.parse(r.reply) : null, answers: r.answers ? JSON.parse(r.answers) : [],
      madeOf: r.made_of ? JSON.parse(r.made_of) : null,
    }));
  }
  putCard(c: Card) {
    this.db.prepare(
      `INSERT INTO cards (item_id, content_key, state, summary, ask, suggested, classified_at, reply, answers, made_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
       content_key=excluded.content_key, state=excluded.state, summary=excluded.summary,
       ask=excluded.ask, suggested=excluded.suggested, classified_at=excluded.classified_at, reply=excluded.reply, answers=excluded.answers, made_of=excluded.made_of`,
    ).run(c.itemId, c.contentKey, c.state, c.summary, c.ask, c.suggested, c.classifiedAt, c.reply ? JSON.stringify(c.reply) : null,
      c.answers?.length ? JSON.stringify(c.answers) : null, c.madeOf ? JSON.stringify(c.madeOf) : null);
  }
  deleteCard(itemId: string) {
    this.db.prepare("DELETE FROM cards WHERE item_id = ?").run(itemId);
  }
  get(key: string): string | null {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as any)?.value ?? null;
  }
  set(key: string, value: string) {
    this.db.prepare("INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // --- what model calls cost (spend.ts) ---
  /**
   * Adds a call's usage to row `ref`. `raise`: the row holds a cumulative count (a voice session's billed seconds), so
   * it's raised to the new one when that's higher instead. The row keeps the day and key it was first written with.
   */
  addCost(ref: string, r: CostRow, raise: boolean, now = Date.now()) {
    const vals = [r.input, r.cached, r.cacheWrite, r.output, r.reasoning, r.seconds, r.chars, r.retries, r.usd];
    this.db.prepare(
      `INSERT INTO costs (ref, day, op, model, tier, own, requests, input, cached, cache_write, output, reasoning, seconds, chars, retries, usd, at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET ${raise
         ? "seconds = MAX(seconds, excluded.seconds), usd = MAX(usd, excluded.usd), at = excluded.at"
         : `requests = requests + 1, input = input + excluded.input, cached = cached + excluded.cached, cache_write = cache_write + excluded.cache_write,
            output = output + excluded.output, reasoning = reasoning + excluded.reasoning, seconds = seconds + excluded.seconds,
            chars = chars + excluded.chars, retries = retries + excluded.retries, usd = usd + excluded.usd, at = excluded.at`}`,
    ).run(ref, r.day, r.op, r.model, r.tier, r.own ? 1 : 0, ...vals, now);
  }
  /** Dollars spent on Driver's key on `day` on any of `ops`. */
  costOn(day: string, ops: readonly string[]): number {
    if (!ops.length) return 0;
    return Number((this.db.prepare(`SELECT COALESCE(SUM(usd), 0) AS usd FROM costs WHERE day = ? AND own = 0 AND op IN (${ops.map(() => "?").join(", ")})`).get(day, ...ops) as any).usd);
  }
  /** Spend per day, operation and key since `from` (a UTC day). */
  costDays(from: string): CostDay[] {
    return (this.db.prepare("SELECT day, op, own, SUM(usd) AS usd, SUM(requests) AS requests, SUM(seconds) AS seconds FROM costs WHERE day >= ? GROUP BY day, op, own ORDER BY day").all(from) as any[])
      .map((r) => ({ day: String(r.day), op: String(r.op), own: Number(r.own) === 1, usd: Number(r.usd), requests: Number(r.requests), seconds: Number(r.seconds) }));
  }
  /** Rows older than `before` (a UTC day) go. */
  pruneCosts(before: string) {
    this.db.prepare("DELETE FROM costs WHERE day < ?").run(before);
  }

  // --- conversations ---
  touchConversation(id: string, now = Date.now()) {
    this.db.prepare(
      "INSERT INTO conversations VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_active = excluded.last_active",
    ).run(id, now, now);
  }
  /** `corrected`: what in it Driver said that didn't happen, and the correction it made (session.ts `Conversations.correct`). */
  addTurn(conversationId: string, role: "user" | "assistant", text: string, now = Date.now(), corrected?: { said: string; note: string }[]) {
    if (!text.trim()) return;
    this.db.prepare("INSERT INTO turns (conversation_id, role, text, at, corrected) VALUES (?, ?, ?, ?, ?)")
      .run(conversationId, role, text.trim(), now, corrected?.length ? JSON.stringify(corrected) : null);
  }
  /**
   * Driver said `said`, which didn't happen: kept with its correction, as `addTurn`'s `corrected`, on the latest of its
   * last few turns that said it, else (unless `onlySaying`) its latest. Whether a turn was corrected.
   */
  correctLastTurn(conversationId: string, said: string, note: string, onlySaying = false): boolean {
    const recent = this.db.prepare("SELECT id, text, corrected FROM turns WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 5").all(conversationId) as any[];
    const r = recent.find((t) => said && String(t.text).includes(said)) ?? (onlySaying ? undefined : recent[0]);
    if (!r) return false;
    const corrected = [...(r.corrected ? JSON.parse(r.corrected) : []), { said, note }];
    this.db.prepare("UPDATE turns SET corrected = ? WHERE id = ?").run(JSON.stringify(corrected), r.id);
    return true;
  }
  /**
   * The conversation's latest turns, oldest first, as history for a new session: what Driver said that didn't happen
   * is given as its correction ("[That was wrong: nothing was sent.]"), so it's never carried on as fact.
   */
  recentTurns(conversationId: string, limit: number): { role: "user" | "assistant"; text: string }[] {
    return (this.db.prepare("SELECT role, text, corrected FROM turns WHERE conversation_id = ? ORDER BY id DESC LIMIT ?").all(conversationId, limit) as any[])
      .reverse()
      .map((r) => ({ role: r.role, text: r.corrected ? withCorrections(r.text, JSON.parse(r.corrected)) : r.text }));
  }

  /** Every turn of a conversation with when it was said, oldest first (a flag's file). */
  turnsOf(conversationId: string): { role: "user" | "assistant"; text: string; at: number }[] {
    return (this.db.prepare("SELECT role, text, at FROM turns WHERE conversation_id = ? ORDER BY id").all(conversationId) as any[])
      .map((r) => ({ role: r.role, text: r.text, at: r.at }));
  }

  /** A conversation's sessions, oldest first, with how each ended. */
  sessionsOf(conversationId: string): { id: string; startedAt: number; endedAt: number | null; endReason: string | null }[] {
    return (this.db.prepare("SELECT id, started_at, ended_at, end_reason FROM sessions WHERE conversation_id = ? ORDER BY started_at, rowid").all(conversationId) as any[])
      .map((r) => ({ id: r.id, startedAt: r.started_at, endedAt: r.ended_at ?? null, endReason: r.end_reason ?? null }));
  }

  /**
   * Newest first, with a title from the user's first words and how many changes went through. The limit comes first, so
   * the title and counts are looked up only for the conversations given.
   */
  conversations(limit: number): ConversationSummary[] {
    return (
      this.db
        .prepare(
          `SELECT c.id, c.created_at, c.last_active,
             (SELECT text FROM turns WHERE conversation_id = c.id AND role = 'user' ORDER BY id LIMIT 1) AS first_words,
             (SELECT COUNT(*) FROM turns WHERE conversation_id = c.id) AS turns,
             (SELECT COUNT(*) FROM proposals WHERE conversation_id = c.id AND state IN ('executed', 'partial')) AS changes
           FROM (SELECT rowid AS made, * FROM conversations v WHERE EXISTS (SELECT 1 FROM turns WHERE conversation_id = v.id)
             ORDER BY last_active DESC, made LIMIT ?) c
           ORDER BY c.last_active DESC, c.made`,
        )
        .all(limit) as any[]
    ).map((r) => ({ id: r.id, startedAt: r.created_at, lastActive: r.last_active, title: r.first_words ?? "", turns: r.turns, changes: r.changes }));
  }
  /**
   * The conversation last in use since `since`: its latest session started or ended then (a reading or dictation in
   * between has no session, so a session's end counts). Null if there's none.
   */
  lastConversation(since: number): string | null {
    const r = this.db.prepare(
      `SELECT c.id, MAX(c.last_active, COALESCE((SELECT MAX(ended_at) FROM sessions WHERE conversation_id = c.id), 0)) AS t
         FROM conversations c ORDER BY t DESC LIMIT 1`,
    ).get() as any;
    return r && r.t >= since ? r.id : null;
  }
  /**
   * When each conversation was last in use: its last session's end (or start, while one is live) or its last turn,
   * whichever is later. `last_active` alone moves only when a session starts.
   */
  lastActivity(): Map<string, number> {
    return new Map((this.db.prepare(
      `SELECT c.id, MAX(c.last_active,
         COALESCE((SELECT MAX(COALESCE(ended_at, started_at)) FROM sessions WHERE conversation_id = c.id), 0),
         COALESCE((SELECT MAX(at) FROM turns WHERE conversation_id = c.id), 0)) AS t
       FROM conversations c`,
    ).all() as any[]).map((r) => [r.id, Number(r.t)]));
  }
  /**
   * The minutes call `callId` of a conversation used, as the phone showed them when it ended (talking, and readings
   * in 10 & 2's voice): kept at the most it has said, so a retry or a late report changes nothing.
   */
  setCallUsed(conversationId: string, callId: string, seconds: number, now = Date.now()) {
    this.db.prepare(
      `INSERT INTO call_used (conversation_id, call_id, seconds, at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation_id, call_id) DO UPDATE SET seconds = MAX(seconds, excluded.seconds), at = excluded.at`,
    ).run(conversationId, callId, seconds, now);
  }
  /** The minutes each conversation used, in seconds, over all its calls the phone reported. */
  usedSeconds(): Map<string, number> {
    return new Map((this.db.prepare("SELECT conversation_id, SUM(seconds) AS s FROM call_used GROUP BY conversation_id").all() as any[]).map((r) => [r.conversation_id, Number(r.s)]));
  }
  conversation(id: string): { startedAt: number; lastActive: number } | null {
    const r = this.db.prepare("SELECT created_at, last_active FROM conversations WHERE id = ?").get(id) as any;
    return r ? { startedAt: r.created_at, lastActive: r.last_active } : null;
  }
  /** When a proposal was carried out (its first operation), or null if it never ran. */
  carriedOutAt(proposalId: string): number | null {
    return (this.db.prepare("SELECT MIN(at) AS at FROM operations WHERE proposal_id = ?").get(proposalId) as any)?.at ?? null;
  }
  turns(conversationId: string): { role: "user" | "assistant"; text: string; at: number }[] {
    return this.db.prepare("SELECT role, text, at FROM turns WHERE conversation_id = ? ORDER BY id").all(conversationId) as any[];
  }

  // --- proposals ---
  putProposal(p: Proposal) {
    this.db.prepare(
      `INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
       state=excluded.state, result=excluded.result, expires_at=excluded.expires_at, fields=excluded.fields`,
    ).run(p.id, p.conversationId, p.action, JSON.stringify(p.targets), JSON.stringify(p.fields), p.readback,
      JSON.stringify(p.mustHear), p.createdFrom, p.expiresAt, p.state, p.createdAt, p.result);
  }
  proposal(id: string): Proposal | null {
    const r = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as any;
    return r ? rowToProposal(r) : null;
  }
  openProposals(conversationId: string): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE conversation_id = ? AND state = 'proposed' ORDER BY created_at, rowid").all(conversationId) as any[]).map(rowToProposal);
  }
  allOpenProposals(): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE state = 'proposed'").all() as any[]).map(rowToProposal);
  }
  proposalsFor(conversationId: string): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE conversation_id = ? ORDER BY created_at, rowid").all(conversationId) as any[]).map(rowToProposal);
  }
  /**
   * What was done while this conversation went on, oldest first: its proposals, and the user's taps on the phone since it
   * began (`TAP`). On 8 December a reply dictated from a call and sent with CarPlay's Send went as a tap, and the call it
   * came back to said nothing had been sent.
   */
  changesIn(conversationId: string): Proposal[] {
    const since = this.conversation(conversationId)?.startedAt;
    if (since === undefined) return this.proposalsFor(conversationId);
    return (this.db.prepare("SELECT * FROM proposals WHERE conversation_id = ? OR (conversation_id = ? AND created_at >= ?) ORDER BY created_at, rowid")
      .all(conversationId, TAP, since) as any[]).map(rowToProposal);
  }
  /** Every proposal to send a dictated reply, oldest first. */
  draftProposals(draftId: string): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE json_extract(fields, '$.draftId') = ? ORDER BY created_at").all(draftId) as any[]).map(rowToProposal);
  }
  /**
   * Every proposal that sends or starts kept reply `keptId`, oldest first: on its own (`keptId`), or with others as one
   * message (Drafts' several sent as one, `keptIds`), so whatever looks for what became of it finds either.
   */
  keptProposals(keptId: string): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE json_extract(fields, '$.keptId') = ? OR EXISTS (SELECT 1 FROM json_each(fields, '$.keptIds') WHERE value = ?) ORDER BY created_at").all(keptId, keptId) as any[]).map(rowToProposal);
  }
  /**
   * Of kept replies `ids`, those a proposal carried out has sent already (on its own, `keptId`, or with others as one
   * message, `keptIds`): gone through, though the brain may have stopped before it was no longer kept.
   */
  sentKept(ids: readonly string[]): Set<string> {
    if (!ids.length) return new Set();
    const rows = this.db.prepare(
      `SELECT json_extract(fields, '$.keptId') AS k FROM proposals WHERE state IN ('executed', 'partial') AND json_extract(fields, '$.keptId') IS NOT NULL
       UNION SELECT j.value AS k FROM proposals, json_each(proposals.fields, '$.keptIds') AS j WHERE proposals.state IN ('executed', 'partial')`,
    ).all() as { k: unknown }[];
    const want = new Set(ids);
    return new Set(rows.flatMap((r) => (typeof r.k === "string" && want.has(r.k) ? [r.k] : [])));
  }
  /** A new request id could deliver the same draft twice, including one part of a combined send.
   *  Callers first handle an exact retry by its original request id. */
  unconfirmedKept(ids: readonly string[]): boolean {
    if (!ids.length) return false;
    return !!this.db.prepare(
      `WITH wanted AS (SELECT value FROM json_each(?))
       SELECT 1 FROM proposals WHERE state IN ('unknown', 'executing') AND (
         json_extract(fields, '$.keptId') IN wanted OR
         EXISTS (SELECT 1 FROM json_each(fields, '$.keptIds') WHERE value IN wanted)
       ) LIMIT 1`,
    ).get(JSON.stringify(ids));
  }
  /** Recently executed kept reply IDs and phone tap request IDs (`T-<requestId>`) for safe carried-draft reconciliation. */
  recentSentKept(limit = 200): { sentIds: string[]; sentRequestIds: string[] } {
    const rows = this.db.prepare(
      `SELECT k, CASE WHEN pid LIKE 'T-%' THEN substr(pid, 3) ELSE NULL END AS req FROM (
         SELECT id AS pid, json_extract(fields, '$.keptId') AS k, created_at FROM proposals WHERE state IN ('executed', 'partial') AND json_extract(fields, '$.keptId') IS NOT NULL
         UNION ALL
         SELECT proposals.id AS pid, j.value AS k, proposals.created_at FROM proposals, json_each(proposals.fields, '$.keptIds') AS j WHERE proposals.state IN ('executed', 'partial')
       ) ORDER BY created_at DESC LIMIT ?`,
    ).all(limit) as { k: unknown; req: unknown }[];
    const sentIds = [...new Set(rows.map((r) => r.k).filter((k): k is string => typeof k === "string" && k.length > 0))];
    const sentRequestIds = [...new Set(rows.map((r) => r.req).filter((r): r is string => typeof r === "string" && r.length > 0))];
    return { sentIds, sentRequestIds };
  }
  /** Messages sent and threads started (carried out, wholly or partly) proposed since `since`, newest first. */
  sendsSince(since: number): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE action IN ('follow_up', 'start_work') AND state IN ('executed', 'partial') AND created_at >= ? ORDER BY created_at DESC").all(since) as any[]).map(rowToProposal);
  }
  /** The last message or new thread the user sent with a tap since `since`, whatever became of it; null for none. */
  lastTapped(since: number): Proposal | null {
    const row = this.db.prepare("SELECT * FROM proposals WHERE conversation_id = ? AND action IN ('follow_up', 'start_work') AND state NOT IN ('proposed', 'cancelled') AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(TAP, since);
    return row ? rowToProposal(row as any) : null;
  }
  recentProposals(limit: number): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals ORDER BY created_at DESC LIMIT ?").all(limit) as any[]).map(rowToProposal);
  }

  /** A crash leaves in-flight outcomes uncertain; retry with the original operation keys. */
  recoverExecutingProposals() {
    const result = "The app restarted while carrying this out; it's unknown whether it went through";
    this.db.transaction(() => {
      this.db.prepare("UPDATE operations SET state = 'unknown' WHERE state != 'done' AND proposal_id IN (SELECT id FROM proposals WHERE state = 'executing')").run();
      this.db.prepare("UPDATE proposals SET state = 'unknown', result = ? WHERE state = 'executing'").run(result);
    });
  }

  // --- operations ---
  /** Records an operation before it runs; returns false if this key already exists. */
  beginOperation(proposalId: string, itemId: string, action: string, key: string, now = Date.now()): boolean {
    const r = this.db.prepare(
      "INSERT OR IGNORE INTO operations (proposal_id, item_id, action, idempotency_key, state, at) VALUES (?, ?, ?, ?, 'running', ?)",
    ).run(proposalId, itemId, action, key, now);
    return Number(r.changes) === 1;
  }
  operation(key: string): { state: OperationState; error: string | null } | null {
    return (this.db.prepare("SELECT state, error FROM operations WHERE idempotency_key = ?").get(key) as any) ?? null;
  }
  finishOperation(key: string, state: OperationState, error: string | null) {
    this.db.prepare("UPDATE operations SET state = ?, error = ? WHERE idempotency_key = ?").run(state, error, key);
  }
  /** Forgets an operation begun and never sent (Privacy stopped it just before), so a later Send begins it afresh. */
  dropOperation(key: string) {
    this.db.prepare("DELETE FROM operations WHERE idempotency_key = ? AND state = 'running'").run(key);
  }
  // --- recall: what a call is told of earlier conversations, never the state of anything ---
  /** Where recall starts: `days` back, but never before the user last pressed Memory's Forget now (an older phone). */
  recallStart(days: number, now = Date.now()): number {
    return Math.max(now - days * 86_400_000, Number(this.get("memoryClearedAt") ?? 0));
  }
  /** Memory's Forget now, from an older phone: earlier changes stay out of what later calls recall (they stay in History). */
  forgetHistory(now = Date.now()) {
    this.set("memoryClearedAt", String(now));
  }
  /**
   * What the account has done with the app since `since` (the paywall's "Your last 30 days"): messages sent to threads
   * (replies and new threads' first prompts, by voice or by tap, that went through), how many threads they went to,
   * how many threads were heard (a reply read out in full, or told in a call), and the seconds its calls were billed.
   */
  usage(since: number): { sent: number; steered: number; heard: number; callSeconds: number } {
    const sent = this.db.prepare("SELECT COUNT(*) AS sent, COUNT(DISTINCT item_id) AS steered FROM operations WHERE state = 'done' AND action IN ('follow_up', 'start_work') AND at >= ?").get(since) as any;
    const heard = this.db.prepare("SELECT COUNT(*) AS n FROM (SELECT item_id FROM reads WHERE read_at >= ? UNION SELECT item_id FROM heard WHERE at >= ?)").get(since, since) as any;
    const calls = this.db.prepare("SELECT COALESCE(SUM(billed_seconds), 0) AS s FROM sessions WHERE started_at >= ?").get(since) as any;
    return { sent: Number(sent.sent), steered: Number(sent.steered), heard: Number(heard.n), callSeconds: Math.round(Number(calls.s)) };
  }
  /** Changes Driver carried out since `since`, in any conversation (not the user's taps), newest last. */
  changesSince(since: number, limit: number): Proposal[] {
    return (this.db.prepare("SELECT * FROM proposals WHERE created_at >= ? AND state IN ('executed', 'partial') AND conversation_id != ? ORDER BY created_at DESC LIMIT ?").all(since, TAP, limit) as any[]).reverse().map(rowToProposal);
  }

  /** Every proposal and tap in one of `states`, oldest first: the timeline's calls and taps. */
  proposalsIn(states: readonly string[]): Proposal[] {
    return (this.db.prepare(`SELECT * FROM proposals WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at`).all(...states) as any[]).map(rowToProposal);
  }

  // --- aliases: every name Driver gave a thread in a conversation keeps meaning that thread there ---
  /** `name` is normalized by the caller (handles.ts `nameKey`). A name keeps its first meaning: it's never re-pointed. */
  alias(conversationId: string, name: string, itemId: string) {
    this.db.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)").run(conversationId, name, itemId);
  }
  aliasFor(conversationId: string, name: string): string | null {
    return (this.db.prepare("SELECT item_id FROM aliases WHERE conversation_id = ? AND name = ?").get(conversationId, name) as any)?.item_id ?? null;
  }

  // --- walks: per-user numbered cursors (rundowns, etc.) that survive across calls and conversations ---
  walk(id: string): Walk | null {
    const r = this.db.prepare("SELECT walk FROM walks WHERE id = ?").get(id) as any;
    return r ? parseWalk(r.walk) : null;
  }
  /** The newest active walk untouched for less than `WALK_KEPT_MS`, pruning older ones. */
  activeWalk(now = Date.now()): { id: string; walk: Walk; at: number } | null {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    const rows = this.db.prepare("SELECT id, walk, at FROM walks ORDER BY at DESC").all() as { id: string; walk: string; at: number }[];
    for (const r of rows) {
      const w = parseWalk(r.walk);
      if (w) return { id: r.id, walk: w, at: r.at };
    }
    return null;
  }
  saveWalk(id: string, walk: Walk, now = Date.now()) {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    // Keep only one active thread walk per user so stale callbacks from a superseded walk can never hijack activeWalk().
    const existing = this.db.prepare("SELECT id, walk FROM walks WHERE id != ?").all(id) as { id: string; walk: string }[];
    for (const r of existing) {
      if (parseWalk(r.walk)) this.db.prepare("DELETE FROM walks WHERE id = ?").run(r.id);
    }
    this.db.prepare("INSERT INTO walks (id, walk, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET walk = excluded.walk, at = excluded.at").run(id, JSON.stringify(walk), now);
  }
  deleteWalk(id: string) {
    this.db.prepare("DELETE FROM walks WHERE id = ?").run(id);
  }
  /** The user has heard Driver name `itemId` in walk `id` (delivery-gated via `whenSaid`). */
  toldInWalk(id: string, itemId: string, _now = Date.now()) {
    const w = this.walk(id);
    if (!w) return;
    const next = markTold(w, itemId);
    if (next !== w) this.db.prepare("UPDATE walks SET walk = ? WHERE id = ?").run(JSON.stringify(next), id);
  }
  /** A Point by Point reply-chunk walk by id, or null when missing or not a reply walk. */
  replyWalk(id: string): ReplyWalk | null {
    const r = this.db.prepare("SELECT walk FROM walks WHERE id = ?").get(id) as { walk: string } | undefined;
    return r ? parseReplyWalk(r.walk) : null;
  }
  /** The newest active reply-chunk walk (optionally scoped to one thread), sharing the `walks` table. */
  activeReplyWalk(itemId?: string, now = Date.now()): { id: string; walk: ReplyWalk; at: number } | null {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    const rows = this.db.prepare("SELECT id, walk, at FROM walks ORDER BY at DESC").all() as { id: string; walk: string; at: number }[];
    for (const r of rows) {
      const w = parseReplyWalk(r.walk);
      if (w && (!itemId || w.itemId === itemId)) return { id: r.id, walk: w, at: r.at };
    }
    return null;
  }
  saveReplyWalk(id: string, walk: ReplyWalk, now = Date.now()) {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    this.db.prepare("INSERT INTO walks (id, walk, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET walk = excluded.walk, at = excluded.at").run(id, JSON.stringify(walk), now);
  }
  toldInReplyWalk(id: string, chunkId: string, now = Date.now()) {
    const w = this.replyWalk(id);
    if (!w) return;
    const next = markChunkTold(w, chunkId);
    if (next !== w) this.saveReplyWalk(id, next, now);
  }
  /** A Decision Deck (decisions.ts) by id, or null when missing or not one; it shares the `walks` table. */
  decisionWalk(id: string): DecisionWalk | null {
    const r = this.db.prepare("SELECT walk FROM walks WHERE id = ?").get(id) as { walk: string } | undefined;
    return r ? parseDecisionWalk(r.walk) : null;
  }
  /** The newest deck untouched for less than `WALK_KEPT_MS` that `match` accepts (any, without it). */
  activeDecisionWalk(match?: (w: DecisionWalk) => boolean, now = Date.now()): { id: string; walk: DecisionWalk; at: number } | null {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    const rows = this.db.prepare("SELECT id, walk, at FROM walks ORDER BY at DESC").all() as { id: string; walk: string; at: number }[];
    for (const r of rows) {
      const w = parseDecisionWalk(r.walk);
      if (w && (!match || match(w))) return { id: r.id, walk: w, at: r.at };
    }
    return null;
  }
  saveDecisionWalk(id: string, walk: DecisionWalk, now = Date.now()) {
    this.db.prepare("DELETE FROM walks WHERE at < ?").run(now - WALK_KEPT_MS);
    this.db.prepare("INSERT INTO walks (id, walk, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET walk = excluded.walk, at = excluded.at").run(id, JSON.stringify(walk), now);
  }
  /**
   * A deep audit thread 10 & 2 started (docs/launch/decisions.md, Tier 2) and the threads it was given: only its reply's
   * deck may change threads, and only these (`audit_threads_v1`, kept 30 days).
   */
  noteAudit(auditThreadId: string, threadIds: string[], startedAt = Date.now()) {
    const all = this.audits();
    for (const [k, v] of Object.entries(all)) if (v.startedAt < startedAt - AUDIT_KEPT_MS) delete all[k];
    delete all[auditThreadId];
    all[auditThreadId] = { threadIds: [...new Set(threadIds)], startedAt };
    // The newest `AUDITS_MAX` only.
    this.set(AUDITS_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).sort((a, b) => a[1].startedAt - b[1].startedAt).slice(-AUDITS_MAX))));
  }
  /** The audit thread `itemId` was started as (in the last 30 days), or null for any other thread (whatever its reply says). */
  auditOf(itemId: string, now = Date.now()): { threadIds: string[]; startedAt: number } | null {
    const a = this.audits()[itemId];
    return a && a.startedAt >= now - AUDIT_KEPT_MS ? a : null;
  }
  private audits(): Record<string, { threadIds: string[]; startedAt: number }> {
    try {
      const v = JSON.parse(this.get(AUDITS_KEY) ?? "{}");
      const out: Record<string, { threadIds: string[]; startedAt: number }> = {};
      for (const [k, a] of Object.entries(v && typeof v === "object" ? v as Record<string, any> : {})) {
        if (a && Array.isArray(a.threadIds) && typeof a.startedAt === "number") out[k] = { threadIds: a.threadIds.filter((x: unknown): x is string => typeof x === "string"), startedAt: a.startedAt };
      }
      return out;
    } catch {
      return {};
    }
  }
  /** The user has heard card `key` of deck `id` (delivery-gated via `whenSaid`). */
  toldInDecisionWalk(id: string, key: string, now = Date.now()) {
    const w = this.decisionWalk(id);
    if (!w) return;
    const next = markCardTold(w, key);
    if (next !== w) this.saveDecisionWalk(id, next, now);
  }

  // --- stars: the threads the user picked to follow in the car ---
  /** `seen`: the latest finished run and open question the user already knows about, so only later ones are news. */
  star(itemId: string, on: boolean, seen: Seen = { runAt: 0, question: null }, now = Date.now()) {
    if (on) this.db.prepare("INSERT OR IGNORE INTO stars VALUES (?, ?, ?, ?)").run(itemId, now, seen.runAt, seen.question);
    else this.db.prepare("DELETE FROM stars WHERE item_id = ?").run(itemId);
  }
  stars(): Set<string> {
    return new Set(this.starsSeen().keys());
  }
  /** When each starred thread was starred: where it joins the threads you follow (engine.ts). */
  starTimes(): Map<string, number> {
    return new Map((this.db.prepare("SELECT item_id, at FROM stars").all() as any[]).map((r) => [r.item_id, r.at]));
  }
  /** The user heard a reply (`markSeen`), however: the engine's news of it is told (engine.ts `replyHeard`), with the mark or not at all. */
  onSeen: (itemId: string, seen: Seen) => void = () => {};
  /** Each starred thread, with the last reply and question the user heard. */
  starsSeen(): Map<string, Seen> {
    return new Map((this.db.prepare("SELECT item_id, seen_run_at, seen_question FROM stars").all() as any[]).map((r) => [r.item_id, { runAt: r.seen_run_at, question: r.seen_question }]));
  }
  /**
   * The user has now heard this reply (the run that finished at `runAt`) and, if there was one, this question: in this
   * conversation for any thread (so asking to hear back again waits for the next one), and for good if it's starred.
   * Without a conversation (a reply read out on its own), only the star's.
   */
  markSeen(itemId: string, seen: Seen, conversationId: string | null, now = Date.now()) {
    this.db.transaction(() => {
      this.seen(itemId, seen, conversationId, now);
      this.onSeen(itemId, seen);
    });
  }
  private seen(itemId: string, seen: Seen, conversationId: string | null, now: number) {
    this.db.prepare("UPDATE stars SET seen_run_at = MAX(seen_run_at, ?), seen_question = COALESCE(?, seen_question) WHERE item_id = ?").run(seen.runAt, seen.question, itemId);
    if (conversationId === null) return;
    this.db
      .prepare(
        "INSERT INTO heard VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET run_at = MAX(run_at, excluded.run_at), question = COALESCE(excluded.question, question), at = excluded.at",
      )
      .run(conversationId, itemId, seen.runAt, seen.question, now);
  }
  /** The latest reply (and question) from `itemId` this conversation has told, or null. */
  heard(conversationId: string, itemId: string): Seen | null {
    const r = this.db.prepare("SELECT run_at, question FROM heard WHERE conversation_id = ? AND item_id = ?").get(conversationId, itemId) as any;
    return r ? { runAt: r.run_at, question: r.question } : null;
  }
  /** What every conversation has told of `itemId`: each one's latest reply (and question). */
  heardAll(itemId: string): Seen[] {
    return (this.db.prepare("SELECT run_at, question FROM heard WHERE item_id = ?").all(itemId) as any[]).map((r) => ({ runAt: r.run_at, question: r.question }));
  }
  /** The threads whose news these conversations last told between `from` and `to`. */
  heardBetween(conversationIds: string[], from: number, to: number): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT item_id FROM heard WHERE at >= ? AND at <= ? AND conversation_id IN (${conversationIds.map(() => "?").join(", ") || "NULL"})`).all(from, to, ...conversationIds) as any[];
    return rows.map((r) => r.item_id);
  }
  /** The thread whose news this conversation told last, and when. */
  lastHeard(conversationId: string): { itemId: string; at: number } | null {
    const r = this.db.prepare("SELECT item_id, at FROM heard WHERE conversation_id = ? ORDER BY at DESC LIMIT 1").get(conversationId) as any;
    return r ? { itemId: r.item_id, at: r.at } : null;
  }

  // --- briefed: which summary of each thread the user has heard, in any call or the phone's briefing ---
  /**
   * The user heard a summary of `itemId` as of `b`. Only moves forward: an older reply's summary heard after a newer
   * one's (a list fetched before the newer reply came) changes nothing.
   */
  markBriefed(itemId: string, b: Briefed, now = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO briefed VALUES (?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET
         reply_at = MAX(reply_at, excluded.reply_at), content_key = excluded.content_key, at = excluded.at
         WHERE excluded.reply_at >= briefed.reply_at`,
      )
      .run(itemId, b.replyAt, b.contentKey, now);
  }
  /**
   * The latest summary of each thread the user has heard: as marked here, or as any conversation told the thread's news
   * (`heard`, by when the run it told finished; only threads with a card, the ones a briefing lists), whichever is later.
   */
  briefedAll(): Map<string, Briefed> {
    const out = new Map<string, Briefed>();
    for (const r of this.db.prepare("SELECT item_id, reply_at, content_key FROM briefed").all() as any[]) out.set(r.item_id, { replyAt: r.reply_at, contentKey: r.content_key });
    for (const r of this.db.prepare("SELECT item_id, (SELECT MAX(run_at) FROM heard WHERE item_id = c.item_id) AS run_at FROM cards c").all() as any[]) {
      if (r.run_at === null) continue;
      const b = out.get(r.item_id);
      if (!b) out.set(r.item_id, { replyAt: r.run_at, contentKey: null });
      else if (r.run_at > b.replyAt) b.replyAt = r.run_at;
    }
    return out;
  }

  // --- reads: the latest reply of each item the user has heard or answered ---
  /**
   * The user heard or answered `reply`. Only ever moves forward: an older reply heard again changes nothing. A newer one,
   * or the same one with a later watermark (the thread's state when it was heard), is to be marked read in the system
   * too (`pendingVisits`).
   */
  markRead(itemId: string, reply: CardReply, now = Date.now()): boolean {
    const r = this.db
      .prepare(
        `INSERT INTO reads VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT(item_id) DO UPDATE SET
         run_id = excluded.run_id, message_id = excluded.message_id, reply_at = excluded.reply_at, watermark = excluded.watermark,
         read_at = excluded.read_at, visit_pending = 1
         WHERE julianday(excluded.reply_at) > julianday(reads.reply_at)
            OR (excluded.message_id = reads.message_id AND julianday(excluded.watermark) > julianday(reads.watermark))`,
      )
      .run(itemId, reply.runId, reply.messageId, reply.at, reply.watermark, now);
    if (Number(r.changes) === 1) return true;
    // Heard again: nothing to tell the system, but the user was in the thread just now (`readAt`).
    this.db.prepare("UPDATE reads SET read_at = MAX(read_at, ?) WHERE item_id = ?").run(now, itemId);
    return false;
  }
  /** When the user last heard or answered one of the item's replies here. */
  readAt(itemId: string): number | null {
    return (this.db.prepare("SELECT read_at FROM reads WHERE item_id = ?").get(itemId) as any)?.read_at ?? null;
  }
  /** The items the user last heard or answered between `from` and `to`. */
  readsBetween(from: number, to: number): string[] {
    return (this.db.prepare("SELECT item_id FROM reads WHERE read_at >= ? AND read_at <= ?").all(from, to) as any[]).map((r) => r.item_id);
  }
  /** When the latest reply the user heard or answered in each item finished. */
  reads(): Map<string, string> {
    return new Map((this.db.prepare("SELECT item_id, reply_at FROM reads").all() as any[]).map((r) => [r.item_id, r.reply_at]));
  }
  /** `reads`, for one item. */
  readReply(itemId: string): string | undefined {
    return (this.db.prepare("SELECT reply_at FROM reads WHERE item_id = ?").get(itemId) as any)?.reply_at;
  }
  /** Replies heard or answered that the system hasn't been told about yet. */
  pendingVisits(): { itemId: string; runId: string | null; messageId: string; watermark: string }[] {
    return (this.db.prepare("SELECT item_id, run_id, message_id, watermark FROM reads WHERE visit_pending = 1").all() as any[])
      .map((r) => ({ itemId: r.item_id, runId: r.run_id, messageId: r.message_id, watermark: r.watermark }));
  }
  /** The system has this visit (or can't take one); a newer read since then stays pending. */
  visitDone(itemId: string, messageId: string, watermark: string) {
    this.db.prepare("UPDATE reads SET visit_pending = 0 WHERE item_id = ? AND message_id = ? AND watermark = ?").run(itemId, messageId, watermark);
  }

  // --- readings: replies prepared for reading aloud, by thread, reply and style ---
  putReading(id: string, itemId: string, messageId: string, style: string, segments: Segment[], now = Date.now()) {
    this.db.prepare("INSERT OR IGNORE INTO readings VALUES (?, ?, ?, ?, ?, ?)").run(id, itemId, messageId, style, JSON.stringify(segments), now);
  }
  /** What a reading was made with (`style`, as `putReading` was given it), or null for none kept. */
  readingStyle(id: string): string | null {
    return (this.db.prepare("SELECT style FROM readings WHERE id = ?").get(id) as any)?.style ?? null;
  }
  readingSegments(id: string): Segment[] | null {
    const r = this.db.prepare("SELECT segments FROM readings WHERE id = ?").get(id) as any;
    // Readings kept before segments had paragraphs were plain strings: each one its own paragraph.
    return r ? (JSON.parse(r.segments) as (Segment | string)[]).map((s, i) => (typeof s === "string" ? { text: s, paragraph: i } : s)) : null;
  }
  /** Which thread and reply a reading is of, and how many segments it has. */
  reading(id: string): { itemId: string; messageId: string; segments: number } | null {
    const r = this.db.prepare("SELECT item_id, message_id, segments FROM readings WHERE id = ?").get(id) as any;
    return r ? { itemId: r.item_id, messageId: r.message_id, segments: JSON.parse(r.segments).length } : null;
  }
  /**
   * A conversation hung up for the phone to read a reply out (`read_aloud`); the phone's poll picks it up. An hour at
   * most: a phone that never asked has moved on.
   */
  saveHandoff(conversationId: string, handoff: Handoff, now = Date.now()) {
    this.db.prepare("INSERT INTO handoffs VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET handoff = excluded.handoff, at = excluded.at").run(conversationId, JSON.stringify(handoff), now);
    for (const listener of [...this.handoffListeners]) listener(conversationId);
  }
  private handoffListeners = new Set<(conversationId: string) => void>();
  /** Called with the conversation each time one hands off, so a phone in the call hears at once; returns the unsubscribe. */
  onHandoff(listener: (conversationId: string) => void): () => void {
    this.handoffListeners.add(listener);
    return () => this.handoffListeners.delete(listener);
  }
  handoff(conversationId: string, now = Date.now()): Handoff | null {
    return this.handoffAt(conversationId, now)?.handoff ?? null;
  }
  /** The hand-off with when it was made. */
  handoffAt(conversationId: string, now = Date.now()): { handoff: Handoff; at: number } | null {
    const r = this.db.prepare("SELECT handoff, at FROM handoffs WHERE conversation_id = ?").get(conversationId) as any;
    return r && now - r.at <= 3600_000 ? { handoff: JSON.parse(r.handoff), at: r.at } : null;
  }
  /**
   * A phone on hold asked again (`onhold=1`): the conversation's hand-off becomes a hold as of now, so a reading or
   * dictation it was put on hold from isn't handed over again, and the hold lasts while the phone asks rather than the
   * hour a hand-off keeps, whatever its age (an hour out of signal, a reading paused for longer). Only a hand-off still
   * there: without one, the brain has let go. No call is told: there's none while on hold.
   */
  keepHold(conversationId: string, now = Date.now()) {
    const r = this.db.prepare("SELECT handoff FROM handoffs WHERE conversation_id = ?").get(conversationId) as any;
    if (!r || "rollover" in JSON.parse(r.handoff)) return;
    this.db.prepare("UPDATE handoffs SET handoff = ?, at = ? WHERE conversation_id = ?").run(JSON.stringify({ handle: "", hold: true }), now, conversationId);
  }
  /** One conversation's hand-off, or (without one) every conversation's. */
  dropHandoff(conversationId?: string) {
    if (conversationId) this.db.prepare("DELETE FROM handoffs WHERE conversation_id = ?").run(conversationId);
    else this.db.exec("DELETE FROM handoffs");
  }
  /** Readings older than `before` go (`READINGS_KEPT_MS` ago, hourly); they're made again from the reply if it's asked for. */
  forgetReadings(before: number) {
    this.db.prepare("DELETE FROM readings WHERE created_at < ?").run(before);
  }
  /** When the oldest reading was made, or null. */
  oldestReading(): number | null {
    return ((this.db.prepare("SELECT MIN(created_at) AS at FROM readings").get() as any)?.at as number | null) ?? null;
  }

  // --- kept replies: replies kept for later in a call, unsent ---
  /** Keeps `k`; the same dictated draft kept again replaces the one kept before, under its id. Returns what's kept. */
  keepReply(k: KeptReply): KeptReply {
    const old = k.draftId ? this.keptByDraft(k.draftId) : null;
    const row = old ? { ...k, id: old.id } : k;
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO kept (id, thread_id, thread_name, project, text, note, draft_id, conversation_id, kept_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
         thread_id = excluded.thread_id, thread_name = excluded.thread_name, project = excluded.project, text = excluded.text,
         note = excluded.note, conversation_id = excluded.conversation_id, kept_at = excluded.kept_at`,
      ).run(row.id, row.threadId, row.threadName, row.project, row.text, row.note, row.draftId, row.conversationId, row.keptAt);
      // Why it waits is a table of its own, not a column of `kept`: stage 1's code writes `kept` without naming its
      // columns, so a rollback still keeps replies (engine.md §11, Rollback).
      if (row.waiting) this.db.prepare("INSERT INTO kept_waiting (id, waiting) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET waiting = excluded.waiting").run(row.id, row.waiting);
      else this.db.prepare("DELETE FROM kept_waiting WHERE id = ?").run(row.id);
      // What it's bound to (an audit's read-only start, a question, a deck's snapshot), a table of its own for the same reason.
      const bound = { ...(row.audit ? { audit: row.audit } : {}), ...(row.questionId ? { questionId: row.questionId } : {}),
        ...(row.questionKey ? { questionKey: row.questionKey } : {}),
        ...(row.replyPrompt !== undefined ? { replyPrompt: row.replyPrompt } : {}), ...(row.guard ? { guard: row.guard } : {}) };
      if (Object.keys(bound).length) this.db.prepare("INSERT INTO kept_bound (id, bound) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET bound = excluded.bound").run(row.id, JSON.stringify(bound));
      else this.db.prepare("DELETE FROM kept_bound WHERE id = ?").run(row.id);
    });
    return row;
  }
  keptReply(id: string): KeptReply | null {
    const r = this.db.prepare(`${KEPT} WHERE k.id = ?`).get(id);
    return r ? rowToKept(r) : null;
  }
  keptByDraft(draftId: string): KeptReply | null {
    const r = this.db.prepare(`${KEPT} WHERE k.draft_id = ?`).get(draftId);
    return r ? rowToKept(r) : null;
  }
  /** Every kept reply, newest first. */
  keptReplies(): KeptReply[] {
    return (this.db.prepare(`${KEPT} ORDER BY k.kept_at DESC, k.rowid DESC`).all() as any[]).map(rowToKept);
  }
  /** False for a missing reply or an attempt to rewrite a fixed Decision Deck option. */
  editKept(id: string, text: string): boolean {
    const kept = this.keptReply(id);
    if (!kept || kept.questionId) return kept?.text === text;
    return Number(this.db.prepare("UPDATE kept SET text = ? WHERE id = ?").run(text, id).changes) === 1;
  }
  dropKept(id: string) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM kept WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM kept_waiting WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM kept_bound WHERE id = ?").run(id);
    });
  }

  // --- sessions: every GPT-Live session the brain created, and whether OpenAI has confirmed it's over ---
  startSession(id: string, conversationId: string, now = Date.now(), fast = false) {
    this.db.prepare("INSERT OR IGNORE INTO sessions (id, conversation_id, started_at, fast) VALUES (?, ?, ?, ?)").run(id, conversationId, now, fast ? 1 : 0);
  }
  /** The session's backend answered the user once more. */
  answered(id: string) {
    this.db.prepare("UPDATE sessions SET answers = answers + 1 WHERE id = ?").run(id);
  }
  /** How many answers sessions started since `since` gave, and how many of them in Fast mode. */
  answersSince(since: number): { answers: number; fast: number } {
    const r = this.db.prepare("SELECT COALESCE(SUM(answers), 0) AS answers, COALESCE(SUM(CASE WHEN fast = 1 THEN answers END), 0) AS fast FROM sessions WHERE started_at >= ?").get(since) as any;
    return { answers: Number(r.answers), fast: Number(r.fast) };
  }
  /** Every session started since `since`, oldest first: when it started and ended, and its conversation (drives.ts). */
  sessionsSince(since: number): { conversationId: string; startedAt: number; endedAt: number | null }[] {
    return (this.db.prepare("SELECT conversation_id, started_at, ended_at FROM sessions WHERE started_at >= ? ORDER BY started_at").all(since) as any[])
      .map((r) => ({ conversationId: r.conversation_id, startedAt: r.started_at, endedAt: r.ended_at }));
  }
  /** The brain is done with the session (`closed_at` is OpenAI's side of it). Keeps the first reason. */
  endSession(id: string, billedSeconds: number | null, reason: EndReason, now = Date.now()) {
    this.db.prepare("UPDATE sessions SET ended_at = ?, billed_seconds = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL").run(now, billedSeconds, reasonText(reason), id);
  }
  /** OpenAI confirmed the session is over: it accepted the hang-up, said it had already ended, or sent session.closed. */
  sessionClosed(id: string, now = Date.now()) {
    this.db.prepare("UPDATE sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL").run(now, id);
  }
  /** Notes a failed hang-up; the first failure is when the session started to look as if it might still bill. */
  hangupFailed(id: string, now = Date.now()) {
    this.db.prepare("UPDATE sessions SET hangup_failed_at = COALESCE(hangup_failed_at, ?) WHERE id = ?").run(now, id);
  }
  /** Sessions OpenAI hasn't confirmed over: open ones, and ones whose hang-up hasn't gone through yet. */
  /** How to take session `id` back if the brain restarts while it's live: its settings, as the server made it. */
  saveResume(id: string, resume: unknown) {
    this.db.prepare("UPDATE sessions SET resume = ? WHERE id = ?").run(JSON.stringify(resume), id);
  }
  /** What conversation `conversationId`'s latest session was made with (`saveResume`), or null. */
  lastResume(conversationId: string): any {
    const r = this.db.prepare("SELECT resume FROM sessions WHERE conversation_id = ? AND resume IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1").get(conversationId) as any;
    return r ? JSON.parse(r.resume) : null;
  }
  /** What the phone showed of session `id`'s call as it ended (its agenda and receipts). */
  saveCallView(id: string, view: unknown) {
    this.db.prepare("UPDATE sessions SET view = ? WHERE id = ?").run(JSON.stringify(view), id);
  }
  /**
   * A conversation's latest call record (callview.ts `CallRecord`), or null: a call carried on in a new session (a
   * rollover, a reconnect) keeps one record, kept again as each of its sessions ends.
   */
  callView<T>(conversationId: string): T | null {
    const r = this.db.prepare("SELECT view FROM sessions WHERE conversation_id = ? AND view IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1").get(conversationId) as any;
    return r ? JSON.parse(r.view) : null;
  }
  /** Sessions the brain never ended, started since `since`, that it can take back: each with its settings. */
  liveSessions(since: number): { id: string; conversationId: string; startedAt: number; resume: any }[] {
    return (this.db.prepare("SELECT id, conversation_id, started_at, resume FROM sessions WHERE closed_at IS NULL AND ended_at IS NULL AND resume IS NOT NULL AND started_at >= ? ORDER BY started_at").all(since) as any[])
      .map((r) => ({ id: r.id, conversationId: r.conversation_id, startedAt: r.started_at, resume: JSON.parse(r.resume) }));
  }
  unclosedSessions(): string[] {
    return (this.db.prepare("SELECT id FROM sessions WHERE closed_at IS NULL ORDER BY started_at").all() as any[]).map((r) => r.id);
  }
  isClosed(id: string): boolean {
    return (this.db.prepare("SELECT closed_at FROM sessions WHERE id = ?").get(id) as any)?.closed_at != null;
  }
  /** Sessions whose hang-up has failed and that OpenAI still hasn't confirmed over, with when it first failed. */
  failedHangups(): { id: string; since: number }[] {
    return (this.db.prepare("SELECT id, hangup_failed_at FROM sessions WHERE closed_at IS NULL AND hangup_failed_at IS NOT NULL").all() as any[]).map((r) => ({ id: r.id, since: r.hangup_failed_at }));
  }

  // --- waits and call-back news, so a restart loses neither ---
  saveWait(w: Wait) {
    this.db.prepare("INSERT INTO waits VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET wait = excluded.wait").run(w.conversationId, JSON.stringify(w));
  }
  deleteWait(conversationId: string) {
    this.db.prepare("DELETE FROM waits WHERE conversation_id = ?").run(conversationId);
  }
  /**
   * The saved waits. A row that isn't one (not JSON, or not an object with this row's `conversationId`, a `handle`, a
   * finite `startedAt` and an `items` array) is skipped, told to `bad`, and left as it is (docs/launch/engine.md §10).
   */
  waits(bad?: (conversationId: string, why: string) => void): Wait[] {
    return (this.db.prepare("SELECT conversation_id, wait FROM waits").all() as any[]).flatMap((r) => {
      let w: any;
      try {
        w = JSON.parse(r.wait);
      } catch {
        bad?.(r.conversation_id, "not JSON");
        return [];
      }
      const why = !w || typeof w !== "object" || Array.isArray(w) ? "not an object"
        : w.conversationId !== r.conversation_id ? "not this conversation's"
        : typeof w.handle !== "string" ? "no handle"
        : !Number.isFinite(w.startedAt) ? "no start"
        : !Array.isArray(w.items) ? "no threads"
        : null;
      if (why) bad?.(r.conversation_id, why);
      return why ? [] : [w as Wait];
    });
  }
  /** Call-back news not yet heard, per conversation (server.ts `untold`); null deletes it. */
  saveUntold<T>(conversationId: string, news: { at: number; replies: T[] } | null) {
    if (!news) this.db.prepare("DELETE FROM untold WHERE conversation_id = ?").run(conversationId);
    else this.db.prepare("INSERT INTO untold VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET at = excluded.at, replies = excluded.replies").run(conversationId, news.at, JSON.stringify(news.replies));
  }
  /**
   * A call-back's session exists: its news is saved as untold and (with `dropWait`) its wait deleted, in one
   * transaction, so a crash in between can't lose the wait without its news being kept. `also` runs in it too (the
   * engine's call-back owning the other news it tells), and what it returns is returned once the transaction is kept.
   */
  callBackStarted<T, R>(conversationId: string, news: { at: number; replies: T[] }, dropWait: boolean, also?: () => R): R | undefined {
    return this.db.transaction(() => {
      if (dropWait) this.deleteWait(conversationId);
      this.saveUntold(conversationId, news);
      return also?.();
    });
  }
  untold<T>(): Map<string, { at: number; replies: T[] }> {
    return new Map((this.db.prepare("SELECT * FROM untold").all() as any[]).map((r) => [r.conversation_id, { at: r.at, replies: JSON.parse(r.replies) }]));
  }

  // --- the engine (engine.ts, docs/launch/engine.md §3): facts' identities, rules, reach-outs and deliveries ---
  /** Every thread's observation, by thread. */
  observations(): Map<string, string> {
    return new Map((this.db.prepare("SELECT item_id, obs FROM observations").all() as any[]).map((r) => [r.item_id, r.obs]));
  }
  /** Each thread's observation (observations.ts), as JSON; null for none. */
  observation(itemId: string): string | null {
    return (this.db.prepare("SELECT obs FROM observations WHERE item_id = ?").get(itemId) as any)?.obs ?? null;
  }
  saveObservation(itemId: string, obs: string) {
    this.db.prepare("INSERT INTO observations VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET obs = excluded.obs").run(itemId, obs);
  }
  /**
   * Runs `fn` over one read of the rules, reach-outs and deliveries, each read when it's first asked for: for a
   * working-out that asks for them many times and changes nothing (`Engine.times`). What was read goes when `fn` is
   * over, thrown or not. `fn` writes none of them, doesn't await, and changes nothing it's given. Should it write or
   * await all the same, `log` is told once and it reads the tables as it would without this (`unshare`): every request
   * asks what's due, so a throw here would fail them all. The tests fail on it (one-read.ts).
   */
  asOne<T>(fn: () => T, log: (m: string) => void): T {
    if (!this.asking++) this.shared = {};
    this.misuseLog = log;
    try {
      const out = fn();
      // What follows its await runs after this, over the tables as they are then.
      if (out instanceof Promise) this.unshare("an await");
      return out;
    } finally {
      if (!--this.asking) this.shared = null;
    }
  }
  /**
   * From here to the end of the outermost `asOne`, every question reads the tables. Not only the rows read so far go:
   * ones read after a write that's then rolled back would be wrong too.
   */
  private unshare(why: string) {
    this.shared = null;
    if (this.misuseSaid) return;
    this.misuseSaid = true;
    this.misuseLog(`store: ${why} inside asOne, which only reads: it read the tables again for the rest`);
  }
  /** Every rule row, as written: each is checked where it's read (engine.ts), so one bad row loses only itself. */
  ruleRows(): { id: string; rule: string }[] {
    return this.shared ? (this.shared.rules ??= this.readRuleRows()) : this.readRuleRows();
  }
  private readRuleRows(): { id: string; rule: string }[] {
    return (this.db.prepare("SELECT id, rule FROM rules").all() as any[]).map((r) => ({ id: r.id, rule: r.rule }));
  }
  saveRule(id: string, rule: unknown) {
    this.db.prepare("INSERT INTO rules VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET rule = excluded.rule").run(id, JSON.stringify(rule));
  }
  deleteRule(id: string) {
    this.db.prepare("DELETE FROM rules WHERE id = ?").run(id);
  }
  /**
   * Each thread's own notifications (follow.ts, engine.md §11 stage 3.1), as last set by following, unfollowing or by
   * hand, and when; a thread with no row has its default. A value this version doesn't know is left out.
   */
  threadNotifies(): Map<string, { notify: ThreadNotify; at: number }> {
    return new Map((this.db.prepare("SELECT item_id, notify, at FROM thread_notify").all() as any[]).flatMap((r) => (isNotify(r.notify) ? [[r.item_id, { notify: r.notify, at: r.at }] as const] : [])));
  }
  threadNotify(itemId: string): ThreadNotify | null {
    const r = this.db.prepare("SELECT notify FROM thread_notify WHERE item_id = ?").get(itemId) as any;
    return r && isNotify(r.notify) ? r.notify : null;
  }
  /** Sets it; the same setting again keeps when it was set, which is where the thread joined what tells you. */
  setThreadNotify(itemId: string, notify: ThreadNotify, now = Date.now()) {
    this.db.prepare("INSERT INTO thread_notify VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET at = CASE WHEN notify = excluded.notify THEN at ELSE excluded.at END, notify = excluded.notify").run(itemId, notify, now);
  }
  /** The reach-outs, oldest first; a row that doesn't parse is skipped and told to `bad`. */
  reachOuts(bad?: (key: string, why: string) => void): ReachOut[] {
    return this.shared && !bad ? (this.shared.reachOuts ??= this.readReachOuts()) : this.readReachOuts(bad);
  }
  private readReachOuts(bad?: (key: string, why: string) => void): ReachOut[] {
    return (this.db.prepare("SELECT key, reach FROM reach_outs ORDER BY at, key").all() as any[]).flatMap((r) => {
      try {
        const o = JSON.parse(r.reach);
        if (o && typeof o === "object" && o.key === r.key) return [o as ReachOut];
        bad?.(r.key, "not this key's");
      } catch {
        bad?.(r.key, "not JSON");
      }
      return [];
    });
  }
  reachOut(key: string): ReachOut | null {
    const r = this.db.prepare("SELECT reach FROM reach_outs WHERE key = ?").get(key) as any;
    if (!r) return null;
    try {
      return JSON.parse(r.reach) as ReachOut;
    } catch {
      return null;
    }
  }
  saveReachOut(o: ReachOut) {
    this.db.prepare("INSERT INTO reach_outs VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, state = excluded.state, keep_until = excluded.keep_until, reach = excluded.reach")
      .run(o.key, o.at, o.state, o.keepUntil, JSON.stringify(o));
  }
  /**
   * Reach-outs dealt with (told or dropped) before `before` go: the Timeline keeps what happened, not these; and with
   * each, the claim a write from its notification took (`WROTE_CLAIM`, Fable's 4-K).
   */
  pruneReachOuts(before: number) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM deliveries WHERE key IN (SELECT key FROM reach_outs WHERE state != 'untold' AND keep_until < ?)").run(before);
      this.db.prepare("DELETE FROM kv WHERE key IN (SELECT ? || key FROM reach_outs WHERE state != 'untold' AND keep_until < ?)").run(WROTE_CLAIM, before);
      this.db.prepare("DELETE FROM reach_outs WHERE state != 'untold' AND keep_until < ?").run(before);
    });
  }
  /** Every delivery, or one fact's. */
  deliveries(key?: string): Delivery[] {
    if (!this.shared) return this.readDeliveries(key);
    const all = (this.shared.deliveries ??= this.readDeliveries());
    return key === undefined ? all : ((this.shared.by ??= Map.groupBy(all, (d) => d.key)).get(key) ?? []);
  }
  private readDeliveries(key?: string): Delivery[] {
    const rows = (key === undefined ? this.db.prepare("SELECT * FROM deliveries ORDER BY at").all() : this.db.prepare("SELECT * FROM deliveries WHERE key = ? ORDER BY at").all(key)) as any[];
    return rows.map((r) => ({
      key: r.key, channel: r.channel, state: r.state, at: r.at,
      ...(r.accepted_at != null ? { acceptedAt: r.accepted_at } : {}), ...(r.missed_at != null ? { missedAt: r.missed_at } : {}), ...(r.callback != null ? { callback: r.callback } : {}),
    }));
  }
  /**
   * A delivery's first write, before its push (§3's attempt): false when one was ever written for this fact and channel,
   * which the primary key refuses, so a channel is tried at most once per fact (but for a missed call's: `redeliver`).
   */
  attemptDelivery(d: Delivery): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?)").run(d.key, d.channel, d.state, d.at, d.acceptedAt ?? null, d.missedAt ?? null, d.callback ?? null);
    return Number(r.changes) > 0;
  }
  /** A delivery made again on a channel that had one before (a call missed after its news was notified): now, in its place. */
  redeliver(d: Delivery) {
    this.db.prepare("INSERT OR REPLACE INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?)").run(d.key, d.channel, d.state, d.at, d.acceptedAt ?? null, d.missedAt ?? null, d.callback ?? null);
  }
  /** A claim (`attemptDelivery`) whose push got no answer that counts: it goes, so the next attempt claims again. */
  unclaimDelivery(key: string, channel: Delivery["channel"]) {
    this.db.prepare("DELETE FROM deliveries WHERE key = ? AND channel = ? AND state = 'sending'").run(key, channel);
  }
  /** A delivery taken back (a call handed its news back untold, engine.ts `givenBack`): the channel may be tried again. */
  forgetDelivery(key: string, channel: Delivery["channel"]) {
    this.db.prepare("DELETE FROM deliveries WHERE key = ? AND channel = ?").run(key, channel);
  }
  updateDelivery(d: Delivery) {
    this.db.prepare("UPDATE deliveries SET state = ?, accepted_at = ?, missed_at = ?, callback = ? WHERE key = ? AND channel = ?")
      .run(d.state, d.acceptedAt ?? null, d.missedAt ?? null, d.callback ?? null, d.key, d.channel);
  }

  // --- dictation outside a call, split into threads (dictate-split.ts), kept 14 days untouched ---
  /** When the dictated batch untouched longest was last changed, or null. */
  oldestDictateBatch(): number | null {
    return ((this.db.prepare("SELECT MIN(updated_at) AS at FROM dictate_batches").get() as any)?.at as number | null) ?? null;
  }
  /** Keeps `b` (as new, or over the batch of its id), forgetting batches untouched for `DICTATE_BATCH_KEPT_MS`. */
  saveDictateBatch(b: DictateBatch, now = Date.now()) {
    this.pruneDictateBatches(now - DICTATE_BATCH_KEPT_MS);
    this.db.prepare(
      `INSERT INTO dictate_batches (id, conversation_id, batch, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
       conversation_id = excluded.conversation_id, batch = excluded.batch, updated_at = excluded.updated_at`,
    ).run(b.id, b.conversationId ?? null, JSON.stringify(b), b.createdAt, b.updatedAt);
  }
  /** `b` changed: kept with its `updatedAt` (the caller's). */
  updateDictateBatch(b: DictateBatch) {
    this.db.prepare("UPDATE dictate_batches SET conversation_id = ?, batch = ?, updated_at = ? WHERE id = ?").run(b.conversationId ?? null, JSON.stringify(b), b.updatedAt, b.id);
  }
  /**
   * Batch `id` changed by `change` in one transaction, read and written together, so two changes at once (two phones'
   * Start, Drafts' Send) each see the other's: what `change` returns is kept when it's a new object. The batch as it is
   * then, or null when there's none (or it's past its 14 days).
   */
  changeDictateBatch(id: string, change: (b: DictateBatch) => DictateBatch, now = Date.now()): DictateBatch | null {
    return this.db.transaction(() => {
      const b = this.dictateBatch(id, now);
      if (!b) return null;
      const next = change(b);
      if (next !== b) this.updateDictateBatch(next);
      return next;
    });
  }
  /** Batch `id`, unless it's past its 14 days untouched (or doesn't read as one). */
  dictateBatch(id: string, now = Date.now()): DictateBatch | null {
    const r = this.db.prepare("SELECT id, conversation_id, batch FROM dictate_batches WHERE id = ? AND updated_at >= ?").get(id, now - DICTATE_BATCH_KEPT_MS) as any;
    return r ? batchRow(r) : null;
  }
  /**
   * Up to `limit` batches within their 14 days (and of conversation `conversationId`, if given), newest first, each one
   * that reads as a batch under its own id and conversation (`batchRow`): rows that don't are passed over however many
   * there are, read a page at a time, never counted against `limit`. Those that aren't JSON or name another id or
   * conversation are left out in SQL already (`CASE`, so `json_extract` never sees a row that isn't JSON); the rest are
   * checked whole here.
   */
  private validBatches(limit: number, now: number, conversationId?: string): DictateBatch[] {
    const own = "CASE WHEN json_valid(batch) THEN json_extract(batch, '$.id') END = id AND (CASE WHEN json_valid(batch) THEN json_extract(batch, '$.conversationId') END IS conversation_id)";
    const sql = `SELECT id, conversation_id, batch FROM dictate_batches WHERE updated_at >= ?${conversationId === undefined ? "" : " AND conversation_id = ?"} AND ${own} ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`;
    const since = now - DICTATE_BATCH_KEPT_MS;
    const page = 50;
    const out: DictateBatch[] = [];
    for (let offset = 0; out.length < limit; offset += page) {
      const params = conversationId === undefined ? [since, page, offset] : [since, conversationId, page, offset];
      const rows = this.db.prepare(sql).all(...params) as any[];
      for (const r of rows) {
        const b = batchRow(r);
        if (b && (conversationId === undefined || (b.conversationId ?? null) === conversationId) && out.length < limit) out.push(b);
      }
      if (rows.length < page) break;
    }
    return out;
  }
  /** The newest batch within its 14 days, or the newest of one conversation's. */
  latestDictateBatch(conversationId?: string, now = Date.now()): DictateBatch | null {
    return this.validBatches(1, now, conversationId)[0] ?? null;
  }
  /** The newest batches within their 14 days first. */
  listDictateBatches(limit = 20, now = Date.now()): DictateBatch[] {
    return this.validBatches(limit, now);
  }
  /** The id of the batch within its 14 days one of whose items is kept reply `keptId`, or null. */
  dictateBatchWithKept(keptId: string, now = Date.now()): string | null {
    // Each row read as the other readers do (`batchRow`): one that doesn't read as a batch, or names another batch's id,
    // is passed over, never an error for every other kept reply's lookup (SQLite's json_each throws on a malformed row).
    const rows = this.db.prepare("SELECT id, conversation_id, batch FROM dictate_batches WHERE updated_at >= ? AND instr(batch, ?) > 0 ORDER BY updated_at DESC, rowid DESC").all(now - DICTATE_BATCH_KEPT_MS, keptId) as any[];
    for (const r of rows) {
      const b = batchRow(r);
      if (b?.items.some((i) => i.keptId === keptId)) return b.id;
    }
    return null;
  }
  /** Batches untouched since `before` go (hourly, with the rest of the housekeeping, and as each new one is kept). */
  pruneDictateBatches(before: number) {
    this.db.prepare("DELETE FROM dictate_batches WHERE updated_at < ?").run(before);
  }

  // --- purposes: why each thread was started (purposes.ts) ---
  /** What's kept of why `itemId` was started, or null for nothing yet. */
  purposeOf(itemId: string): ThreadPurpose | null {
    const r = this.db.prepare("SELECT * FROM purposes WHERE item_id = ?").get(itemId) as any;
    return r ? rowToPurpose(r) : null;
  }
  /** Each thread's purpose line, for those that have one. */
  purposeLines(): Map<string, string> {
    return new Map((this.db.prepare("SELECT item_id, purpose FROM purposes WHERE purpose IS NOT NULL").all() as any[]).map((r) => [r.item_id, r.purpose]));
  }
  /**
   * Threads with no purpose that a background pass tried (purposes.ts): `at`, when reading it or the model failed (it's
   * tried again an hour on); `run`, its latest run (null for none) when there was nothing to write it from, or the model
   * gave nothing usable (it's tried again once that changes). Kept, so a brain woken again (the cloud's, each time it
   * wakes) doesn't read and ask again for the same threads.
   */
  purposeTries(): Map<string, { at: number } | { run: string | null }> {
    const rows = this.db.prepare("SELECT item_id, tried_at, tried_run FROM purposes WHERE purpose IS NULL AND (tried_at IS NOT NULL OR tried_run IS NOT NULL)").all() as any[];
    return new Map(rows.map((r) => [r.item_id, r.tried_at !== null ? { at: Number(r.tried_at) } : { run: r.tried_run || null }]));
  }
  /** A background pass tried `itemId` (`purposeTries`): this replaces what it last noted. */
  triedPurpose(itemId: string, tried: { at: number } | { run: string | null }) {
    // A run of none is kept as "", as NULL is no note.
    const [at, run] = "at" in tried ? [tried.at, null] : [null, tried.run ?? ""];
    this.db.prepare(
      "INSERT INTO purposes (item_id, tried_at, tried_run) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET tried_at = excluded.tried_at, tried_run = excluded.tried_run",
    ).run(itemId, at, run);
  }
  /**
   * Forgets what's kept for a thread (its first message, purpose and tries) once it has been off the list (`listed`) for
   * `PURPOSE_KEPT_MS`, not at once as a card is: a work system that isn't open yet lists none of its threads, and the
   * user's own words for one can't be written again. Back on the list, it's kept again. One the brain started at
   * `startedSince` or later stays: a list read just before it started doesn't have it yet.
   */
  forgetPurposes(listed: ReadonlySet<string>, startedSince: number, now: number) {
    for (const r of this.db.prepare("SELECT item_id, missing_at FROM purposes WHERE started_at IS NULL OR started_at < ?").all(startedSince) as any[]) {
      if (listed.has(r.item_id)) {
        if (r.missing_at != null) this.db.prepare("UPDATE purposes SET missing_at = NULL WHERE item_id = ?").run(r.item_id);
      } else if (r.missing_at == null) this.db.prepare("UPDATE purposes SET missing_at = ? WHERE item_id = ?").run(now, r.item_id);
      else if (now - r.missing_at >= PURPOSE_KEPT_MS) this.db.prepare("DELETE FROM purposes WHERE item_id = ?").run(r.item_id);
    }
  }
  /**
   * The user's first message to `itemId` (`Adapter.firstAsk`), kept masked, without its dictation line and cut to its
   * start and end (`askText`); `startedAt`: the brain started the thread itself, then (kept once set). Returns the record.
   */
  saveFirstAsk(itemId: string, ask: FirstAsk, startedAt?: number): ThreadPurpose {
    const at = Date.parse(ask.at);
    this.db.prepare(
      `INSERT INTO purposes (item_id, first_ask, first_ask_at, complete, started_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET
       first_ask = excluded.first_ask, first_ask_at = excluded.first_ask_at, complete = excluded.complete, started_at = COALESCE(purposes.started_at, excluded.started_at)`,
    ).run(itemId, askText(ask.text), Number.isFinite(at) ? at : null, ask.complete ? 1 : 0, startedAt ?? null);
    return this.purposeOf(itemId)!;
  }
  /** A purpose the model wrote: kept, unless the user has set one (false then). */
  savePurpose(itemId: string, purpose: string, about: string, now = Date.now()): boolean {
    const r = this.db.prepare(
      `INSERT INTO purposes (item_id, purpose, about, made_by, made_at) VALUES (?, ?, ?, 'model', ?) ON CONFLICT(item_id) DO UPDATE SET
       purpose = excluded.purpose, about = excluded.about, made_by = 'model', made_at = excluded.made_at WHERE purposes.made_by IS NOT 'user'`,
    ).run(itemId, purpose, about, now);
    return Number(r.changes) === 1;
  }
  /**
   * The user said what `itemId` is for ("the screenshots thread is for X"): their words, as one line, replace the
   * purpose and its longer `about` (gone), and the model never writes over them. Null when `words` say nothing.
   */
  setUserPurpose(itemId: string, words: string, now = Date.now()): ThreadPurpose | null {
    const purpose = cleanPurpose(words);
    if (!purpose) return null;
    this.db.prepare(
      `INSERT INTO purposes (item_id, purpose, about, made_by, made_at) VALUES (?, ?, NULL, 'user', ?) ON CONFLICT(item_id) DO UPDATE SET
       purpose = excluded.purpose, about = NULL, made_by = 'user', made_at = excluded.made_at`,
    ).run(itemId, purpose, now);
    return this.purposeOf(itemId);
  }

  // ---- User tasks & notes ("To do") ----

  /** Purges soft-deleted todos older than `TODO_DELETED_KEPT_MS` (7 days). */
  pruneDeletedTodos(now = Date.now()) {
    this.db.prepare("DELETE FROM todos WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(now - TODO_DELETED_KEPT_MS);
  }

  /** All non-deleted todos (or including recently deleted within 7 days), newest first. */
  listTodos(opts?: { includeDeleted?: boolean; now?: number }): TodoItem[] {
    const now = opts?.now ?? Date.now();
    this.pruneDeletedTodos(now);
    const sql = opts?.includeDeleted
      ? "SELECT * FROM todos ORDER BY created_at DESC, id DESC"
      : "SELECT * FROM todos WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC";
    return (this.db.prepare(sql).all() as any[]).map(rowToTodo);
  }

  /** Recently soft-deleted todos (within 7 days), newest deleted first. */
  deletedTodos(now = Date.now()): TodoItem[] {
    this.pruneDeletedTodos(now);
    return (this.db.prepare("SELECT * FROM todos WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC").all() as any[]).map(rowToTodo);
  }

  todo(id: string): TodoItem | null {
    const r = this.db.prepare("SELECT * FROM todos WHERE id = ?").get(id) as any;
    return r ? rowToTodo(r) : null;
  }

  todoChange(changeId: string): TodoChange | null {
    const r = this.db.prepare("SELECT * FROM todo_changes WHERE id = ?").get(changeId) as any;
    return r ? rowToTodoChange(r) : null;
  }

  todoChangeByRequestKey(key: string): TodoChange | null {
    const r = this.db.prepare("SELECT * FROM todo_changes WHERE request_key = ?").get(key) as any;
    return r ? rowToTodoChange(r) : null;
  }

  todoChangesForConversation(conversationId: string): TodoChange[] {
    return (this.db.prepare("SELECT * FROM todo_changes WHERE conversation_id = ? ORDER BY at ASC, id ASC").all(conversationId) as any[]).map(rowToTodoChange);
  }

  private recordTodoChange(args: {
    todoId: string; conversationId?: string | null; action: TodoChangeAction; title: string; kind: TodoKind;
    threadId?: string | null; threadName?: string | null; before: TodoItem | null; after: TodoItem | null;
    requestKey?: string | null; at: number;
  }): TodoChange {
    const id = newTodoChangeId();
    this.db.prepare(
      `INSERT INTO todo_changes (id, todo_id, conversation_id, action, title, kind, thread_id, thread_name, before_json, after_json, request_key, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, args.todoId, args.conversationId ?? null, args.action, args.title, args.kind,
      args.threadId ?? null, args.threadName ?? null,
      args.before ? JSON.stringify(args.before) : null,
      args.after ? JSON.stringify(args.after) : null,
      args.requestKey ?? null, args.at,
    );
    return {
      id, todoId: args.todoId, conversationId: args.conversationId ?? null, action: args.action, title: args.title,
      kind: args.kind, threadId: args.threadId ?? null, threadName: args.threadName ?? null,
      before: args.before, after: args.after, at: args.at,
    };
  }

  /**
   * Add a task or note. Idempotent on `requestKey` (returning the previously created item & change) and, within one
   * conversation, deduplicates identical wording added within 60 seconds so a reconnect retry never creates a duplicate.
   */
  addTodo(
    input: {
      title: string; note?: string | null; kind?: TodoKind;
      threadId?: string | null; threadName?: string | null; project?: string | null;
      callId?: string | null; callAt?: number | null; quote?: string | null;
    },
    opts?: { requestKey?: string | null; now?: number },
  ): { item: TodoItem; change: TodoChange; duplicate: boolean } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior, duplicate: true };
      }
    }
    const title = cleanTodoTitle(input.title);
    if (!title) return null;
    const note = cleanTodoNote(input.note ?? null);
    const kind = parseTodoKind(input.kind);
    const quote = cleanTodoQuote(input.quote ?? null);
    const project = cleanTodoProject(input.project ?? null);
    // Deduplicate identical wording + project in the same call within 60 s (reconnect safety, Unicode case-folded)
    if (input.callId) {
      const fold = (s: string) => s.normalize("NFC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
      const recent = (this.db.prepare(
        "SELECT * FROM todos WHERE call_id = ? AND deleted_at IS NULL AND created_at >= ? ORDER BY created_at DESC",
      ).all(input.callId, now - 60_000) as any[]).map(rowToTodo);
      const wantTitle = fold(title);
      const wantProject = fold(project ?? "");
      const item = recent.find((it) => fold(it.title) === wantTitle && fold(it.project ?? "") === wantProject);
      if (item) {
        const lastCh = this.db.prepare("SELECT * FROM todo_changes WHERE todo_id = ? ORDER BY at DESC LIMIT 1").get(item.id) as any;
        const change = lastCh ? rowToTodoChange(lastCh) : this.recordTodoChange({ todoId: item.id, conversationId: input.callId, action: "add", title: item.title, kind: item.kind, threadId: item.threadId, threadName: item.threadName, before: null, after: item, at: now });
        return { item, change, duplicate: true };
      }
    }
    const id = newTodoId();
    this.db.prepare(
      `INSERT INTO todos (id, revision, kind, title, note, done, done_at, done_via, sent_to, deleted_at, thread_id, thread_name, project, call_id, call_at, quote, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, kind, title, note,
      input.threadId ?? null, input.threadName ?? null, project,
      input.callId ?? null, input.callAt ?? (input.callId ? now : null), quote, now, now,
    );
    const item = this.todo(id)!;
    const change = this.recordTodoChange({
      todoId: id, conversationId: input.callId ?? null, action: "add", title: item.title, kind: item.kind,
      threadId: item.threadId, threadName: item.threadName, before: null, after: item, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item, change, duplicate: false };
  }

  /**
   * Edit an existing item's title, note, kind, done state, or thread link. Preserves immutable `quote`.
   * If `revision` is supplied and does not match the current revision, returns `{ conflict }`.
   */
  updateTodo(
    id: string,
    patch: {
      title?: string; note?: string | null; kind?: TodoKind; done?: boolean;
      threadId?: string | null; threadName?: string | null; project?: string | null;
    },
    opts?: { revision?: number | null; conversationId?: string | null; via?: TodoDoneVia; sentTo?: string | null; requestKey?: string | null; now?: number },
  ): { item: TodoItem; change: TodoChange } | { conflict: TodoItem } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior };
      }
    }
    const before = this.todo(id);
    if (!before || before.deletedAt != null) return null;
    if (typeof opts?.revision === "number" && opts.revision !== before.revision) return { conflict: before };

    const title = patch.title !== undefined ? cleanTodoTitle(patch.title) : before.title;
    if (!title) return null;
    const note = patch.note !== undefined ? cleanTodoNote(patch.note) : before.note;
    const kind = patch.kind !== undefined ? parseTodoKind(patch.kind) : before.kind;
    const done = patch.done !== undefined ? (kind === "note" ? false : Boolean(patch.done)) : (kind === "note" ? false : before.done);
    const doneChanged = done !== before.done;
    const doneAt = done ? (doneChanged ? now : before.doneAt ?? now) : null;
    const doneVia: TodoDoneVia | null = done ? (doneChanged ? (opts?.via ?? "tap") : before.doneVia) : null;
    const sentTo = done ? (doneChanged ? (opts?.sentTo ?? null) : before.sentTo) : null;
    const threadId = patch.threadId !== undefined ? (patch.threadId || null) : before.threadId;
    const threadName = patch.threadId !== undefined ? (patch.threadId ? (patch.threadName ?? before.threadName) : null) : (patch.threadName !== undefined ? (patch.threadName || null) : before.threadName);
    const project = patch.project !== undefined ? cleanTodoProject(patch.project) : before.project;

    const same =
      title === before.title && note === before.note && kind === before.kind && done === before.done &&
      threadId === before.threadId && threadName === before.threadName && project === before.project;
    if (same) {
      const lastCh = this.db.prepare("SELECT * FROM todo_changes WHERE todo_id = ? ORDER BY at DESC LIMIT 1").get(id) as any;
      const change = lastCh ? rowToTodoChange(lastCh) : this.recordTodoChange({ todoId: id, conversationId: opts?.conversationId ?? null, action: "change", title, kind, threadId, threadName, before, after: before, requestKey: opts?.requestKey ?? null, at: now });
      return { item: before, change };
    }

    const rev = before.revision + 1;
    this.db.prepare(
      `UPDATE todos SET revision = ?, kind = ?, title = ?, note = ?, done = ?, done_at = ?, done_via = ?, sent_to = ?,
       thread_id = ?, thread_name = ?, project = ?, updated_at = ? WHERE id = ?`,
    ).run(rev, kind, title, note, done ? 1 : 0, doneAt, doneVia, sentTo, threadId, threadName, project, now, id);
    const after = this.todo(id)!;
    const action: TodoChangeAction = doneChanged ? (done ? (opts?.via === "sent" ? "sent" : "done") : "reopen") : "change";
    const change = this.recordTodoChange({
      todoId: id, conversationId: opts?.conversationId ?? null, action, title: after.title, kind: after.kind,
      threadId: after.threadId, threadName: after.threadName, before, after, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item: after, change };
  }

  /** Mark a task done or reopen it (reopening a soft-deleted item also restores it). */
  setTodoDone(
    id: string,
    done: boolean,
    opts?: { via?: TodoDoneVia; sentTo?: string | null; conversationId?: string | null; requestKey?: string | null; now?: number },
  ): { item: TodoItem; change: TodoChange; unchanged: boolean } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior, unchanged: false };
      }
    }
    const before = this.todo(id);
    if (!before) return null;
    if (!done && before.deletedAt != null) {
      const restored = this.restoreTodo(id, { conversationId: opts?.conversationId, requestKey: opts?.requestKey, now });
      return restored ? { ...restored, unchanged: false } : null;
    }
    if (before.deletedAt != null) return null;
    if (before.done === done && (opts?.via !== "sent" || before.sentTo === (opts?.sentTo ?? null))) {
      const lastCh = this.db.prepare("SELECT * FROM todo_changes WHERE todo_id = ? ORDER BY at DESC LIMIT 1").get(id) as any;
      const change = lastCh ? rowToTodoChange(lastCh) : this.recordTodoChange({ todoId: id, conversationId: opts?.conversationId ?? null, action: done ? "done" : "reopen", title: before.title, kind: before.kind, threadId: before.threadId, threadName: before.threadName, before, after: before, at: now });
      return { item: before, change, unchanged: true };
    }
    const rev = before.revision + 1;
    const via: TodoDoneVia | null = done ? (opts?.via ?? "tap") : null;
    const sentTo = done ? (opts?.sentTo ?? null) : null;
    this.db.prepare(
      "UPDATE todos SET revision = ?, done = ?, done_at = ?, done_via = ?, sent_to = ?, updated_at = ? WHERE id = ?",
    ).run(rev, done ? 1 : 0, done ? now : null, via, sentTo, now, id);
    const after = this.todo(id)!;
    const action: TodoChangeAction = done ? (opts?.via === "sent" ? "sent" : "done") : "reopen";
    const change = this.recordTodoChange({
      todoId: id, conversationId: opts?.conversationId ?? null, action, title: after.title, kind: after.kind,
      threadId: after.threadId, threadName: after.threadName, before, after, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item: after, change, unchanged: false };
  }

  /** Soft-delete an item (kept 7 days in the Deleted fold; idempotent if already deleted). */
  deleteTodo(id: string, opts?: { conversationId?: string | null; requestKey?: string | null; now?: number }): { item: TodoItem; change: TodoChange; alreadyDeleted: boolean } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior, alreadyDeleted: true };
      }
    }
    const before = this.todo(id);
    if (!before) return null;
    if (before.deletedAt != null) {
      const lastCh = this.db.prepare("SELECT * FROM todo_changes WHERE todo_id = ? ORDER BY at DESC LIMIT 1").get(id) as any;
      const change = lastCh ? rowToTodoChange(lastCh) : this.recordTodoChange({ todoId: id, conversationId: opts?.conversationId ?? null, action: "remove", title: before.title, kind: before.kind, threadId: before.threadId, threadName: before.threadName, before, after: before, at: now });
      return { item: before, change, alreadyDeleted: true };
    }
    const rev = before.revision + 1;
    this.db.prepare("UPDATE todos SET revision = ?, deleted_at = ?, updated_at = ? WHERE id = ?").run(rev, now, now, id);
    const after = this.todo(id)!;
    const change = this.recordTodoChange({
      todoId: id, conversationId: opts?.conversationId ?? null, action: "remove", title: after.title, kind: after.kind,
      threadId: after.threadId, threadName: after.threadName, before, after, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item: after, change, alreadyDeleted: false };
  }

  /** Restore a soft-deleted item from the 7-day Deleted fold (idempotent if already active). */
  restoreTodo(id: string, opts?: { conversationId?: string | null; requestKey?: string | null; now?: number }): { item: TodoItem; change: TodoChange } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior };
      }
    }
    const before = this.todo(id);
    if (!before) return null;
    if (before.deletedAt == null) {
      const lastCh = this.db.prepare("SELECT * FROM todo_changes WHERE todo_id = ? ORDER BY at DESC LIMIT 1").get(id) as any;
      const change = lastCh ? rowToTodoChange(lastCh) : this.recordTodoChange({ todoId: id, conversationId: opts?.conversationId ?? null, action: "restore", title: before.title, kind: before.kind, threadId: before.threadId, threadName: before.threadName, before, after: before, at: now });
      return { item: before, change };
    }
    const rev = before.revision + 1;
    this.db.prepare("UPDATE todos SET revision = ?, deleted_at = NULL, updated_at = ? WHERE id = ?").run(rev, now, id);
    const after = this.todo(id)!;
    const change = this.recordTodoChange({
      todoId: id, conversationId: opts?.conversationId ?? null, action: "restore", title: after.title, kind: after.kind,
      threadId: after.threadId, threadName: after.threadName, before, after, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item: after, change };
  }

  /** Undo a recorded change (`TC-...`) by restoring its `before` snapshot (or soft-deleting a freshly added item). */
  undoTodoChange(changeId: string, opts?: { requestKey?: string | null; now?: number }): { item: TodoItem; change: TodoChange } | null {
    const now = opts?.now ?? Date.now();
    if (opts?.requestKey) {
      const prior = this.todoChangeByRequestKey(opts.requestKey);
      if (prior) {
        const cur = this.todo(prior.todoId) ?? prior.after;
        if (cur) return { item: cur, change: prior };
      }
    }
    const target = this.todoChange(changeId);
    if (!target) return null;
    const current = this.todo(target.todoId);
    if (!current) return null;
    if (target.action === "add" || !target.before) {
      const del = this.deleteTodo(target.todoId, { conversationId: target.conversationId, requestKey: opts?.requestKey, now });
      return del ? { item: del.item, change: del.change } : null;
    }
    const b = target.before;
    const rev = current.revision + 1;
    this.db.prepare(
      `UPDATE todos SET revision = ?, kind = ?, title = ?, note = ?, done = ?, done_at = ?, done_via = ?, sent_to = ?,
       deleted_at = ?, thread_id = ?, thread_name = ?, project = ?, updated_at = ? WHERE id = ?`,
    ).run(
      rev, b.kind, b.title, b.note, b.done ? 1 : 0, b.doneAt, b.doneVia, b.sentTo,
      b.deletedAt, b.threadId, b.threadName, b.project, now, current.id,
    );
    const after = this.todo(current.id)!;
    const reverseAction: TodoChangeAction =
      target.action === "remove" ? "restore" :
      target.action === "done" || target.action === "sent" ? "reopen" :
      target.action === "reopen" ? "done" : "change";
    const change = this.recordTodoChange({
      todoId: after.id, conversationId: target.conversationId, action: reverseAction, title: after.title, kind: after.kind,
      threadId: after.threadId, threadName: after.threadName, before: current, after, requestKey: opts?.requestKey ?? null, at: now,
    });
    return { item: after, change };
  }
}

const rowToTodo = (r: any): TodoItem => ({
  id: r.id,
  revision: Number(r.revision ?? 1),
  kind: r.kind === "note" ? "note" : "task",
  title: r.title,
  note: r.note ?? null,
  done: Number(r.done) === 1,
  doneAt: r.done_at ?? null,
  doneVia: r.done_via === "tap" || r.done_via === "voice" || r.done_via === "sent" ? r.done_via : null,
  sentTo: r.sent_to ?? null,
  deletedAt: r.deleted_at ?? null,
  threadId: r.thread_id ?? null,
  threadName: r.thread_name ?? null,
  project: cleanTodoProject(r.project),
  callId: r.call_id ?? null,
  callAt: r.call_at ?? null,
  quote: r.quote ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const rowToTodoChange = (r: any): TodoChange => ({
  id: r.id,
  todoId: r.todo_id,
  conversationId: r.conversation_id ?? null,
  action: r.action as TodoChangeAction,
  title: r.title,
  kind: r.kind === "note" ? "note" : "task",
  threadId: r.thread_id ?? null,
  threadName: r.thread_name ?? null,
  before: typeof r.before_json === "string" ? JSON.parse(r.before_json) : null,
  after: typeof r.after_json === "string" ? JSON.parse(r.after_json) : null,
  at: r.at,
});

const rowToPurpose = (r: any): ThreadPurpose => ({
  itemId: r.item_id, firstAsk: r.first_ask ?? null, firstAskAt: r.first_ask_at ?? null, complete: Number(r.complete) === 1, startedAt: r.started_at ?? null,
  purpose: r.purpose ?? null, about: r.about ?? null, by: r.made_by === "user" || r.made_by === "model" ? r.made_by : null, madeAt: r.made_at ?? null,
});

/** A turn with each claim that didn't happen replaced by its correction (appended when the words can't be found). */
function withCorrections(text: string, corrected: { said: string; note: string }[]): string {
  let out = text;
  for (const c of corrected) out = c.said && out.includes(c.said) ? out.replace(c.said, `[${c.note}]`) : `${out} [${c.note}]`;
  return out;
}

/** A kept reply with why it waits (`kept_waiting`), when it does. */
const KEPT = "SELECT k.*, w.waiting AS waiting, b.bound AS bound FROM kept k LEFT JOIN kept_waiting w ON w.id = k.id LEFT JOIN kept_bound b ON b.id = k.id";

const rowToKept = (r: any): KeptReply => ({
  id: r.id, threadId: r.thread_id, threadName: r.thread_name, project: r.project, text: r.text, note: r.note ?? null, draftId: r.draft_id ?? null,
  conversationId: r.conversation_id, keptAt: r.kept_at, ...(r.waiting === "faceid" ? { waiting: "faceid" as const } : {}), ...boundOf(r.bound),
});

function boundOf(raw: unknown): Pick<KeptReply, "audit" | "questionId" | "replyPrompt" | "questionKey" | "guard"> {
  if (typeof raw !== "string") return {};
  try {
    const b = JSON.parse(raw);
    const audit = b?.audit && Array.isArray(b.audit.threadIds) && typeof b.audit.scope === "string" ? { threadIds: b.audit.threadIds.filter((x: unknown): x is string => typeof x === "string"), scope: b.audit.scope } : null;
    const replyPrompt = readReplyPrompt(b?.replyPrompt);
    const bound = { ...(replyPrompt !== undefined ? { replyPrompt } : {}), ...(typeof b?.questionKey === "string" ? { questionKey: b.questionKey } : {}) };
    return { ...(audit ? { audit } : {}), ...(typeof b?.questionId === "string" ? { questionId: b.questionId } : {}), ...bound, ...(b?.guard && typeof b.guard === "object" ? { guard: b.guard as MemberSnap } : {}) };
  } catch {
    return {};
  }
}

function rowToProposal(r: any): Proposal {
  return {
    id: r.id, conversationId: r.conversation_id, action: r.action, targets: JSON.parse(r.targets), fields: JSON.parse(r.fields),
    readback: r.readback, mustHear: JSON.parse(r.must_hear), createdFrom: r.created_from, expiresAt: r.expires_at,
    state: r.state, createdAt: r.created_at, result: r.result,
  };
}
