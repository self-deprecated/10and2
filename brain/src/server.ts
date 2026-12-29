// HTTP for the desk page (and later the phone): exchange an SDP offer for a session, stop it,
// and inspect the briefing and recent changes.
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import type { Files } from "./files.ts";
import { dirname, join } from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { attachConnectors, type ConnectorMachine } from "./connectors.ts";
import type { Config } from "./config.ts";
import { defaults, MAX_MINUTES_CAP, type Settings } from "./settings.ts";
import type { Beat, CallEvent, Calls } from "./calls.ts";
import { headTail, homeNeedsYou, isNew, offlineOf, questionKey, setStaleAfterDays, staleAfterDays, staleAfterOf, type BriefingView } from "./briefing.ts";
import { TAP, type KeptReply, type Proposal, type Seen, type Store, type TodoItem } from "./store.ts";
import { cleanTodoProject, projectFromThread, todoProjects } from "./todos.ts";
import { driftOf, type MemberSnap } from "./decisions.ts";
import { markRead, markThrough, newReplies, syncVisits } from "./reads.ts";
import { WatchedReplies } from "./updates.ts";
import { docIdOf, inRange, masked, prepare, prepareDocument, prepareReplies, readingInHand, shownReplies, type DocumentsReading, type ReadingStyle } from "./reading.ts";
import { BRIEFING_ITEM, briefingHeard, prepareBriefing, prepareReplyWalkReading, replyWalkHeard, type BriefingWriter } from "./briefing-reading.ts";
import { chunkReply } from "./walk.ts";
import { accountLetThrough, accountScope, firewallOf, haltDeckCommits, LET_THROUGH_KEY, loadModes, MODE_SCOPES, modesNow, openModes, popTo, saveModes, SCOPE_KEY } from "./modes.ts";
import { briefingReadings } from "./brief-me.ts";
import { REALTIME_READER } from "./models.ts";
import { CONVERSATION_VOICES, READING_VOICES, REALTIME_READING_VOICES, readingSexes } from "./voice/voices.ts";
import { isReadingOff, type Speech } from "./voice/speech.ts";
import { awaitingSubagents, holdAfter, keptListed, namedItems, recordNames, setNotify, setStar, type ToolDeps, type Watched } from "./voice/tools.ts";
import { followNewFrom, followNewOf, isNotify, notifyOf, setFollowNew } from "./follow.ts";
import { NOT_FROM_NOTE } from "./levels.ts";
import { wakeWordOf } from "./voice/wakeWord.ts";
import { callBackHangUpOf, newThreadPromptOf, spokenDetailOf, threadNamesOf, type CallBackHangUp, type NewThreadPrompt, type SpokenDetail, type ThreadNames } from "./voice/prompts.ts";
import { callLanguageOf, type CallLanguage } from "./voice/language.ts";
import { attachSession, createWebRtcSession, type LiveConn, type OpenSocket, type SessionAnswer, type ProviderTiming } from "./voice/live.ts";
import { ROLL_LATE } from "./voice/endPolicy.ts";
import { endsCall, phoneGoesOn, type EndReason } from "./voice/endReason.ts";
import type { Hangups } from "./voice/hangups.ts";
import type { Recordings } from "./voice/recording.ts";
import { REPORT_SESSION, REPORT_SOURCES, type Flags, type ReportSource } from "./flags.ts";
import { buildSessionConfig, heldTold, RECALL_DAYS, resolveStartupPolicy, VoiceSession, type Conversations, type Greeting, type KeptDraft, type Opening, type OpeningNews, type ReadOut } from "./voice/session.ts";
import { CallView, type CallRecord } from "./voice/callview.ts";
import { describe, realClock, spokenHost, type Clock, type Timer } from "./util.ts";
import { LET_RUN, NO_LONGER as HELD_NO_LONGER, toldNo } from "./held-lines.ts";
import { watermark } from "./callback-reports.ts";
import { ATTACHMENT_BYTES, isQuestionId, MAX_QUESTION_ID, readAttachments, replyPromptOf, sameReplyPrompt, type Attachment, type Receipt, type ReplyPrompt, type Report, type WorkItem } from "./adapter.ts";
import { currentGroup, threadGroups } from "./thread-groups.ts";
import { offlineFor } from "./offline.ts";
import { passOver, passReplied, testsFirst, testsOf, type PassRun } from "./receipts.ts";
import { newThreadDefaultsOf, placeParts, spokenPlaces, type NewThreadDefaults } from "./places.ts";
import { codingModels } from "./thread-models.ts";
import { callbackTraceId, type ConsentHolder, type Props } from "./analytics.ts";
import { recentDrives, summarize, summaryText } from "./drives.ts";
import { assemble, dictatedParts, DRAFT_MAX, draftStateOf, isNewThread, isQuestionKey, mentionedPlaces, newThreadName, newThreadTarget, parseDraft, parseNewThread, placedTarget, REPLY_PARTS_MAX, tappedReplies, tappedReply, tappedWords, wordCount, type Draft, type NewThread } from "./drafts.ts";
import { ANSWERED as ANSWERED_NOTE, approvedOf, confirmOf, MOVED_ON, parseUntil, placeOptions, READBACK_ALL, RETRY_MS, tapVia, trackChange, WRITE_OFFLINE, type ConfirmLevels, type KeepReplies, type TapAction } from "./proposals.ts";
import { accessLine } from "./later-lines.ts";
import { SHOWN, timeline, timelineQuery } from "./timeline.ts";
import { vocabularyRoute } from "./vocabulary.ts";
import type { RecordSpend } from "./spend.ts";
import { keepsThroughStop, savePhoneZone, TEST_RING, TEST_RING_IN_MS, type PhoneInput, type Ringer } from "./ring.ts";
import type { Choices, Engine } from "./engine.ts";
import type { Boards } from "./board.ts";
import { armable, CARD, SHEET, SIRI_NOTES_OFF, WHENS } from "./watch-card.ts";
import { helloNews, notWrittenLine, quotable, type ReachOut } from "./reach.ts";
import { agentRingDevices, type AgentRingSettings, isAgentTimedReachOut, readAgentRing, resumeAgentRing, saveAgentRing, SignalRouter, validateAgentRingPatch } from "./agent-ring.ts";
import { headOf } from "./rules.ts";
import { AUTO_PREFIX, checkSpec, parseRule, RULE_OPTIONS, specFromSheet, type SpecContext } from "./automations.ts";
import type { LoopMode, Wait } from "./waits.ts";
import { spokenLength, validZone } from "./zone.ts";
import { confirmUnder, privacyFrom, privacyOf, setPrivacy } from "./privacy.ts";
import { isAt, NO_LONGER_WAITING, type At } from "./faceid.ts";
import { rulesRoute } from "./rules-routes.ts";
import { batchProject, DICTATE_AT_ONCE, DICTATION_MAX, RECENT_MS, routeDictation, selected as batchSelected, splitGishgallop, type BatchItem, type DictateBatch, type DictateModel, type RecentAct, type RouteThread } from "./dictate-split.ts";
import { claimItems, settleItem, stalled, type StartOutcome } from "./dictate-items.ts";
import { cleanTitle } from "./titles.ts";
import { skillsRoute } from "./skills-routes.ts";
import { preferencesRoute } from "./preferences.ts";
import { contextOf, contextRoute } from "./user-context.ts";

/**
 * What a 503 says while the reading voice is switched off (settings `readingEngine`): the phone reads it in its own
 * voice, and shows this under a voice sample.
 */
export const READING_OFF = "The natural voice is off for now; your phone's voice reads instead.";

/** A session request that can't go ahead, for a reason the phone shows the user. */
class Refused extends Error {}
class DeviceRevoked extends Error {}

export const stagedCallback = (body: { mode?: unknown; staged?: unknown } | null) => body?.mode === "callback" && body.staged === true;
export const CALL_IN_PROGRESS = "A call is already in progress.";

/** Answering the test call as a call (a phone that doesn't know it): refused, real or demo, with this. */
const TEST_CALL_ANSWERED = "That was a test call. Ring Me Back is working.";

export type ServerDeps = ToolDeps & {
  clock?: Clock;
  conversations: Conversations;
  connectors?: ConnectorMachine[];
  /** Records every session as OpenAI creates it, and hangs it up until OpenAI confirms it's over. */
  hangups: Hangups;
  log: (m: string) => void;
  refresh: () => Promise<void>;
  /** Keep an unfinished refresh alive after an early answer on a host that can suspend between requests. */
  waitUntil?: (work: Promise<void>) => void;
  /** Records each session's events, when recording is on. */
  recordings?: Recordings;
  /**
   * The account's analytics consent, which this server takes from each request as it arrives (contracts §5): Lattice's.
   * A cloud brain's object takes it itself, so it's not given there.
   */
  consent?: ConsentHolder;
  /** Whether this account keeps its own call audio (a tester who switched it on; the cloud only). */
  keepCallAudio?: () => boolean;
  /** Writes the moments the user flags in a call ("debug this") for review. */
  flags?: Flags;
  /**
   * The models a dictation outside a call is routed and split with (dictate-split.ts): on Lattice the account's own
   * key, in the cloud while it can pay and is within its budget. Without them, it's worked out in code.
   */
  dictate?: { route?: DictateModel; split?: DictateModel };
  /** Creates the GPT-Live session; tests swap in a fake. */
  createSession?: (...args: Parameters<typeof createWebRtcSession>) => Promise<SessionAnswer & Partial<ProviderTiming>>;
  /** Attaches the sideband to a session that exists (after a restart, `reattach`); tests swap in a fake. */
  attachSession?: (sessionId: string, log: (m: string) => void, track: { close: (id: string) => void }, openSocket: OpenSocket) => Promise<LiveConn>;
  /** Which brain this is (`brainRev`): reported with the state, and in each session's recording, flags and log. */
  brainRev?: string;
  /** Opens the sideband's WebSocket: `ws` on Node, the Worker's own in a Durable Object. Tests with `createSession` need none. */
  openSocket?: OpenSocket;
  /** Where the phone's logs are kept: next to the database on Lattice, in R2 in the cloud. Without, they're refused. */
  files?: Files;
  /** Where a session's recording is, for analytics (contracts §5): `r2:<key>` in the cloud; Lattice's when not given. */
  recordingRef?: (sessionId: string) => string;
  /** The caller was checked before the request got here (the cloud's Worker), so no access code is asked for. */
  authenticated?: boolean;
  /** A demo world (demo/world.ts): the machine its threads are on, as the phone shows it. */
  demo?: { machine: string };
  /** Hosts without local work can supply the account's own computer names for Home. */
  threadMachines?: () => string[];
  /**
   * The cloud's minutes meter (contracts §4): each session's cumulative billed seconds, debited once each under the
   * allowance and rates in the call's settings, faster in fast mode (`fast`: the backend in the priority tier); `out`
   * ends the call with a goodbye. Lattice and demo worlds have none.
   */
  meter?: { voice(sessionId: string, seconds: number, settings: Settings, fast: boolean): { out: boolean } | Promise<{ out: boolean }> };
  /**
   * A hard cap on every session (the cloud's anonymous demo drive): Driver says goodbye before it and the call ends at it.
   * By session (a signed-in free demo call's, set by the host once the session is made): read at each of its checks.
   */
  capMs?: number | ((sessionId: string) => number | undefined);
  /** Records what each session costs (spend.ts): its billed seconds and its backend's tokens, in the account's store. */
  spent?: RecordSpend;
  /** 10 & 2 Ops' registry of calls (calls.ts): the cloud's; Lattice has none. */
  calls?: Calls;
  /** The settings anything starting now goes by: the cloud's, from Ops (docs/launch/ops-app.md §4.3); else git's. */
  settings?: () => Settings;
  /** Writes the spoken briefing's script (`POST /api/briefing`); without it, or when it fails, it's put together from the cards. */
  writeBriefing?: BriefingWriter;
  /**
   * Each reading voice's sample (`GET /api/voices/sample`), free to the user: the cloud's is on Driver's key, kept once
   * for every account. Without it, `speech` makes them (Lattice: its own key, its own cache).
   */
  samples?: Pick<Speech, "audio">;
  /** Rings the phone when a wait it isn't holding for is over (ring.ts): the cloud's, with a push key. */
  ringer?: Ringer;
  /** The engine (engine.ts): following, reach-outs and their deliveries. The real brain's; demo worlds have none. */
  engine?: Engine;
  /** Keeps the lock screen's board current while something is watched (board.ts, stage 5): the cloud's, with a push key. */
  boards?: Boards;
  /**
   * Whether this account may use Fast mode now (the cloud's: its plan's level or its own key, cloud/src/plan.ts
   * `Level.fastMode`): without, the phone's Fast mode is ignored. Lattice has none, so it's always allowed there.
   */
  fastMode?: () => boolean;
  /**
   * The account's context file (user-context.ts) where this world's store doesn't keep it: the cloud's Demo object, as
   * the account's brain sent it with the call. Without, the account's own store's (`api`'s `own`, Lattice's demo too).
   */
  userContext?: () => string;
};

/** An older phone's Memory window (`memoryDays`) as the days a call recalls: 0 to 30, as Memory kept them. */
const legacyRecallDays = (days: unknown) => Math.min(Math.max(Math.round(Number(days)) || 0, 0), 30);

/**
 * The days a session recalls: as kept; for one kept before Memory was taken out (9 December), its `memoryDays` (0 for
 * Memory off); for one kept between, `recall` false for none; else `RECALL_DAYS`.
 */
export const recallDaysOf = (made: { recallDays?: number; recall?: boolean; memoryDays?: number }) =>
  made.recallDays ?? (made.memoryDays !== undefined ? legacyRecallDays(made.memoryDays) : made.recall === false ? 0 : RECALL_DAYS);

/** Makes a fresh demo world: each demo starts from the same workspace. */
export type DemoWorlds = () => Promise<ServerDeps & { close(): Promise<void> }>;

type RequestContext = {
  authMs?: number; doPreambleMs?: number; otherWorld?: Promise<"idle" | "busy" | "unavailable">;
  /** Business authenticates the phone outside the brain. Recheck after waits, before the call can start. */
  device?: { id: string; valid: () => boolean };
};
type RequestTiming = RequestContext & { arrival: number };
type OpeningTiming = RequestTiming & { traceId?: string; queueMs: number; caughtUpMs: number; openingReadsMs: number };

function validDevice({ device }: RequestContext) {
  // An unavailable directory must never leave a provider connection open after a failed check.
  try { return !device || device.valid(); } catch { return false; }
}

function requireDevice(context: RequestContext) {
  if (!validDevice(context)) throw new DeviceRevoked();
}

/** One world's API (the real brain's, or a demo's): every `/api/` route, past the access checks. */
type Api = {
  handle(req: Request, url: URL, timing: RequestTiming, body?: any): Promise<Response>;
  /** Ends its live session, if any: another world's is starting (one person, one live session). */
  closeActive(): void;
  /** Ends only a call from this phone, including one still connecting or ringing. */
  closeDevice(deviceId: string): void;
  /** A computer was removed from the account: what its agents and scripts still ask is called off. */
  forgetComputer(deviceId: string): void;
  /** After a restart: takes back the session the last run left live, if it can; returns the ids it took. */
  reattach(): Promise<string[]>;
  /** Whether this world has had conversation `id`, or a watch waits to call into it. */
  knows(id: string): boolean;
  /** The live session in memory, for the registry's heartbeat; null when there's none. */
  heartbeat(): Beat | null;
  busy(): boolean;
  canEvict(): boolean;
  /** Ends only session `id`, for staff or a start whose SDP couldn't be delivered. */
  closeSession(id: string, reason?: "stopped_before_start"): "ended" | "not_current";
  close(): Promise<void>;
};

/** A spec naming a thread that isn't one of the caller's open threads (automations.ts `checkSpec`). */
const GONE = "That thread isn't open any more.";
const TOO_BIG = `Files can be ${ATTACHMENT_BYTES >> 20} MB at most.`;
const BAD_FILES = "Those files can't be sent.";
/** Files passed on to computers at once, each held whole meanwhile: well within a Durable Object's 128 MB. */
const PUTTING_UP_MAX = 4;
/** Room for a dictated reply (drafts.ts `DRAFT_MAX`) alongside the SDP offer. */
const MAX_BODY = 128 * 1024;
/** Already delivered notifications can have the full item ID, ":q:" and the original question ID. */
const MAX_REACH_OUT = 300 + 3 + MAX_QUESTION_ID;
const CONVERSATION_ID = /^[\w-]{8,64}$/;
/** How far back `GET /api/usage` counts. */
const USAGE_DAYS = 30;
/**
 * A Start within this long of the last conversation's last session rejoins it, rather than begin a new one: the user
 * stopping and starting again, or a reading or dictation it handed off ending, isn't the end of a conversation.
 */
const REJOIN_MS = 30 * 60_000;
/** How long a refresh may hold the request before the caller gets the briefing as it stands. */
const REFRESH_WAIT_MS = 10_000;
/** A nearly finished refresh can answer just once, without an extra trip for the phone. */
const QUESTION_GRACE_MS = 80;
/** Prefer a summary with answer buttons. A lone question might otherwise wait for every other report. */
const PREVIEW_GRACE_MS = 300;
/** How long bringing the briefing up to date (`Briefing.catchUp`, no model call) may hold a call's start. */
const CATCH_UP_MS = 3_000;
/** What's read out or listed whole, asked first of a brain just woken, waits this long for its waking read (`Briefing.woken`). */
const WOKEN_MS = 3_000;
/** Home and the Timeline show what there is after this long: their next check has the rest. */
const HOME_WOKEN_MS = 300;
/** The provider's WebRTC initialization minimum, used when a staged session ends without a usage count. */
const STAGED_FALLBACK_BILLED_S = 15;

/** What an error's status means, for the phone's logic (docs/launch/contracts.md §1); `error` is for people. */
const CODES: Record<number, string> = { 400: "bad_request", 401: "sign_in", 402: "out_of_credits", 403: "forbidden", 404: "not_found", 409: "refused", 410: "expired", 429: "slow_down" };

function send(status: number, body: unknown): Response {
  const coded = status >= 400 && body && typeof body === "object" && !("code" in body) ? { ...body, code: CODES[status] ?? "server" } : body;
  return new Response(JSON.stringify(coded), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** A cache hit needs no provider spend. Report a limit only if synthesis was actually refused. */
function speechFailure(e: unknown, log: ServerDeps["log"], sample = false): Response {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "daily_spend_limit") return send(402, { error: "Daily AI spend limit reached. Try again tomorrow.", code });
  if (code === "out_of_credits") return send(402, { error: (e as Error).message, code });
  if (isReadingOff(e)) return send(503, { error: READING_OFF });
  log(`${sample ? "voice sample" : "speech"}: ${describe(e)}`);
  return send(502, { error: sample ? "Couldn't play that voice. Try again." : "The reading voice failed; try again or use the phone's voice" });
}

/** Strong ETag for a serialized JSON payload (first 16 hex chars of SHA-256). */
export function etagOf(text: string): string {
  return `"${createHash("sha256").update(text).digest("hex").slice(0, 16)}"`;
}

/** Whether `If-None-Match` matches `etag` (handles exact, weak `W/`, and comma-separated tag lists). */
export function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  const want = etag.replace(/^W\//, "");
  return header.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || t.replace(/^W\//, "") === want;
  });
}

/**
 * JSON response with an `ETag` and `Cache-Control: private, no-cache`, answering `304 Not Modified` when the
 * caller's `If-None-Match` matches. Pass `etagInput` when a volatile field (such as `ageMs`) should not bust the ETag.
 */
export function sendConditional(req: Request, status: number, body: unknown, etagInput?: unknown): Response {
  const text = JSON.stringify(body);
  const etag = etagOf(etagInput === undefined ? text : JSON.stringify(etagInput));
  if (status === 200 && matchesEtag(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag, "cache-control": "private, no-cache", vary: "accept-encoding" } });
  }
  return new Response(text, { status, headers: { "content-type": "application/json", etag, "cache-control": "private, no-cache", vary: "accept-encoding" } });
}

/**
 * The sheet's choices in a request (`POST /api/rules`, `PUT /api/rules/:id`; docs/launch/engine.md §11 stage 5), each
 * only when given, or why they can't be read.
 */
export function choicesOf(body: any): Choices | string {
  const c: Choices = {};
  if (body.when !== undefined) {
    if (!(WHENS as readonly unknown[]).includes(body.when) && body.when !== "declared_done") return "when must be replies, tests, fails, trouble or declared_done";
    c.when = body.when;
  }
  if (body.then !== undefined) {
    if (body.then !== "call" && body.then !== "notify") return "then must be call or notify";
    c.then = body.then;
  }
  if (body.notBefore !== undefined) {
    if (body.notBefore !== null && !(typeof body.notBefore === "number" && Number.isFinite(body.notBefore))) return "notBefore must be a time (ms since 1970) or null";
    c.notBefore = body.notBefore;
  }
  if (body.forMs !== undefined) {
    if (!(typeof body.forMs === "number" && Number.isFinite(body.forMs) && body.forMs >= 60_000)) return "forMs must be a length of a minute or more (ms)";
    c.forMs = body.forMs;
  }
  return c;
}

/** A request's body, read no further than `most` bytes: null when there's more, whatever its headers say. */
async function readBytes(req: Request, most: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > most) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  for (let next = await reader?.read(); next && !next.done; next = await reader!.read()) {
    size += next.value.byteLength;
    if (size > most) { await reader!.cancel().catch(() => {}); return null; }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return bytes;
}

async function readJson(req: Request): Promise<any> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) throw new Error("body too large");
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY) throw new Error("body too large");
  let bytes: Uint8Array;
  const encoding = req.headers.get("content-encoding")?.toLowerCase().trim();
  if (encoding === "gzip" && raw.byteLength > 0) {
    const stream = new Response(raw).body!.pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY) {
        await reader.cancel().catch(() => {});
        throw new Error("body too large");
      }
      chunks.push(value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  } else {
    bytes = new Uint8Array(raw);
  }
  return JSON.parse(new TextDecoder().decode(bytes) || "{}");
}

/** A request's method and headers as the checks below read them, header names in lower case (as `node:http` has them). */
type Headed = { method?: string; headers: Record<string, string | string[] | undefined> };
const headed = (req: Request): Headed => ({ method: req.method, headers: Object.fromEntries(req.headers) });

function authorized(req: Headed, code: string): boolean {
  if (!code) return true;
  const given = Buffer.from(String(req.headers["x-driver-access"] ?? ""));
  const want = Buffer.from(code);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * A proxy in front of a loopback brain (Tailscale Serve) makes every tailnet request look local. Without an access
 * code those would be open, so the brain refuses them.
 */
export function proxiedWithoutCode(req: Pick<Headed, "headers">, code: string): boolean {
  return !code && (req.headers["x-forwarded-for"] !== undefined || req.headers["tailscale-user-login"] !== undefined);
}

/**
 * Any web page the user visits can POST to a loopback server. A JSON content type forces a CORS
 * preflight (which this server never approves), and browsers mark cross-site requests outright. PUT and DELETE are
 * always preflighted, and are refused when a browser marks them too; a phone's bodiless DELETE carries no content type.
 */
export function sameSite(req: Headed): boolean {
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "DELETE") return true;
  const site = String(req.headers["sec-fetch-site"] ?? "");
  if (site === "cross-site" || site === "same-site") return false;
  return req.method !== "POST" || String(req.headers["content-type"] ?? "").startsWith("application/json");
}

/**
 * A page on any site can point its own name at 127.0.0.1 (DNS rebinding), and the browser then calls a loopback brain
 * same-origin under that name, past `sameSite`. With no access code, only a loopback name is answered (NEON-6).
 */
export function reboundWithoutCode(req: Pick<Headed, "headers">, code: string): boolean {
  return !code && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host ?? ""));
}

/**
 * The phone's build, as it sends it with every request (`x-driver-build`, "1.4 (57)"), or null from an older phone or
 * the desk page. Only what a build can be made of, so it can't break a log line or a flag's Markdown.
 */
export const phoneBuildOf = (req: Pick<Headed, "headers">) =>
  String(req.headers["x-driver-build"] ?? "").replace(/[^\w.()+: -]/g, "").trim().slice(0, 64) || null;

/** Most of one test run's log kept: a phone stuck sending can't fill the disk. */
const TEST_LOG_MAX = 5 * 1024 * 1024;

/**
 * Appends lines `from` onwards (counted as the phone counts them) to a test run's log, skipping any it already has (a
 * retry after a lost answer). Returns how many lines it has, which is where the phone sends from next: after a gap,
 * nothing is added and the phone sends again from there. Readable only by the brain's user, like recordings.
 */
export async function appendTestLog(files: Files, path: string, from: number, text: string): Promise<number> {
  const kept = await files.read(path);
  if (!kept) await pruneTestLogs(files, path.slice(0, path.lastIndexOf("/")));
  const old = kept ? new TextDecoder().decode(kept) : "";
  const have = old ? old.split("\n").length - 1 : 0;
  const lines = text.split("\n");
  if (have < from || have >= from + lines.length || (have > 0 && (kept?.length ?? 0) > TEST_LOG_MAX)) return have;
  await files.write(path, old + lines.slice(have - from).map((l) => `${l}\n`).join(""));
  return from + lines.length;
}

/** The most of a report from the app (Settings → Help → Report a problem) that's kept. */
const REPORT_MAX = 4000;
/** Reports kept a day (UTC) per account, and where today's count is kept (`{ day, n }`). */
const REPORTS_PER_DAY = 10;
const REPORTS_KEY = "reports_day";

/** Where each of the phone's logs is kept, among the brain's files. */
const LOG_DIRS: Record<string, string> = { "/api/diagnostics/reading-test": "reading-tests", "/api/diagnostics/log": "phone-logs" };

/** A new run's log: those older than a month go, and only the newest 200 runs are kept. */
async function pruneTestLogs(files: Files, dir: string, now = Date.now()) {
  const logs = (await files.list(dir)).filter((f) => f.path.endsWith(".log")).sort((a, b) => b.at - a.at);
  for (const [i, l] of logs.entries()) if (i >= 199 || now - l.at > 30 * 86_400_000) await files.remove(l.path);
}

/**
 * The phone's Fast mode (Settings → Fast mode): "conversations" puts the voice backend in it, "all" the rewrite a
 * reading waits on too. Anything else, an older phone that sends nothing, and an account whose level hasn't it
 * (`allowed`, `ServerDeps.fastMode`), is off.
 */
const fastOf = (body: any, allowed: boolean) => ({ conversations: allowed && (body.fast === "conversations" || body.fast === "all"), readings: allowed && body.fast === "all" });

/**
 * What a reply to a thread does in a call, dictated or worded by Driver (the phone's setting, `KeepReplies`). An older
 * phone, which sends nothing and can't show kept replies, gets "send", as before.
 */
const keepRepliesOf = (body: any): KeepReplies => (body.keepReplies === "ask" || body.keepReplies === "keep" ? body.keepReplies : "send");

/**
 * An alert token: any even number of hex digits up to 512, since a Simulator's are longer than a phone's and Apple says
 * not to assume a length (docs/launch/engine.md §11, item 6).
 */
const alertTokenOf = (x: unknown) => (typeof x === "string" && /^(?:[0-9a-f]{2}){1,256}$/i.test(x) ? x : null);

/** An APNs VoIP token (hex) or an Android FCM registration token (URL-safe chars plus `:`). */
const apnsTokenOf = (x: unknown) => (typeof x === "string" && /^[0-9a-f]{64,200}$/i.test(x) ? x : null);
const fcmTokenOf = (x: unknown) => (typeof x === "string" && /^[A-Za-z0-9_.:-]{20,512}$/.test(x) ? x : null);
const ringTokenOf = (x: unknown, env: unknown) => (env === "fcm" ? fcmTokenOf(x) : apnsTokenOf(x));

/**
 * The phone's IANA zone ("Europe/Copenhagen"), as it sends it with `/api/phone` and `/api/session`; undefined for none,
 * and for one this runtime doesn't know, so the last good one is kept (stage 3.8; Fable, topic 15).
 */
const tzOf = (x: unknown) => validZone(x) ?? undefined;

/**
 * The sign-in session a request was made in (Clerk's `sid`, "sess_…"), as the Worker sets `x-driver-session` from the
 * token it verified; null on Lattice, or when it's not one.
 */
export const sessionOf = (req: Pick<Headed, "headers">) => {
  const sid = String(req.headers["x-driver-session"] ?? "");
  return /^sess_[A-Za-z0-9]{1,64}$/.test(sid) ? sid : null;
};

/** `POST /api/phone`'s body as the record takes it, or why it can't be. */
function phoneInputOf(body: any, install: string | null, token: string | null): PhoneInput | string {
  if (body.env !== "sandbox" && body.env !== "production" && body.env !== "fcm") return "a push token and its environment (sandbox, production or fcm)";
  if (body.install !== undefined && !install) return "install must be the app's own id";
  const alertToken = alertTokenOf(body.alertToken);
  if (body.alertToken !== undefined && !alertToken) return "alertToken must be the phone's alert token (hex)";
  if (body.token !== undefined && !token) return body.env === "fcm" ? "token must be the phone's FCM token" : "token must be the phone's VoIP token (hex)";
  if (!token && !alertToken) return "a push token and its environment (sandbox, production or fcm)";
  if (!install && !token) return "a push token and its environment (sandbox, production or fcm)";
  const tz = tzOf(body.tz);
  return {
    install, env: body.env, ...(token ? { token } : {}), ...(alertToken ? { alertToken } : {}),
    ...(typeof body.notifications === "boolean" ? { notifications: body.notifications } : {}), ...(tz ? { tz } : {}), ...(typeof body.car === "boolean" ? { car: body.car } : {}),
    // Whether this build registers the write categories (Fable's 4-K) and honors `connectOnAnswer` (agent-cli.md §5).
    ...(install ? { writes: body.writes === true, connectOnAnswer: body.connectOnAnswer === true } : {}),
  };
}

/**
 * How Driver opens a call the user started, new or rejoined (the phone's setting, `Greeting`): "hello" unless the phone
 * asks for "news" (21 November) or "silent" (Tone only, 28 November); an older phone, or anything else, "hello".
 */
const greetingOf = (body: any): Greeting => (body.greeting === "news" || body.greeting === "silent" ? body.greeting : "hello");
/** Whether a short hello says there's untold news (the phone's `announceNewsOnStart`); an older phone sends none: as before, it does. */
const announceOf = (body: any): boolean => body.announceNewsOnStart !== false && body.announceNewsOnStart !== "false";

/** The most kept replies one Send all sends. */
const SEND_ALL_MAX = 50;
const FIXED_CHOICE = "That draft answers the thread's question with one of its own choices. Send it on its own, as it is.";

/** How linked documents are handled with readings: "offer" (default), "after", or "off". */
const documentsOf = (v: unknown): DocumentsReading => (v === "after" || v === "off" ? v : "offer");

/** How the phone asks for replies to be read: `style` is "adapted" or as written, `leadIn` "prompt" or "none". */
const styleOf = (body: any, style: unknown, fastAllowed: boolean): ReadingStyle => ({
  skipCode: body.skipCode === true || body.skipCode === "true",
  adapted: style === "adapted",
  ...(body.separateReplies === true || body.separateReplies === "true" ? { separateReplies: true } : {}),
  leadIn: body.leadIn === "prompt" ? "prompt" : "none",
  fast: fastOf(body, fastAllowed).readings,
  ...(body.documents !== undefined ? { documents: documentsOf(body.documents) } : {}),
});

/**
 * One world's API: the real brain's, or a demo world's. `own`: the user's own store, for what's theirs in a demo world
 * too (how long a question may wait before it's stale, `GET /api/account`).
 */
function api(cfg: Config, deps: ServerDeps, creates: { count: number; /** Files on their way through, of both worlds. */ puttingUp: number }, own: Pick<Store, "get"> & Partial<Pick<Store, "set">> = deps.store): Api {
  const updates = new WatchedReplies(deps);
  const brainRev = deps.brainRev ?? "dev";
  /** Fast mode may be used now: the account's level (`ServerDeps.fastMode`), and never in a demo world. */
  const fastAllowed = () => !deps.demo && (deps.fastMode?.() ?? true);
  const signalStore = { get: (k: string) => own.get(k), set: (k: string, v: string) => (own.set ? own.set(k, v) : deps.store.set(k, v)) };
  /** The account's context file now, in a demo world too (`GET /api/context` is always the account's). */
  const userContextNow = () => deps.userContext?.() ?? contextOf(own).text;
  /** The settings a call starting now gets. */
  const current = (): Settings => deps.settings?.() ?? defaults(cfg);
  /**
   * The phone is showing the briefing (a page of it): what changed while nobody looked is summarized, in the background,
   * and the next look has it (briefing.ts `look`).
   */
  const look = () => void deps.briefing.look().catch((e) => deps.log(`briefing: refresh failed: ${describe(e)}`));
  /** The same on Home and the Timeline, once a question a brain just woken still hides has been checked, or soon after. */
  const lookHome = (url?: URL) => {
    // The phone reading again for summaries already on their way (`look=0`): it starts none, so asks for no more of them.
    if (url?.searchParams.get("look") !== "0") look();
    return deps.briefing.woken(HOME_WOKEN_MS, "questions");
  };
  /** The briefing brought up to date (`Briefing.catchUp`), or as it stands after `CATCH_UP_MS`: never fails a call. */
  const caughtUp = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = deps.briefing.catchUp().catch((e) => deps.log(`briefing: couldn't bring it up to date before the call (${describe(e)})`));
    await Promise.race([done, new Promise((r) => (timer = setTimeout(r, CATCH_UP_MS)))]);
    clearTimeout(timer);
  };
  /** A report to the registry: never stops anything. */
  const report = (event: CallEvent) => {
    try {
      deps.calls?.report(event);
    } catch (e) {
      deps.log(`voice ${event.sessionId}: couldn't report to the registry (${describe(e)})`);
    }
  };
  // One person, one live session: starting another closes the previous one. Creation is serialized. Each request
  // notes how many stops there have been (`stops`, counted by /api/session/stop and wait cancel) when it's accepted; a
  // stop after that, while it's queued, preparing or being created, ends its session as soon as it exists, before it
  // says anything.
  let active: { id: string; conversationId: string; session: VoiceSession; view: CallView; deviceId?: string; /** The phone said it's over, with whatever it went on to. */ over?: boolean } | null = null;
  // Starts run in order. As soon as the provider gives us an id, a revoke can end that session even during attach.
  let attaching: { sessionId: string; deviceId: string } | null = null;
  const clock = deps.clock ?? realClock;
  /** Per-requestId idempotency cache for CLI `s-` signal replies. */
  const sigReplyCache = new Map<string, { sigId: string; message: string; status: number; body: Record<string, unknown> }>();
  const signalRouter = new SignalRouter({
    store: signalStore,
    inCall: () => active !== null,
    canPush: () => deps.ringer?.canPush() ?? false,
    canRingPhone: () => (deps.engine ? deps.engine.canAgentRing() : (deps.ringer?.canRing() ?? false)),
    outsideHours: () => deps.engine?.isOutsideHours() ?? false,
    hasMatchingRule: (sig, fullItemId) => deps.engine?.hasAgentRingRule(sig, fullItemId) ?? false,
    onDone: async (entry) => {
      if (!entry.signal.threadId) return { matched: false, readyToRing: false };
      const createdAt = Date.parse(entry.signal.createdAt);
      return await deps.waits.declareDone(entry.itemId, Number.isFinite(createdAt) ? createdAt : undefined);
    },
    deliver: async (entry, wantRing) => {
      const handle = entry.signal.threadId
        ? (deps.briefing.names().get(entry.itemId) ?? entry.signal.source ?? "An agent")
        : entry.signal.verb === "ask" && !active
        ? quotable(masked(`${entry.signal.source ? `Script ${entry.signal.source}` : "A program"} on ${entry.machine}`))
        : (entry.signal.source ?? "A script");
      let deliveredInCall = false;
      if (active) {
        const prefix = entry.signal.verb === "ask" ? `${handle} asks:` : entry.signal.verb === "done" ? `${handle} says it's done:` : `${handle} says:`;
        deliveredInCall = active.session.noteSignal(`${prefix} ${entry.signal.text}`);
      }
      if (deps.engine) {
        return await deps.engine.deliverCliSignal({
          signal: entry.signal,
          itemId: entry.itemId,
          handle,
          machine: entry.machine,
          wantRing,
          inCall: deliveredInCall,
        });
      }
      return { channel: deliveredInCall ? "call" : "kept", rang: false, quiet: false };
    },
    onCancel: async (entry, by) => {
      await deps.engine?.cancelCliSignal(entry.signal.id, by);
    },
    log: deps.log,
  });
  deps.proposals.setSignalRouter?.(signalRouter);
  const stopSignals = deps.adapter?.watchSignals?.((link) => {
    void signalRouter.syncLink(link).catch((e) => deps.log(`signals: sync failed (${describe(e)})`));
  });
  for (const link of deps.adapter?.signalLinks?.() ?? []) {
    void signalRouter.syncLink(link).catch((e) => deps.log(`signals: initial sync failed (${describe(e)})`));
  }
  let stagedSession: { sessionId: string; conversationId: string; live: LiveConn; promote: () => void; close: () => Promise<void>; deviceId?: string } | null = null;
  const closingStages = new Set<Promise<void>>();
  // Replaced sessions may still be writing their last receipts.
  const sessions = new Set<VoiceSession>();

  function closeStaged(id = stagedSession?.sessionId) {
    if (stagedSession && stagedSession.sessionId === id) return stagedSession.close();
  }

  /** A ringing sideband hears only provider usage and closure. The normal session takes it over synchronously on Answer. */
  function stage(live: LiveConn, sessionId: string, conversationId: string, promote: () => void, snapshot: Settings, fast: boolean, deviceId?: string) {
    let owned = true;
    let billed: number | null = null;
    const done = Promise.withResolvers<void>();
    let timer: Timer = clock.setTimeout(() => close(), 50_000);
    timer.unref();
    function release() {
      if (stagedSession?.sessionId === sessionId) stagedSession = null;
      clock.clear(timer);
    }
    function recordBilled(seconds: number) {
      billed = seconds;
      try {
        deps.spent?.({ op: "call", sessionId, model: snapshot.liveModel, seconds });
      } catch (e) {
        deps.log(`voice ${sessionId}: couldn't record spend for ${seconds} s (${describe(e)})`);
      }
      if (deps.meter) {
        try {
          void Promise.resolve(deps.meter.voice(sessionId, seconds, snapshot, fast))
            .then(({ out }) => { if (out) closeStaged(sessionId); })
            .catch((e) => deps.log(`voice ${sessionId}: couldn't meter ${seconds} s (${describe(e)})`));
        } catch (e) {
          deps.log(`voice ${sessionId}: couldn't meter ${seconds} s (${describe(e)})`);
        }
      }
    }
    function finish(confirmed = false) {
      if (!owned) return;
      owned = false;
      release();
      try {
        if (billed === null) recordBilled(STAGED_FALLBACK_BILLED_S);
        if (confirmed) deps.store.sessionClosed(sessionId);
        deps.store.endSession(sessionId, billed, { kind: "stopped_before_start" });
      } catch (e) {
        deps.log(`voice ${sessionId}: couldn't record the end of the staged session (${describe(e)})`);
      } finally {
        live.terminate(); // The hangup reaper retries until the provider confirms.
        closingStages.delete(done.promise);
        done.resolve();
      }
    }
    function close() {
      release();
      closingStages.add(done.promise);
      // Acknowledge the decline immediately, but keep listening for the provider's final billed seconds.
      timer = clock.setTimeout(finish, 3_000);
      timer.unref();
      try {
        if (live.closed) finish();
        else live.send({ type: "session.close" });
      } catch {
        finish();
      }
      return done.promise;
    }
    live.onEvent((ev) => {
      if (!owned) return;
      if (ev.type !== "session.closed" && ev.type !== "session.usage.updated") return;
      const seconds = ev.usage?.seconds;
      if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > (billed ?? -1)) recordBilled(seconds);
      if (ev.type === "session.closed") finish(true);
    });
    live.onClose(() => finish());
    stagedSession = { sessionId, conversationId, live, close, deviceId, promote: () => {
      release();
      owned = false;
      promote();
    } };
    if (live.closed) finish();
  }
  // In-flight report writes by `requestId` (with their normalized payload, excluding `logRun` so retries with freshly
  // flushed logs still match), and synchronously reserved daily slots so concurrent requests can't bypass the cap.
  const reporting = new Map<string, { text: string; source: ReportSource; conversationId: string | null; promise: Promise<{ status: number; body: Record<string, unknown> }> }>();
  const reportReservedByDay = new Map<string, number>();
  const REPORT_ID = /^[\w-]{8,64}$/;
  const REPORT_TEXT_MAX = 4000;
  const REPORTS_PER_DAY = 10;
  let activeStarts = 0;
  let creating: Promise<unknown> = Promise.resolve();
  /**
   * What the phone shows of the call (`GET /api/calls/current`): `starting` while a session is being made (its agenda
   * shows as it connects), then the live one's. The conversation's view carries on in any session that carries the
   * conversation on (a rollover, a reconnect, a rejoin, a call-back, back from a reading or dictation); only a new
   * conversation is a new view (`viewFor`).
   */
  let starting: CallView | null = null;
  let lastView: CallView | null = null;
  // Privacy is the account's own, in a demo world too: a send waiting for Face ID is kept by it (proposals.ts `keepUntapped`).
  deps.proposals.faceid = () => privacyOf(own).security === "faceid";
  /**
   * Where the phone is in the live call (stage 2b), as its call-board poll last said (`GET /api/calls/current?at=`): the
   * Face ID lines are chosen by it. Forgotten as each session starts, so a call never takes the last one's.
   */
  let phoneAt: At | null = null;
  // Locked, the line points at "Approve to send": with no notification able to go (Notifications off, or no phone to send
  // it to) the place isn't used, and today's lines are said.
  deps.proposals.at = () => (!active ? null : phoneAt === "locked" && !deps.engine?.notifies() ? null : phoneAt);
  // Where a tap the call asks for is (Commands that wait's Let it run, a schedule's): the place as the phone said it,
  // locked too, whatever can be sent.
  deps.proposals.place = () => (active ? phoneAt : null);
  // "Approve to send" (stage 2b): the engine's notification, for a send waiting for Face ID.
  deps.proposals.approve = (a) => void deps.engine?.approve(a).catch((e) => deps.log(`engine: couldn't send Approve to send (${describe(e)})`));
  // The engine tells a fact in the live call through its own arrival queue (engine.ts `LiveCall`).
  deps.engine?.useCall(() => {
    const a = active;
    return a ? { sessionId: a.id, conversationId: a.conversationId, tell: (f, said, back) => a.session.tellFact(f, said, back) } : null;
  });
  /** Threads watched during a call that rolled over, for its next session (only a `resume` takes them). */
  const carried = new Map<string, Watched[]>();
  /** Conversations whose last session could answer nothing more (a `lost` rollover): the next says so and asks again. */
  const lost = new Set<string>();
  /** Conversations started waiting for the user (Tone only / speak-first off) where they haven't spoken yet: a reconnect (`resume`) keeps the gate. */
  const awaitingUser = new Set<string>();
  let stops = 0;

  /**
   * Call-back news not yet told, per conversation: a reconnect carries it again, and each reply is heard once the user
   * could hear it (`VoiceSession.expect`). Kept in the store, so a restart keeps it, for an hour at most; the user's
   * Stop and wait cancel drop it (unheard).
   */
  type Reply = Extract<Opening, { kind: "callback" }>["replies"][number];
  type Untold = { at: number; replies: { itemId: string; handle: string; seen: Seen; reply: Reply }[] };
  // Keep the original question across a reconnect before the opening has been heard.
  function programAskOf({ itemId, handle, seen }: Pick<ReachOut["news"], "itemId" | "handle" | "seen">) {
    return itemId.startsWith("script:") && seen.question?.startsWith("s-") ? { itemId, handle, questionId: seen.question } : undefined;
  }
  const UNTOLD_MS = 60 * 60_000;
  const untold = deps.store.untold<Untold["replies"][number]>();
  /** The store is a record for after a restart: a failed write is logged, and the news carries on in memory. */
  const saveUntold = (conversationId: string) => {
    try {
      deps.store.saveUntold(conversationId, untold.get(conversationId) ?? null);
    } catch (e) {
      deps.log(`voice ${conversationId}: couldn't save its call-back news (${describe(e)})`);
    }
  };
  const dropUntold = (conversationId?: string) => {
    for (const id of conversationId ? [conversationId] : [...untold.keys()]) {
      untold.delete(id);
      saveUntold(id);
    }
  };
  const fresh = (u: Untold | undefined) => !!u?.replies.length && Date.now() - u.at <= UNTOLD_MS;
  for (const [id, u] of untold) if (!fresh(u)) dropUntold(id);

  const listItems = () => deps.adapter.list().catch(() => null);
  const byId = (items: WorkItem[] | null) => new Map(items?.map((i) => [i.id, i]));

  /** Only report data is shared. Routing, presentation, and ownership all belong to the call that actually opens. */
  function matchingItem(r: Wait["replies"][number], items: Map<string, WorkItem>) {
    const item = items.get(r.itemId);
    // A passing test run has a synthetic heard watermark. Its run and checks are checked live by readReply.
    if (!item || r.midRun || !deps.adapter.connected(r.itemId)) return;
    const seen = watermark(item);
    if (r.seen.runAt === seen.runAt && r.seen.question === seen.question) return item;
  }

  if (deps.ringer) deps.ringer.prepare = (w, items) => {
    const prepare = async () => {
      if (!w?.ready) return;
      const snapshot = items ?? byId(await listItems());
      await Promise.all(w.replies.map((r) => {
        if (r.offline || r.held) return;
        const item = matchingItem(r, snapshot);
        if (item) return deps.briefing.callbackReports.read(item, "ring");
      }));
    };
    void prepare().catch((e) => deps.log(`ring: couldn't prepare its reply (${describe(e)})`));
    void caughtUp();
  };

  /** An answer to the phone, with where the user is in the modes that nest when any is open (`modes`, contracts §3). */
  const withModes = (body: object) => {
    const v = modesNow(deps.store).view;
    return v.frames.length ? { ...body, modes: v } : body;
  };

  /**
   * A new conversation, a reconnect, a reopened one, or the call-back for a finished wait. A call-back's `created`
   * runs once its session exists: only then is the wait used up, so a call-back that fails to start loses nothing.
   *
   * A finished wait is told however the phone starts: as the call-back it asked for, a reconnect, a reopened
   * conversation, or a new conversation, when the phone lost track of the one it held for (it crashed, or the app was
   * closed, while holding). Then the session joins that conversation, so `conversationId` may change. That holds only
   * while the news is fresh (`READY_MS`, `UNTOLD_MS`), and never for `mode: "new"`, an explicitly fresh conversation.
   * Otherwise a session with no conversation rejoins the last one, if it was in use in the last `REJOIN_MS` and the
   * client rejoins (`rejoins`: a phone; not the desk page, whose new tab is a new conversation).
   */
  async function opening(conversationId: string | null, mode: unknown, accepted: number, rejoins: boolean, greeting: Greeting, reachOut: string | null = null, itemId: string | null = null): Promise<{ conversationId: string | null; open: Opening; created?: () => void; news?: boolean; heard?: Heard[]; tellFollowed?: boolean }> {
    async function withNews(open: Extract<Opening, { kind: "new" | "rejoin" }>, id: string | null = null) {
      const told = await openingNews(id, open.kind === "rejoin", greeting === "hello");
      return told ? { open: { ...open, news: told.news }, heard: told.heard, tellFollowed: told.tellFollowed } : { open };
    }
    if (!conversationId && mode === "thread" && itemId) {
      const found = namedItems(deps.briefing).find((n) => n.id === itemId);
      if (found) {
        const id = randomUUID();
        const off = offlineOf(deps.adapter, itemId, Date.now());
        const held = heldReply(found.handle, itemId);
        const outcome = found.item.pendingQuestion ? "question"
          : found.item.status === "running" ? "working"
          : found.item.status === "failed" ? "failed"
          : found.item.status === "cancelled" ? "stopped"
          : found.item.status === "idle" ? "idle"
          : "finished";
        const reply = off ? unknownReply(found.handle, off.machine) : held ?? await readReply(id, itemId, found.handle, outcome);
        return { conversationId: id, open: { kind: "thread", reply, purpose: deps.store.purposeLines().get(itemId) ?? null } };
      }
      return { conversationId: null, ...await withNews({ kind: "new" }) };
    }
    if (!conversationId && mode === "new") return { conversationId, ...await withNews({ kind: "new" }) };
    deps.waits.expire();
    // A ring answered, or Call back on a notification (docs/launch/engine.md §3, Where a ring opens): the reach-out's
    // rule's conversation, else a new one, with every untold reach-out as its news. One whose wait is still ready there
    // opens as that wait's call-back, as today, and tells the rest of that news after the wait's own. A demo world has no
    // engine: its call-back is stage 1's, its wait's own news, and nothing else's.
    let untoldNews: ReachOut[] = [];
    let listed: WorkItem[] | null | undefined;
    if (mode === "callback" && deps.engine) {
      // While a mode is open (modes.ts), a call-back tells the news it was opened for and what's in the mode, not other
      // threads': those stay untold, held by the call's firewall until the user leaves the mode.
      listed = await listItems();
      const news = inMode(await deps.engine.callBack(reachOut, listed), reachOut);
      // An offline call's missed-call Call back opens the conversation it rang (`rangFor`).
      const own = reachOut ? (news?.[0].rangFor ?? news?.[0].conversationId) : undefined;
      const ready = own ? deps.waits.get(own) : null;
      if (reachOut && news && !(ready?.ready && ready.replies.length)) return callBackOf(own ?? randomUUID(), news, accepted);
      if (own) conversationId = own;
      untoldNews = news ?? [];
      // A ring answered for a computer gone offline while this call-back watched (stage 3.7): the call-back goes on, so its
      // wait isn't over; the call tells that news, and every other untold, as Call back on its notification would.
      const here = conversationId ? deps.waits.get(conversationId) : null;
      // One down time is shared by every call-back watching there: the conversation it rang, or any of theirs (the
      // fourth review of 3.6 to 3.8), not only the first call-back's.
      const engine = deps.engine;
      // Likewise a ring answered for a held command, or a holding phone that took one (stage 4c): its hold first.
      const held = conversationId ? engine.heldIn(conversationId) : [];
      if (conversationId && (held.length || untoldNews.some((r) => engine.offlineIn(r, conversationId!))) && !(here?.ready && here.replies.length)) return callBackOf(conversationId, [...held, ...untoldNews], accepted);
    }
    const w = conversationId ? deps.waits.get(conversationId) : deps.waits.newestReady();
    if (w?.ready && w.replies.length) {
      if (w.conversationId !== conversationId) deps.log(`wait ${w.conversationId}: a new conversation was started; it's this wait's call-back instead`);
      conversationId = w.conversationId;
      const told = w.replies;
      // A call-back's other untold news, each fact once: what isn't the wait's own.
      const mine = new Set(untoldNews.length ? (deps.engine?.factsOf(w) ?? []) : []);
      // While a mode is open (modes.ts), news about other threads isn't told with the call-back: it stays untold, so it
      // reaches the call later, where the firewall holds it until the user leaves the mode.
      const wall = firewallOf(deps.store);
      const rest = untoldNews.filter((r) => !mine.has(r.key) && (!wall || wall.scope.has(r.news.itemId) || w.items.some((i) => i.itemId === r.news.itemId)));
      // How long it watched a thread still working, and how many of its threads are done when it waited for all (3.6).
      const waited = spokenLength(headOf(w).lifetime.watchMs);
      const all = w.mode?.until === "all" && !w.mode.only && w.items.length > 1 ? { done: told.filter((r) => r.outcome === "finished").length, total: w.items.length } : undefined;
      // A check-in's thread not running since it was asked "isn't running" (stage 3.8), not "never started working"; a
      // deadline's done since it, looked at late, its reply (the fourth review of 3.6 to 3.8), never "still working".
      const outcome = (r: (typeof told)[number]) => (r.stopped ? "stopped" : r.late ? "finished" : r.midRun ? "passing" : w.mode?.checkIn !== undefined && r.outcome === "never started" ? "idle" : r.outcome);
      // A held command whose thread this wait tells as holding it already: its line once (stage 4c).
      const snapshot = byId(listed === undefined ? await listItems() : listed);
      const [otherParts, waitedReplies] = await Promise.all([
        Promise.all(rest.map((r) => newsReplies(w.conversationId, r))),
        Promise.all(told.map((r) => {
          if (r.offline) return unknownReply(r.handle, r.offline);
          const held = r.held && heldReply(r.handle, r.itemId);
          if (held) return held;
          const item = matchingItem(r, snapshot);
          const report = item && deps.briefing.callbackReports.read(item, "answer");
          return readReply(w.conversationId, r.itemId, r.handle, outcome(r), {
            ...(r.outcome === "timed out" && !r.late ? { waited } : {}),
            ...(all ? { all } : {}), ...(r.tests ? { first: testsFirst(r.handle, r.tests) } : {}),
          }, r.tests?.run, report);
        })),
      ]);
      const others = otherParts.flat().filter((o) => !o.reply.held || !told.some((t) => t.held && t.itemId === o.itemId));
      const replies = [...waitedReplies, ...others.map((o) => o.reply)];
      const open: Opening = { kind: "callback", replies };
      const id = conversationId;
      return {
        conversationId,
        open,
        news: true,
        created: () => {
          if (stops !== accepted) return; // stopped meanwhile
          const whose = [...told.map((r) => ({ itemId: r.itemId, handle: r.handle, seen: r.seen })), ...others.map(({ itemId, handle, seen }) => ({ itemId, handle, seen }))];
          const news = { at: Date.now(), replies: whose.map((r, i) => ({ ...r, reply: replies[i] })) };
          const own = deps.waits.get(id) === w;
          // The wait, its saved opening, and every reach-out it owns change in one SQLite commit.
          // Only then take the wait in memory (including callback_started) and release other spent waits.
          const keys = [...rest.map((r) => r.key), ...(own ? deps.engine?.factsOf(w) ?? [] : [])];
          const release = deps.store.callBackStarted(id, news, own, () => deps.engine?.owned(keys));
          if (own) deps.waits.take(id);
          release?.();
          for (const [other, u] of untold) if (!fresh(u)) dropUntold(other);
          untold.set(id, news);
        },
      };
    }
    const joined = !conversationId;
    const recent = joined && rejoins ? deps.store.lastConversation(Date.now() - REJOIN_MS) : null;
    if (!conversationId) {
      // Likewise news a call-back hadn't finished telling when the phone lost track of it (fresh only).
      const newest = [...untold].filter(([, u]) => fresh(u)).sort((a, b) => b[1].at - a[1].at)[0]?.[0];
      conversationId = newest ?? recent;
      if (!conversationId) return { conversationId: null, ...await withNews({ kind: "new" }) };
    }
    // The call-back dropped before the user heard all its news: the reconnect tells what's left.
    const pending = mode !== "continue" ? untold.get(conversationId) : undefined;
    if (pending) await retell(conversationId, pending);
    if (fresh(pending)) {
      if (joined) deps.log(`voice: a new conversation was started; it carries on ${conversationId}, whose call-back news is still to be told`);
      const programAsk = pending!.replies.length === 1 ? programAskOf(pending!.replies[0]) : undefined;
      return { conversationId, open: { kind: "callback", replies: pending!.replies.map((r) => r.reply), programAsk }, news: true };
    }
    if (joined && recent) {
      deps.log(`voice: a new conversation was started; it rejoins ${recent}, in use in the last ${REJOIN_MS / 60_000} minutes`);
      return { conversationId: recent, ...await withNews({ kind: "rejoin" }, recent) };
    }
    if (joined) return { conversationId: null, ...await withNews({ kind: "new" }) };
    // A call-back with nothing left to tell, in a conversation with nothing said yet (a watch made by hand, `watch-…`):
    // opened as a new call, Driver speaking first, not carried on in silence (22 November).
    if (mode === "callback" && !deps.store.conversation(conversationId)) return { conversationId, ...await withNews({ kind: "new" }, conversationId) };
    return { conversationId, open: mode === "continue" || mode === "callback" ? { kind: "continue" } : { kind: "resume", ...(lost.has(conversationId) ? { lost: true as const } : {}) } };
  }

  /**
   * What hearing an opening's news marks, once the voice has said it in full (`VoiceSession.expect`), in the conversation
   * the call is in (a new call's is made after its opening). `quiet`: the quiet opening's, told only by what's said once
   * the user asks about it (`VoiceSession.armQuiet`); `held`, its holds' lines.
   */
  type Heard = { handle: string; itemId?: string; at?: string; said: (conversationId: string) => void; quiet?: true; after?: true; held?: string[] };

  /**
   * The engine's untold news a call the voice opens tells first (stage 2b; Fable's 2b topic 3), read now: the first three
   * in full, the rest counted; each told only once it's said (`heard`, the voice's `expect` proof, as a call-back's), so
   * what's counted, or not said, opens the next call while eligible. Business follows can outlast the usual 24 hours.
   */
  /**
   * The news a call opens with while a mode is open and live (modes.ts): the reach-out it was opened for (`own`), and
   * what's about the mode's threads; the rest stays untold for the firewall to hold.
   */
  function inMode<T extends ReachOut[] | null>(news: T, own: string | null = null): T {
    const wall = firewallOf(deps.store);
    if (!wall || !news) return news;
    return news.filter((r) => r.key === own || wall.scope.has(r.news.itemId)) as T;
  }

  async function openingNews(conversationId: string | null, scoped = false, hello = false): Promise<{ news: OpeningNews; heard: Heard[]; tellFollowed: boolean } | null> {
    const read = await deps.engine?.openingNews().catch((e) => (deps.log(`engine: couldn't read the untold news (${describe(e)})`), [])) ?? [];
    // A rejoined call carries on the modes as they were (a brand-new one parks them): its news is the mode's.
    const available = scoped ? inMode(read) : read;
    // "Tell me on my next call" replaces a short hello only for the requested updates. Leave other news untold.
    // Tone only still waits for the user, and Say what's new still gets every kind of news in the usual order.
    const followed = hello ? available.filter((r) => deps.engine!.requestedOnCall(r)) : [];
    const all = followed.length ? followed : available;
    if (!all.length) return null;
    const shown = all.slice(0, 3);
    const parts = await Promise.all(shown.map((r) => newsReplies(conversationId ?? "", r)));
    const items = shown.map((r, i) => ({ replies: parts[i].map((x) => x.reply), why: deps.engine!.whyOf(r), question: r.kind === "question", handle: r.news.handle }));
    const heard = shown.flatMap((r, i): Heard[] => {
      // Naming a reply we couldn't read from a sleeping laptop doesn't fulfill a Business follow.
      // Leave it for a later call, just as an unread call-back stays untold in newsFor.
      if (deps.engine!.requestedOnCall(r) && parts[i].some((x) => x.reply.unread)) return [];
      return [{
        handle: r.news.handle,
        // Its hold's lines, which a call that keeps the news says only once it's asked (`VoiceSession.armQuiet`).
        held: items[i].replies.flatMap((x) => (x.held ? [x.held] : [])),
        ...(r.kind !== "offline" ? { itemId: r.news.itemId } : {}),
        ...(r.news.seen.runAt ? { at: new Date(r.news.seen.runAt).toISOString() } : {}),
        said: (heardIn) => {
          try {
            deps.store.db.transaction(() => {
              // Owned first: its call-back goes with it here, where a reply marked heard would tell it with that still to do.
              const after = deps.engine!.owned([r.key]);
              // A computer gone offline is no thread's reply: nothing of a thread is marked heard by it (stage 3.7).
              if (r.kind !== "offline") for (const x of parts[i]) deps.store.markSeen(x.itemId, x.seen, heardIn);
              return after;
            })();
          } catch (e) {
            deps.log(`voice: couldn't record that ${r.news.itemId}'s news was heard (${describe(e)})`);
          }
        },
      }];
    });
    deps.log(`voice: the call opens with untold news (${all.length})`);
    return { news: { items, more: all.length - shown.length, hello: helloNews(all.map((r) => ({ handle: r.news.handle, question: r.kind === "question" }))) }, heard, tellFollowed: followed.length > 0 };
  }

  /**
   * A call-back opened from reach-outs (`reachOut`), in `conversationId`: their news, read now, told as a call-back's,
   * as one the user opened from a notification (`notified`: nothing was waited for). Once the session exists they move
   * into its untold news in one transaction, owned by it.
   */
  async function callBackOf(conversationId: string, news: NonNullable<Awaited<ReturnType<Engine["callBack"]>>>, accepted: number) {
    // Keep an unrelated thread or a second ask out of this exchange. Its news stays untold.
    const programAsk = news[0]?.key.startsWith("sig:") ? programAskOf(news[0].news) : undefined;
    if (programAsk) news = [news[0]];
    // A hold's line told once, though its own news and a watch's that ran out on it both have it (stage 4c).
    const parts = (await Promise.all(news.map((r) => newsReplies(conversationId, r)))).flat().filter((p, i, all) => !p.reply.held || all.findIndex((q) => q.reply.held === p.reply.held) === i);
    const replies = parts.map((p) => p.reply);
    deps.log(`voice: a call-back with news (${news.length}) opens ${conversationId}`);
    return {
      conversationId,
      open: { kind: "callback", replies, notified: true, programAsk } satisfies Opening,
      news: true,
      created: () => {
        if (stops !== accepted) return; // stopped meanwhile
        const told = { at: Date.now(), replies: parts };
        // Memory follows once the transaction is kept: the waits elsewhere whose news this took go only then.
        deps.store.db.transaction(() => {
          deps.store.saveUntold(conversationId, told);
          return deps.engine!.owned(news.map((r) => r.key));
        })();
        for (const [other, u] of untold) if (!fresh(u)) dropUntold(other);
        untold.set(conversationId, told);
      },
    };
  }

  /**
   * A reach-out's news as a call-back tells it, each thread's: one, for most; a check-in's (stage 3.8), how each of its
   * threads stood at its time, each read now.
   */
  async function newsReplies(conversationId: string, r: ReachOut): Promise<{ itemId: string; handle: string; seen: Seen; reply: Reply }[]> {
    const check = r.news.check;
    if (!check) return [{ itemId: r.news.itemId, handle: r.news.handle, seen: r.news.seen, reply: await newsReply(conversationId, r) }];
    const outcome = { working: "timed out", held: "timed out", replied: "finished", failed: "failed", stopped: "stopped", asks: "question", idle: "idle" } as const;
    return Promise.all(check.standing.map(async (t) => ({
      itemId: t.itemId, handle: t.handle, seen: { runAt: 0, question: null },
      reply: t.offline ? unknownReply(t.handle, t.offline) : (t.state === "held" ? heldReply(t.handle, t.itemId) : null)
        ?? await readReply(conversationId, t.itemId, t.handle, outcome[t.state], (t.state === "working" || t.state === "held") && check.waitedMs ? { waited: spokenLength(check.waitedMs) } : {}),
    })));
  }

  /**
   * A thread working as last seen on a computer offline then (the Skeptic's finding on 3.6 to 3.8): told as not known,
   * with nothing read from a computer that can't answer.
   */
  function unknownReply(handle: string, machine: string): Reply {
    return { handle, outcome: "unknown", machine, report: { text: "", progress: null, question: null } };
  }

  /**
   * A thread holding a command for the user when its watch ran out or its check-in came, and holding it still (Fable's
   * ruling on pass B1's review): told by its hold's own line (Engine's `heldLine`), never as still working, with nothing
   * read. Null once it holds none: then as still working, as before.
   */
  function heldReply(handle: string, itemId: string): Reply | null {
    const held = deps.engine?.heldLine(itemId);
    return held ? { handle, outcome: "held", held, report: { text: "", progress: null, question: null } } : null;
  }

  /**
   * A reach-out's news as a call-back tells it: a thread's reply, read now; a computer gone offline (stage 3.7), the
   * engine's own words for it as things stand now, with nothing read from a computer that can't answer.
   */
  function newsReply(conversationId: string, r: ReachOut): Promise<Reply> {
    // A held command a call-back rang for (stage 4c; Fable's ruling on pass B1's review): its hold's line.
    const hold = r.kind === "held" ? heldReply(r.news.handle, r.news.itemId) : null;
    if (hold) return Promise.resolve(hold);
    if (r.kind === "offline" && r.news.offline && deps.engine) {
      const backAfter = r.back !== undefined ? offlineFor(r.back - r.news.offline.since) : undefined;
      return Promise.resolve({
        handle: r.news.handle, outcome: "offline", report: { text: "", progress: null, question: null },
        offline: { ...deps.engine.offlineSaid(r, conversationId), ...(backAfter ? { backAfter } : {}) },
      });
    }
    // Threads still working when it ran out, all on computers offline then: the first, as not known.
    const off = r.news.still?.offline?.find((x) => x.handle === r.news.handle);
    if (off) return Promise.resolve(unknownReply(off.handle, off.machine));
    const holding = r.news.still?.held?.find((x) => x.handle === r.news.handle);
    const held = holding && !r.news.still?.late?.includes(holding.handle) ? heldReply(holding.handle, holding.itemId) : null;
    if (held) return Promise.resolve(held);
    // CLI signals (`sig:` reach-outs): open directly from the stored ask/summary for both bound threads and standalone scripts.
    if (r.key.startsWith("sig:")) {
      const isAsk = r.kind === "question";
      const choicesText = r.choices?.length ? ` Options: ${r.choices.join(", ")}.` : "";
      const text = isAsk ? `${r.ask ?? ""}${choicesText}`.trim() : (r.words ?? "");
      return Promise.resolve({
        handle: r.news.handle,
        outcome: isAsk ? "question" : "finished",
        report: { text, progress: null, question: isAsk ? (r.ask ?? null) : null },
      });
    }
    const [outcome, more] = outcomeOf(r);
    return readReply(conversationId, r.news.itemId, r.news.handle, outcome, { ...more, ...(r.news.tests ? { first: testsFirst(r.news.handle, r.news.tests) } : {}) }, r.news.tests?.run);
  }

  /** What a reach-out's news is, as a call-back tells it (stage 3.6: a failed or stopped run, a thread still working). */
  function outcomeOf(r: ReachOut): [string, { waited?: string }?] {
    if (r.kind === "question") return ["question"];
    if (r.news.still) return r.news.still.late?.includes(r.news.handle) ? ["finished"] : ["timed out", { waited: spokenLength(r.news.still.waitedMs) }];
    // A tests watch's pass while the thread still works (stage 3.10).
    if (r.news.tests?.running) return ["passing"];
    return [r.news.status ?? "finished"];
  }

  /**
   * A thread's reply for a call-back. One that can't be read now (T3 is down) never stops the session: it's `unread`.
   * `pass`: a tests watch's mid-run pass's run (the review of 45ec9eccdf6f, F6).
   */
  async function readReply(conversationId: string, itemId: string, handle: string, outcome: string, more: Pick<Reply, "waited" | "all" | "first"> = {}, pass?: PassRun, report?: Promise<Report>): Promise<Reply> {
    const rep = await (report ?? deps.adapter.report(itemId)).catch((e) => {
      deps.log(`wait ${conversationId}: couldn't read ${itemId}'s reply (${describe(e)})`);
      return null;
    });
    // A tests watch's pass mid-run told after its run ended (a missed call's Call back, kept for the next call): "it's
    // still working" is no longer true, so it's told as that run's end, its first sentence from the run's checks now (B,
    // or C to G), with its reply (Fable's finding on 3.10: what it says must be true when it says it). How it ended
    // decides (Fable on 3.9 and 3.10): failed or stopped, it's told as that, and waiting on a question, as the question,
    // each with no first sentence, as a tests watch tells a thread that ends that way (3.10-D). Its own run's end, never
    // another run's (the review of 45ec9eccdf6f, F6): over though another run has begun (`passOver`), and told by that run's
    // reply and checks; with the report's reply another run's, its tests not known (G) and its reply not read here.
    if (outcome === "passing" && rep) {
      const item = (await deps.adapter.list().catch(() => [])).find((i) => i.id === itemId);
      if (item && passOver(pass, item, rep)) {
        const { first: _first, ...rest } = more;
        const ended = item.status === "waiting" || item.pendingQuestion ? "question" : item.status === "failed" ? "failed" : item.status === "cancelled" ? "stopped" : null;
        if (ended) [outcome, more] = [ended, rest];
        else if (passReplied(pass, rep)) [outcome, more] = ["finished", { ...rest, first: testsFirst(handle, testsOf(rep.checks, { watch: true, readable: rep.checksUnread !== true })!) }];
        else return { handle, outcome: "finished", report: { text: "", progress: null, question: null }, unread: true, ...rest, first: testsFirst(handle, { state: "unknown", watch: true }) };
      }
    }
    // The run's checks, from the computer (stage 3.10), told as one clause: a tests watch's pass while the thread still
    // works, the run still going's so far (it has no reply yet); else the reply's run's.
    const checks = outcome === "passing" ? rep?.running : rep?.checks;
    // Only the start and end are ever spoken; keep no more than that.
    return rep
      ? { handle, outcome, report: { text: outcome === "passing" ? "" : headTail(masked(rep.text), 1500), progress: rep.progress ? headTail(masked(rep.progress), 600) : null, question: rep.question, ...(checks ? { checks } : {}) }, ...more }
      : { handle, outcome, report: { text: "", progress: null, question: null }, unread: true, ...more };
  }

  /**
   * Before untold news is told again: a reply that couldn't be read is read now, and one the user has since heard in
   * full (Driver looked it up with `details`) is no longer news.
   */
  async function retell(conversationId: string, pending: Untold) {
    let changed = false;
    for (const r of [...pending.replies]) {
      if (!r.reply.unread) continue;
      const heard = deps.store.heard(conversationId, r.itemId);
      if (heard && heard.runAt >= r.seen.runAt && (r.seen.question == null || heard.question === r.seen.question)) {
        pending.replies = pending.replies.filter((x) => x !== r);
        changed = true;
        continue;
      }
      const reply = await readReply(conversationId, r.itemId, r.handle, r.reply.outcome);
      if (!reply.unread) {
        r.reply = reply;
        changed = true;
      }
    }
    if (!changed) return;
    if (!pending.replies.length && untold.get(conversationId) === pending) untold.delete(conversationId);
    saveUntold(conversationId);
  }

  /**
   * What a call-back session must tell: each reply is heard once the user could hear it, unless Stop dropped it. A reply
   * that couldn't be read isn't heard by being named: it stays untold until its contents are told (`details` marks
   * that), or it's read and told in a later session.
   */
  function newsFor(conversationId: string) {
    const pending = untold.get(conversationId);
    if (!pending) return [];
    return pending.replies.filter((r) => !r.reply.unread).map((r) => ({
      handle: r.handle,
      itemId: r.itemId,
      ...(r.reply.held ? { held: [r.reply.held] } : {}),
      ...(r.seen.runAt ? { at: new Date(r.seen.runAt).toISOString() } : {}),
      said: () => {
        if (untold.get(conversationId) !== pending || !pending.replies.includes(r)) return;
        try {
          // A computer gone offline is no thread's reply: nothing of a thread is marked heard by it (stage 3.7).
          if (r.reply.outcome !== "offline") deps.store.markSeen(r.itemId, r.seen, conversationId);
        } catch (e) {
          deps.log(`voice ${conversationId}: couldn't record that ${r.itemId}'s news was heard (${describe(e)})`);
        }
        pending.replies = pending.replies.filter((x) => x !== r);
        if (!pending.replies.length) untold.delete(conversationId);
        saveUntold(conversationId);
      },
    }));
  }

  /**
   * Back from the phone reading replies out: which it read, how many of each one's segments played to their end
   * (`heard`: "<reading>:<n>,…"; a skipped reply played none, whatever came after it), and what the user said to come
   * back. A reply heard to its end counts as heard in this conversation, once the session exists. `base` is the opening
   * the conversation would otherwise get: its call-back news is told too.
   */
  /** `heldSeconds`: the phone was on hold that long before coming back (up to a day). */
  const heldOf = (body: any): { held?: number } => {
    const s = Math.floor(Number(body.heldSeconds));
    return Number.isFinite(s) && s >= 0 && body.heldSeconds !== undefined && body.heldSeconds !== "" ? { held: Math.min(s, 86_400) } : {};
  };

  /** The conversation's last session hung up for a dictation (`dictate`): coming back as a reading, nothing came of it. */
  const dictatedLast = (conversationId: string) => deps.store.sessionsOf(conversationId).at(-1)?.endReason?.startsWith("dictating ") === true;

  async function readingOpening(conversationId: string, body: any, base: Opening): Promise<{ open: Opening; heard: () => void; told: Heard[] }> {
    // A hand-off holds a few readings; more is a phone gone wrong, and each costs T3 a projection.
    const ids = String(body.readingIds ?? "").split(",").map((s) => s.trim()).filter((id) => /^[0-9a-f]{24}$/.test(id)).slice(0, 20);
    const marks: (() => void)[] = [];
    const played = new Map(String(body.heard ?? "").split(",").map((p) => p.trim().split(":")).filter((p) => p.length === 2).map(([id, n]) => [id, Math.max(0, Math.floor(Number(n)) || 0)]));
    const names = new Map(namedItems(deps.briefing).map((n) => [n.id, n.handle]));
    // Fetch each read thread's replies (deduplicated per thread) and any untold news concurrently instead of sequentially.
    const repliesByItem = new Map<string, Promise<Awaited<ReturnType<NonNullable<typeof deps.adapter.replies>>> | null>>();
    const repliesFor = (itemId: string) => {
      let pending = repliesByItem.get(itemId);
      if (!pending) {
        pending = deps.adapter.replies ? deps.adapter.replies(itemId).catch(() => null) : Promise.resolve(null);
        repliesByItem.set(itemId, pending);
      }
      return pending;
    };
    const [loaded, untold] = await Promise.all([
      Promise.all(ids.map(async (id): Promise<{ entry: ReadOut; mark?: () => void } | null> => {
        const r = deps.store.reading(id);
        if (!r) return null;
        const parts = Math.min(played.get(id) ?? 0, r.segments);
        const heard: ReadOut["heard"] = parts >= r.segments ? "all" : parts > 0 ? "part" : "none";
        const docId = docIdOf(r.messageId);
        if (docId) {
          const doc = await deps.adapter.readDocument?.(r.itemId, docId).catch(() => null);
          const handle = names.get(r.itemId) ?? "that thread";
          return { entry: { handle: doc ? `${handle} (${doc.name})` : handle, heard, parts, of: r.segments, text: doc?.text ?? "", itemId: r.itemId } };
        }
        // Every reply it read, for several in a row (kept by their range): the voice model is told them all.
        const all = inRange((await repliesFor(r.itemId)) ?? [], r.messageId);
        const reply = all.length ? { at: all.at(-1)!.at, text: all.map((p) => p.text).join("\n\n"), ...(all.length > 1 ? { texts: all.map((p) => p.text) } : {}) } : undefined;
        const entry: ReadOut = { handle: names.get(r.itemId) ?? "that thread", heard, parts, of: r.segments, text: reply?.text ?? "", ...(reply?.texts ? { texts: reply.texts } : {}), itemId: r.itemId, ...(reply ? { at: reply.at } : {}) };
        return { entry, mark: heard === "all" && reply ? () => deps.store.markSeen(r.itemId, { runAt: Date.parse(reply.at), question: null }, conversationId) : undefined };
      })),
      // The engine's untold news (stage 2b; Fable's 2b topic 3), after what this opening asks, as `opening.meanwhile` tells
      // a call-back's: the first three, each told once said.
      base.kind === "callback" ? Promise.resolve(null) : openingNews(conversationId),
    ]);
    const read: ReadOut[] = [];
    for (const item of loaded) {
      if (!item) continue;
      read.push(item.entry);
      if (item.mark) marks.push(item.mark);
    }
    // A reply the user left unsent to come back: kept here when its words came (`keepLeftUnsent`), else which thread
    // (its name is ours, never the phone's) and how far along, still only on the phone.
    const keptParts = Math.floor(Number(body.keptParts));
    const kept = keepLeftUnsent(conversationId, body) ?? (typeof body.keptItemId === "string" && keptParts > 0
      ? { handle: names.get(body.keptItemId) ?? "a thread", parts: Math.min(keptParts, 99) }
      : undefined);
    return {
      open: { kind: "reading", read, said: typeof body.said === "string" ? body.said.slice(0, 500) : "", news: base.kind === "callback" ? base.replies : untold?.news.items.flatMap((i) => i.replies) ?? [], kept, ...heldOf(body), ...(dictatedLast(conversationId) ? { dictated: true } : {}) },
      heard: () => marks.forEach((m) => m()),
      told: untold?.heard ?? [],
    };
  }

  /**
   * A reply the user was dictating or writing and came back to the call without sending (`keptDraft`, the phone's
   * draft as `parseDraft` reads it): kept for later at once, as a new thread's prompt is (`newThreadOpening`), so it's
   * in Drafts and the backend can send it by its kept id. 9 November: only its thread came back, so "send it" found
   * nothing to send and took another kept prompt instead. `keptId`: the kept reply the phone carried on with (dictating
   * to the thread again), whose words these replace. Null when there's nothing to keep, or it can't be (its thread
   * settled or gone, already sent, too long): it stays on the phone, as before.
   */
  function keepLeftUnsent(conversationId: string, body: any): KeptDraft | null {
    const draft = body.keptDraft !== undefined ? parseDraft(body.keptDraft) : null;
    if (!draft || isNewThread(draft.itemId) || draftStateOf(deps.store, draft.id).state === "sent") return null;
    const target = namedItems(deps.briefing).find((n) => n.id === draft.itemId);
    if (!target) return null;
    const message = assemble(draft, () => null);
    if (message.length > DRAFT_MAX + 2000) return null;
    const { note, text } = dictatedParts(message);
    const carriedId = typeof body.keptId === "string" && body.keptId.trim() ? body.keptId.trim() : null;
    if (carriedId && deps.store.sentKept([carriedId]).has(carriedId)) {
      deps.log(`voice ${conversationId}: carried kept reply ${carriedId} was already sent; not keeping again`);
      return null;
    }
    const saved = deps.store.keptByDraft(draft.id);
    const before = carriedId ? deps.store.keptReply(carriedId) : saved;
    if (carriedId && (!before || (saved && saved.id !== carriedId))) return null;
    if (before && (before.threadId !== draft.itemId || sendingKept.has(before.id))) return null;
    if (before?.questionKey && draft.questionKey && before.questionKey !== draft.questionKey) return null;
    // A Decision Deck choice goes verbatim. Reuse it without the dictation header. If the
    // phone added words, leave those on the phone and the original choice untouched.
    if (before?.questionId) {
      if (text !== before.text || draft.questionKey) return null;
      return { handle: target.handle, parts: draft.parts.length, keptId: before.id, words: wordCount(draft) };
    }
    const key = before?.questionKey ?? draft.questionKey;
    const kept = deps.store.keepReply({
      ...(key ? { questionKey: key } : {}),
      ...(before?.guard ? { guard: before.guard } : {}),
      id: before?.id ?? `K-${randomUUID().slice(0, 8)}`, threadId: draft.itemId, threadName: target.handle,
      project: target.group, text, note, draftId: draft.id, conversationId, keptAt: Date.now(),
      replyPrompt: before?.replyPrompt !== undefined ? before.replyPrompt : replyPromptOf(target.item),
    });
    deps.log(`voice ${conversationId}: a reply to ${draft.itemId} left unsent, ${draft.id}, kept as ${kept.id}`);
    return { handle: target.handle, parts: draft.parts.length, keptId: kept.id, words: wordCount(draft) };
  }

  /**
   * A dictated reply, put together and proposed in conversation `conversationId`, for Driver to ask the user to send, or
   * (`keep`, the user's setting) to ask whether to send it now or keep it for later, or kept for later at once. A new
   * thread's prompt is `newThreadOpening`'s. `reading` is what the phone read before it, if anything. Refused (409) when
   * it can't be sent: already sent, its thread gone, or too long.
   */
  async function dictatedOpening(conversationId: string, draft: Draft, reading: Extract<Opening, { kind: "reading" }>, keep: KeepReplies, confirm: ConfirmLevels): Promise<Opening> {
    const message = assemble(draft, (readingId) => {
      const r = deps.store.reading(readingId);
      const segments = deps.store.readingSegments(readingId);
      return r && segments ? { itemId: r.itemId, segments } : null;
    });
    if (message.length > DRAFT_MAX + 2000) throw new Refused("That reply is too long to send in one go.");
    const start = parseNewThread(draft.itemId);
    if (isNewThread(draft.itemId)) {
      if (!start) throw new Refused("That prompt couldn't be read.");
      return newThreadOpening(conversationId, draft, message, start, reading);
    }
    const size = { draftId: draft.id, questionKey: draft.questionKey, message, words: wordCount(draft), parts: draft.parts.length };
    const made = keep === "keep" ? deps.proposals.keepDraft(conversationId, { ...size, itemId: draft.itemId })
      : await deps.proposals.proposeDraft(conversationId, { ...size, itemId: draft.itemId }, confirm.reply);
    if ("error" in made) throw new Refused(made.error);
    const { proposal } = made;
    // The same draft kept before, back from the phone to be sent: it's this proposal now, and no longer kept.
    const old = keep !== "keep" ? deps.store.keptByDraft(draft.id) : null;
    if (old) deps.store.dropKept(old.id);
    const handle = proposal.targets[0].handle;
    deps.log(`voice ${conversationId}: dictated reply to ${proposal.targets[0].itemId}, ${draft.id}, is ${proposal.id}${keep === "keep" ? ", kept for later" : ""}`);
    const after = keep === "keep" ? { keep: "kept" as const } : keep === "ask" ? { keep: "ask" as const } : {};
    return { kind: "draft", draft: { handle, proposalId: proposal.id, readback: proposal.readback, ...after }, read: reading.read, news: reading.news };
  }

  /**
   * A new thread's opening prompt, dictated and brought back to the call (Dictate ends in Talk): kept for later at once,
   * so nothing is lost whatever happens in the call (it's in Drafts), and Driver asks whether to start it or keep it,
   * and which project only if it doesn't know: the one named before dictating, or else one named in it, to confirm. The
   * phone drops its own copy once the call has it. `send_kept` starts it.
   */
  function newThreadOpening(conversationId: string, draft: Draft, message: string, start: NewThread, reading: Extract<Opening, { kind: "reading" }>): Opening {
    if (draftStateOf(deps.store, draft.id).state === "sent") throw new Refused("That prompt has already been sent.");
    const place = spokenPlaces(deps.adapter.places?.() ?? []).find((p) => p.id === start.placeId) ?? null;
    const { note, text } = dictatedParts(message);
    const kept = deps.store.keepReply({
      id: `K-${randomUUID().slice(0, 8)}`, threadId: draft.itemId, threadName: place?.name ?? "", project: place?.name ?? "", text, note,
      draftId: draft.id, conversationId, keptAt: Date.now(),
    });
    const open = promptOpening(kept, start, wordCount(draft), reading);
    const t = open.kind === "draft" ? open.draft.newThread : undefined;
    const suggested = typeof t === "object" ? t.suggested : [];
    deps.log(`voice ${conversationId}: dictated prompt for a new thread, ${draft.id}, kept as ${kept.id}${suggested.length ? `; ${typeof t === "object" && t.named ? "named before as" : "it mentions"} ${suggested.length} thread${suggested.length === 1 ? "" : "s"}` : ""}`);
    return open;
  }

  /** The opening that asks about kept prompt `kept` (`newThreadOpening`): where to start it, or keep it for later. */
  function promptOpening(kept: KeptReply, start: NewThread, words: number, reading: Pick<Extract<Opening, { kind: "reading" }>, "read" | "news">): Opening {
    const places = spokenPlaces(deps.adapter.places?.() ?? []);
    const place = places.find((p) => p.id === start.placeId) ?? null;
    // A project named before dictating but not settled ("driver", on two machines): which of its places; else one it mentions.
    const options = place || !start.named ? [] : placeOptions(start.named, deps.adapter.places?.() ?? []);
    const named = options.length ? start.named! : null;
    // On a computer they named before dictating, only its projects are offered.
    const machine = place ? null : start.machine ?? null;
    const there = machine ? places.filter((p) => placeParts(p).machine?.toLowerCase() === machine.toLowerCase()) : places;
    const suggested = place ? [] : options.length ? options : mentionedPlaces(kept.text, there);
    return {
      kind: "draft",
      draft: { handle: newThreadName(place?.name), proposalId: null, readback: "", newThread: { keptId: kept.id, words, place: place?.name ?? null, suggested, ...(named ? { named } : {}), ...(machine ? { machine } : {}) } },
      read: reading.read,
      news: reading.news,
    };
  }

  /**
   * A new thread's prompt this conversation kept as a dictation came back (`newThreadOpening`) in the last hour, still
   * kept, that the user hasn't said a word since: the call that was to ask about it never got going. Then a call carried
   * on in the conversation asks about it. 14 November: back from a dictation on a weak signal the call didn't connect,
   * and Continue opened with no word of the prompt, so the backend started it on "do you still have my message?".
   */
  function unaskedPrompt(conversationId: string): Opening | null {
    const kept = deps.store.keptReplies().find((k) => k.conversationId === conversationId && k.draftId && isNewThread(k.threadId));
    const start = kept && Date.now() - kept.keptAt <= UNTOLD_MS ? parseNewThread(kept.threadId) : null;
    if (!kept || !start || deps.store.turns(conversationId).some((t) => t.role === "user" && t.at >= kept.keptAt)) return null;
    deps.log(`voice ${conversationId}: carried on with ${kept.id}, a new thread's prompt not yet asked about: asking about it`);
    return promptOpening(kept, start, kept.text.split(/\s+/).filter(Boolean).length, { read: [], news: [] });
  }


  /**
   * What a session was made with, kept in the store so a brain restarted mid-call can take it back (`reattach`).
   * `recallDays`: how many days of earlier conversations the call recalls (`recallDaysOf`; a session kept before it has
   * `recall`, or before that `memoryDays`). `userContext`: the context file as the call started, which both models keep
   * to for the whole call. `settings`: the snapshot the call started with (none in a session made before it was kept:
   * the settings current then).
   */
  type Made = { recallDays?: number; recall?: boolean; memoryDays?: number; userContext?: string; voice: string; readingStyle?: ReadingStyle; readingVoice?: string; fast: boolean; phoneBuild: string | null; settings?: Settings; keepReplies?: KeepReplies; confirm?: ConfirmLevels; wakeWord?: string; threadNames?: ThreadNames; promptsBack?: boolean; greeting?: Greeting; announceNewsOnStart?: boolean; newThreadPrompt?: NewThreadPrompt; newThreadDefaults?: NewThreadDefaults; callBackHangUp?: CallBackHangUp; spokenDetail?: SpokenDetail; inCar?: boolean; language?: CallLanguage };
  const settingsOf = (made: Made) => made.settings ?? current();

  /**
   * The call's `keepReplies`: the phone's, or for a request carrying a conversation on (it names one, and isn't a new
   * call) that doesn't say, the one its last session had, whatever the session opens with (a reconnect, a rollover, a
   * call-back's news still untold); else "send". Decided from the request: the opening may be a call-back for the same call.
   */
  function keepRepliesFor(body: any, conversationId: string): KeepReplies {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.keepReplies !== undefined || !carriesOn) return keepRepliesOf(body);
    return keepRepliesOf({ keepReplies: (deps.store.lastResume(conversationId) as Made | null)?.keepReplies });
  }

  /** The call's `newThreadPrompt`, decided as `keepRepliesFor` is; else "ask" (an older phone sends none). */
  function newThreadPromptFor(body: any, conversationId: string): NewThreadPrompt {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.newThreadPrompt !== undefined || !carriesOn) return newThreadPromptOf(body.newThreadPrompt);
    return newThreadPromptOf((deps.store.lastResume(conversationId) as Made | null)?.newThreadPrompt);
  }

  /** The call's `newThreadDefaults` (Settings → New threads), decided as `newThreadPromptFor` is; else none. */
  function newThreadDefaultsFor(body: any, conversationId: string): NewThreadDefaults {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.newThreadDefaults !== undefined || !carriesOn) return newThreadDefaultsOf(body.newThreadDefaults);
    return newThreadDefaultsOf((deps.store.lastResume(conversationId) as Made | null)?.newThreadDefaults);
  }

  /** The call's `callBackHangUp` (Settings → Calls → Call-back hang-up), decided as `keepRepliesFor` is; else "hang_up". */
  function callBackHangUpFor(body: any, conversationId: string): CallBackHangUp {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.callBackHangUp !== undefined || !carriesOn) return callBackHangUpOf(body.callBackHangUp);
    return callBackHangUpOf((deps.store.lastResume(conversationId) as Made | null)?.callBackHangUp);
  }

  /** The call's `spokenDetail` (Settings → Calls → Spoken detail), decided as `keepRepliesFor` is; else "gist". */
  function spokenDetailFor(body: any, conversationId: string): SpokenDetail {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.spokenDetail !== undefined || !carriesOn) return spokenDetailOf(body);
    return spokenDetailOf({ spokenDetail: (deps.store.lastResume(conversationId) as Made | null)?.spokenDetail });
  }

  /** The call's `language` (Settings → Calls → Call language), decided as `keepRepliesFor` is; else English. */
  function languageFor(body: any, conversationId: string): CallLanguage | undefined {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.language !== undefined || !carriesOn) return callLanguageOf(body.language);
    return callLanguageOf((deps.store.lastResume(conversationId) as Made | null)?.language);
  }

  /**
   * The call's `confirm` levels, decided as `keepRepliesFor` is: the phone's (each kind it doesn't say, its default), or
   * for a request carrying a conversation on that doesn't send any, the ones its last session had; else the defaults
   * (an older phone).
   */
  function confirmFor(body: any, conversationId: string): ConfirmLevels {
    const carriesOn = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) && body.mode !== "new";
    if (body.confirm !== undefined || !carriesOn) return confirmOf(body.confirm);
    return confirmOf((deps.store.lastResume(conversationId) as Made | null)?.confirm);
  }

  /**
   * The call's view for a session in `conversationId`. One that carries the conversation on keeps its agenda and
   * receipts: the last view, if it's this conversation's, else one from the conversation's start and the record its
   * last session left (the brain restarted). Any other is a new call.
   */
  function viewFor(conversationId: string, carriesOn: boolean): CallView {
    if (!carriesOn) return new CallView(deps, conversationId, Date.now());
    if (lastView?.conversationId === conversationId) return lastView;
    const began = deps.store.conversation(conversationId)?.startedAt ?? Date.now();
    return new CallView(deps, conversationId, began, Date.now, deps.store.callView<CallRecord>(conversationId));
  }

  /** `voice`: the phone's choice, or null for the settings' default. */
  async function startSession(timing: OpeningTiming, sdp: string, conversationId: string, open: Opening, recallDays: number, accepted: number, voice: string | null, created?: () => void, news = false, readingStyle?: ReadingStyle, readingVoice?: string, fast = false, phoneBuild: string | null = null, keepReplies: KeepReplies = "send", confirm: ConfirmLevels = READBACK_ALL, wakeWord?: string, promptsBack = false, greeting: Greeting = "news", newThreadPrompt: NewThreadPrompt = "ask", newThreadDefaults?: NewThreadDefaults, threadNames: ThreadNames = "called", heard: Heard[] = [], announceNewsOnStart = true, callBackHangUp: CallBackHangUp = "hang_up", onAnswer?: () => void, spokenDetail: SpokenDetail = "gist", inCar = false, language?: CallLanguage) {
    // Nothing from an expired start should displace another phone's live call.
    requireDevice(timing);
    // 7 November: a call started again after hanging up lost its agenda and receipts on the phone.
    const view = viewFor(conversationId, open.kind !== "new");
    // A dictated reply kept for later as the call opened is closed already: its receipt is still this call's.
    if (open.kind === "draft" && open.draft.proposalId) view.adopt(open.draft.proposalId);
    function beginCall() {
      phoneAt = null;
      deps.store.dropHandoff(conversationId);
      openModes(deps.store, open.kind, Date.now(), open.kind === "gishgallop" ? open.batch.id : undefined);
    }
    try {
      if (!onAnswer) {
        starting = view;
        active?.session.close({ kind: "replaced" });
        beginCall();
      }
      // Keep exactly the names used to build this provider session's configuration.
      recordNames(deps, conversationId);
      const snapshot = current();
      const settings: Made = { recallDays, userContext: userContextNow(), voice: voice ?? snapshot.voice, readingStyle, readingVoice, fast, phoneBuild, settings: snapshot, keepReplies, confirm, wakeWord, threadNames, promptsBack, greeting, announceNewsOnStart, newThreadPrompt, newThreadDefaults, callBackHangUp, spokenDetail, inCar, ...(language ? { language } : {}) };
      const configStart = performance.now();
      const config = buildSessionConfig(sessionOptions(settings), deps, conversationId, new Date(), open);
      const configMs = Math.round(performance.now() - configStart);
      // A cloud account can also have a Demo object. Prepare the opening during its check, and spend only once idle.
      if (onAnswer && timing.otherWorld) {
        const other = await timing.otherWorld;
        if (other === "busy") throw new Refused(CALL_IN_PROGRESS);
        if (other === "unavailable") throw new Error("could not check the other voice session");
        requireDevice(timing);
      }
      const createStart = performance.now();
      const preCreateMs = Math.round(createStart - timing.arrival) + (timing.authMs ?? 0) + (timing.doPreambleMs ?? 0);
      creates.count++;
      let createdAt: number | undefined;
      const { sessionId, answerSdp, conn: live, providerCreateMs, attachMs, payloadBytes } = await (deps.createSession ?? createWebRtcSession)(cfg.apiKey, config, sdp, deps.log, {
        created: (id) => {
          createdAt = clock.now();
          deps.hangups.created(id, conversationId);
          if (timing.device) {
            attaching = { sessionId: id, deviceId: timing.device.id };
            if (!validDevice(timing)) {
              deps.hangups.close(id);
              throw new DeviceRevoked();
            }
          }
        },
        close: (id) => deps.hangups.close(id),
      }, deps.openSocket!);
      const spans = {
        trace_id: timing.traceId, auth_ms: timing.authMs, do_preamble_ms: timing.doPreambleMs, pre_create_ms: preCreateMs,
        queue_ms: timing.queueMs, caught_up_ms: timing.caughtUpMs, opening_reads_ms: timing.openingReadsMs, config_ms: configMs,
        provider_create_ms: providerCreateMs, attach_ms: attachMs, create_ms: Math.round(performance.now() - createStart), payload_bytes: payloadBytes,
      };
      const promote = () => {
        if (onAnswer) {
          deps.store.db.transaction(() => {
            beginCall();
            onAnswer();
          });
        }
        // The untold news is told only through a note that carries it, by the rule its prompt follows
        // (`resolveStartupPolicy`): none with speak-first off in Ops, new or rejoined. A call that doesn't tell it first (a
        // short hello, its line naming it without telling it, or Tone only) keeps it for when the user asks (`quiet`).
        const waitingForUser = open.kind === "resume" && awaitingUser.has(conversationId);
        const { speaks, news: newsMode, waitForUser } = resolveStartupPolicy(open, { speakFirstNew: snapshot.speakFirstNew, greeting, waitingForUser });
        if (waitForUser) awaitingUser.add(conversationId);
        else awaitingUser.delete(conversationId);
        const told = newsMode === "none" ? [] : heard.map((h) => (newsMode === "kept" ? { ...h, quiet: true as const } : newsMode === "after" ? { ...h, after: true as const } : h));
        const session = takeOn(live, sessionId, conversationId, open, settings, view, { created, news, heard: told, startedAt: onAnswer ? createdAt : undefined, deviceId: timing.device?.id });
        try {
          deps.store.saveResume(sessionId, settings);
        } catch (e) {
          deps.log(`voice ${sessionId}: couldn't keep what a restart would need to take it back (${describe(e)})`);
        }
        const watching = carried.get(conversationId);
        carried.delete(conversationId);
        lost.delete(conversationId);
        if (watching && open.kind === "resume") session.watch(watching);
        trackOf(sessionId, conversationId)("session_started", {
          opening: open.kind, staged: !!onAnswer, fast, voice: settings.voice, language: settings.language ?? "en", transport: "webrtc", config_version: snapshot.version, threads: namedItems(deps.briefing).length,
          starred: deps.store.stars().size, machines: machines().length, news: open.kind === "callback" ? open.replies.length : (open.kind === "new" || open.kind === "rejoin") && open.news ? open.news.items.length + open.news.more : 0,
          trace_id: spans.trace_id, auth_ms: spans.auth_ms, do_preamble_ms: spans.do_preamble_ms, pre_create_ms: spans.pre_create_ms,
          queue_ms: spans.queue_ms, caught_up_ms: spans.caught_up_ms, opening_reads_ms: spans.opening_reads_ms, config_ms: spans.config_ms,
          provider_create_ms: spans.provider_create_ms, attach_ms: spans.attach_ms, create_ms: spans.create_ms, payload_bytes: spans.payload_bytes,
        });
        if (timing.traceId) deps.log(JSON.stringify({ event: "session_timing", ...spans }));
        report({ kind: "started", sessionId, at: Date.now(), opening: open.kind, phoneBuild, brainRev, configVersion: snapshot.version });
        deps.log(`voice ${sessionId}: started (conversation ${conversationId}${open.kind === "new" ? "" : `, ${open.kind}`}; brain ${brainRev}, phone ${phoneBuild ?? "unknown"})`);
        if (stops !== accepted) session.close({ kind: "stopped_before_start" });
        // A call-back speaks first: the user is waiting to hear what the thread said. So does coming back from a reading,
        // or with a dictated reply to send, and a call the user started, new or rejoined: one that waits for the user can
        // seem dead (`speaksFirst`). Unless the user chose Tone only, or speak-first is switched off (Ops): those then wait,
        // as before 3 November.
        else if (onAnswer || speaks) session.speakFirst();
      };
      const revoked = !validDevice(timing);
      if (onAnswer || revoked) {
        // A phone revoked during creation gets no SDP or tools. Keep only the usage listener until close.
        stage(live, sessionId, conversationId, promote, snapshot, fast, timing.device?.id);
        if (revoked) {
          closeStaged(sessionId);
          throw new DeviceRevoked();
        }
        if (stops !== accepted) closeStaged(sessionId);
        return { sdp: answerSdp, sessionId, conversationId, spans, staged: true, expiresInMs: 26_000 };
      }
      promote();
      return { sdp: answerSdp, sessionId, conversationId, spans };
    } finally {
      attaching = null;
      if (starting === view) starting = null;
    }
  }

  const sessionOptions = (s: Made) => {
    const { liveModel, backendModel, prompts, speakFirstNew } = settingsOf(s);
    return { liveModel, backendModel, prompts, speakFirstNew, voice: s.voice, transport: "webrtc" as const, captions: true, recallDays: recallDaysOf(s), userContext: s.userContext, fast: s.fast, keepReplies: s.keepReplies, confirm: s.confirm, wakeWord: s.wakeWord, greeting: s.greeting, announceNewsOnStart: s.announceNewsOnStart, newThreadPrompt: s.newThreadPrompt, newThreadDefaults: s.newThreadDefaults, threadNames: s.threadNames, callBackHangUp: s.callBackHangUp, spokenDetail: s.spokenDetail, inCar: s.inCar, language: s.language };
  };
  /** Usage analytics for a session (contracts §5), with its ids on every event. */
  const trackOf = (sessionId: string, conversationId: string) => (event: string, props: Props = {}) =>
    deps.analytics?.track(event, { session_id: sessionId, conversation_id: conversationId, ...props }); // events-lint: forwards (each event is named where it's sent)

  /**
   * A live session becomes the brain's: its recording, its VoiceSession, the active one. Made just now, or (`startedAt`,
   * `recordingId`) taken back after a restart. If anything fails before a VoiceSession owns it, it's ended (the reaper
   * hangs it up until OpenAI confirms).
   */
  function takeOn(live: LiveConn, sessionId: string, conversationId: string, open: Opening, settings: Made, view: CallView, opts: { created?: () => void; news?: boolean; startedAt?: number; recordingId?: string; heard?: Heard[]; deviceId?: string } = {}): VoiceSession {
    const { readingStyle, readingVoice, fast, phoneBuild } = settings;
    const snapshot = settingsOf(settings);
    deps.conversations.speaks(conversationId, settings.language);
    const recordingId = opts.recordingId ?? sessionId;
    const policy = resolveStartupPolicy(open, { speakFirstNew: snapshot.speakFirstNew, greeting: settings.greeting, waitingForUser: open.kind === "resume" && awaitingUser.has(conversationId) });
    const recording = record(recordingId, conversationId, open, phoneBuild, snapshot);
    const conn = recording?.wrap(live) ?? live;
    // Why it was closing, if it was: a rollover or a hand-off whose connection drops before OpenAI's word still carries
    // the conversation on, though it ends as a dropped connection.
    let closing: EndReason | null = null;
    let session: VoiceSession;
    try {
      opts.created?.();
      const cap = deps.capMs;
      session = new VoiceSession(conn, { sessionId, conversationId }, {
        ...deps,
        capMs: typeof cap === "function" ? () => cap(sessionId) : cap,
        idleMs: snapshot.idleSeconds * 1000,
        maxMs: snapshot.maxMinutes * 60_000,
        startedAt: opts.startedAt,
        beforeClose: async (reason, watched) => {
          closing = reason;
          // A rollover: the phone asks why (`/api/wait`) and opens the next session in this conversation straight away.
          if (reason.kind === "rollover") {
            // Threads the user asked to hear about during the call are still watched in the next session.
            if (watched.length) carried.set(conversationId, watched);
            if (reason.lost) lost.add(conversationId);
            return deps.store.saveHandoff(conversationId, { handle: "", rollover: true });
          }
          // A hold (the tool saved it already; a pause the phrase check heard, here): the phone holds whether or not a
          // thread is watched for a call-back, which `holdAfter` arranges after it.
          if (reason.kind === "paused" && !deps.store.handoff(conversationId)) deps.store.saveHandoff(conversationId, { handle: "", hold: true });
          return holdAfter(deps, conversationId, reason, watched);
        },
        news: [
          ...(opts.news ? newsFor(conversationId).map((n) => (policy.news === "after" ? { ...n, after: true as const } : n)) : []),
          ...(opts.heard ?? []).map((h) => ({ ...h, said: () => h.said(conversationId) })),
        ],
        read: open.kind === "reading" || open.kind === "draft" || open.kind === "gishgallop" ? open.read : [],
        // Only an opening that tells its holds first says their lines; one that keeps its news has them heard with it.
        held: policy.news === "first" ? heldTold(open) : [],
        waitForUser: policy.waitForUser,
        onUserSpoke: () => { awaitingUser.delete(conversationId); },
        record: recording?.note,
        // The recording is finished once stored (the session's hang-up starts closing it); 30 s at most, for a slow upload.
        recorded: recording ? () => Promise.race([recording.done, new Promise<void>((r) => setTimeout(r, 30_000))]) : undefined,
        readingStyle,
        readingVoice,
        fast,
        keepReplies: settings.keepReplies,
        confirm: settings.confirm,
        wakeWord: settings.wakeWord,
        promptsBack: settings.promptsBack,
        newThreadPrompt: settings.newThreadPrompt,
        newThreadDefaults: settings.newThreadDefaults,
        callBackHangUp: settings.callBackHangUp,
        said: open.kind === "reading" ? open.said : undefined,
        // The same reads as the phone's cue (`/api/updates`), shared: told during the call as soon as they're seen.
        updates,
        versions: { brainRev, phoneBuild, configVersion: snapshot.version },
        liveNotices: snapshot.liveNotices,
        track: trackOf(sessionId, conversationId),
        opening: open.kind,
        programAsk: open.kind === "callback" ? open.programAsk : undefined,
        keptAsked: open.kind === "reading" ? open.kept?.keptId : open.kind === "draft" ? open.draft.newThread?.keptId : undefined,
        recordingRef: recording ? (deps.recordingRef?.(recordingId) ?? `lattice:sessions/${recordingId}.jsonl`) : undefined,
        usage: deps.meter ? (seconds) => deps.meter!.voice(sessionId, seconds, snapshot, fast) : undefined,
        liveModel: snapshot.liveModel,
        view,
      });
    } catch (e) {
      deps.log(`voice ${sessionId}: couldn't take the session on (${describe(e)}); hanging it up`);
      conn.terminate();
      throw e;
    }
    active = { id: sessionId, conversationId, session, view, deviceId: opts.deviceId };
    lastView = view;
    sessions.add(session);
    deps.engine?.callBegan();
    void session.done.then((end) => {
      sessions.delete(session);
      const over = active?.id === sessionId && !!active.over;
      if (active?.id === sessionId) active = null;
      // The call is over and the phone's stop, if it comes, finds no session to end (the time limit, a dropped
      // connection, the server closing it): its end is the call's end for its proposals, before its record is kept.
      try {
        // Not while another session carries the same conversation on (the phone rejoined it while this one was still
        // closing): that call's proposals are its own.
        if (endsCall(closing?.kind ?? end.kind) && active?.conversationId !== conversationId) deps.proposals.callEnded(conversationId);
      } catch (e) {
        deps.log(`voice ${sessionId}: couldn't end its proposals with the call (${describe(e)})`);
      }
      try {
        deps.engine?.callEnded(!over && phoneGoesOn(closing?.kind ?? end.kind));
      } catch (e) {
        deps.log(`voice ${sessionId}: couldn't look at what waited for its end (${describe(e)})`);
      }
      // The call's record for History and the Timeline: its agenda and receipts as it ended.
      try {
        deps.store.saveCallView(sessionId, view.final());
      } catch (e) {
        deps.log(`voice ${sessionId}: couldn't keep its agenda and receipts (${describe(e)})`);
      }
      report({ kind: "ended", sessionId, at: Date.now(), end: end.kind, billedS: end.billedSeconds, turns: end.turns, firstAudioMs: end.firstAudioMs, answerP50Ms: end.answerP50Ms });
    });
    return session;
  }

  /**
   * After a restart (Cloudflare resets a Durable Object now and then; 5 November, 11 minutes into a call): the newest
   * session the last run never ended, if it's still within its time cap, is attached again and carries on where it was,
   * its cap counted from when it began. Returns the ids taken back; the rest are for the reaper to hang up. What was said
   * in the gap, about a second, isn't heard by the brain.
   */
  async function reattach(): Promise<string[]> {
    let live: ReturnType<Store["liveSessions"]>;
    try {
      // Each session keeps its own cap (its settings); none can be longer than the cap's top.
      live = deps.store.liveSessions(Date.now() - Math.max(cfg.maxSessionMs, MAX_MINUTES_CAP * 60_000) - ROLL_LATE);
    } catch (e) {
      deps.log(`voice: couldn't read which sessions to take back (${describe(e)})`);
      return [];
    }
    const s = live.at(-1);
    if (!s || active) return [];
    const attach = deps.attachSession ?? ((id, log, track, open) => attachSession(cfg.apiKey, id, log, track, open));
    try {
      const conn = await attach(s.id, deps.log, { close: (id) => deps.hangups.close(id) }, deps.openSocket!);
      // A session kept before its context file was: the file as it is now, kept for the rest of the call.
      const made = s.resume as Made;
      takeOn(conn, s.id, s.conversationId, { kind: "resume" }, { ...made, userContext: made.userContext ?? userContextNow() }, viewFor(s.conversationId, true), { startedAt: s.startedAt, recordingId: `${s.id}.after-restart-${Date.now().toString(36)}` });
      deps.log(`voice ${s.id}: taken back after a restart (${Math.round((Date.now() - s.startedAt) / 1000)} s into the session)`);
      trackOf(s.id, s.conversationId)("session_reattached", { age_s: Math.round((Date.now() - s.startedAt) / 1000) });
      return [s.id];
    } catch (e) {
      deps.log(`voice ${s.id}: couldn't take it back after a restart (${describe(e)})`);
      return [];
    }
  }

  /** A session's recording, with what replaying it needs to begin with; none if recording is off or can't start. */
  function record(sessionId: string, conversationId: string, open: Opening, phoneBuild: string | null, settings: Settings) {
    try {
      return deps.recordings?.start(sessionId, {
        conversation: conversationId,
        brainRev,
        phoneBuild,
        configVersion: settings.version,
        opening: open.kind === "callback" ? { kind: open.kind, news: open.replies.map((r) => r.handle) } : { kind: open.kind },
        idleMs: settings.idleSeconds * 1000,
        maxMs: settings.maxMinutes * 60_000,
        // Not settled subagents: nothing names or acts on them, and they're most of a busy T3's threads.
        threads: deps.briefing.allItems().filter((i) => !(i.parentId && i.settled)),
        starred: [...deps.store.stars()],
        ...(deps.demo ? { demo: true } : {}),
      }, { audio: deps.keepCallAudio?.() ?? false });
    } catch (e) {
      deps.log(`voice ${sessionId}: couldn't start its recording (${describe(e)})`);
      return undefined;
    }
  }

  /** Every open top-level thread, newest first, with what the briefing knows and its star: the phone's picker. */
  function threadRows(view = deps.briefing.view()) {
    const now = Date.now();
    const stars = deps.store.stars();
    const set = deps.store.threadNotifies();
    const cards = new Map(view.cards.map((c) => [c.itemId, c]));
    // Its own status and "New reply" within seconds, before the next briefing (briefing.ts `ahead`): this list, Home's
    // state (`slimState`) and a row's Done and Stop alone.
    const ahead = deps.briefing.ahead(view);
    const purposes = deps.store.purposeLines();
    const named = namedItems(deps.briefing).map((n) => ({
      ...n, item: { ...n.item, threadGroup: currentGroup(deps.adapter, n.item) },
    }));
    const handles = new Map(named.map((n) => [n.id, n.handle]));
    const labels = new Map(threadGroups(named.map((n) => n.item), handles).map((g) => [g.id, g.label]));
    function membership(i: WorkItem) {
      const g = i.threadGroup;
      if (g === undefined) return {};
      const label = g && labels.get(g.id);
      return { threadGroup: g && label && label !== g.name ? { ...g, label } : g, canGroup: false };
    }
    return named
      .map(({ id, handle, group, item }) => ({
        // `project` is the group without its computer, so the phone's filter has one entry per project.
        id, name: handle, group, project: item.project ?? group, machine: item.machine ?? null, status: (ahead.get(id) ?? item).status, updatedAt: (ahead.get(id) ?? item).updatedAt, starred: stars.has(id), snoozedUntil: item.snoozedUntil,
        ...membership(item),
        state: (ahead.get(id) ?? cards.get(id))?.state ?? null, summary: (ahead.get(id) ?? cards.get(id))?.summary ?? null,
        // Also covers a question inferred from a reply, which has no work-system questionId.
        ...(cards.get(id)?.ask ? { questionKey: questionKey(cards.get(id)!) } : {}),
        // What it was started for (purposes.ts), the line under its name on its page; null until one is written.
        purpose: purposes.get(id) ?? null,
        // The question it asks now, by its work system's id, or null: the phone takes away a question's notification
        // once its thread no longer asks it (docs/launch/engine.md §11, stage 2, Answered elsewhere).
        questionId: item.pendingQuestion ? item.questionId ?? null : null,
        // A command it holds until you let it run from the phone (Commands that wait; Fable's 4-H2): its card on the thread,
        // on every level. Null otherwise.
        held: item.gate && item.questionId ? { questionId: item.questionId, command: item.gate.command, matched: item.gate.matched, since: item.gate.since } : null,
        // Its own notifications (docs/launch/engine.md §11, 3.1): its page's picker, Settings' Threads set by hand, and
        // the crossed bell by a followed thread set to Nothing.
        notify: notifyOf(set.get(id)?.notify, stars.has(id)),
        // Its computer offline past the grace, since when it was last heard from (ms), else null (stage 3.7; Fable, topic
        // 12): the phone's row says "Quartz offline · was running" rather than running.
        offlineSince: offlineOf(deps.adapter, id, now)?.since ?? null,
        // Project icon hash key into `GET /api/threads`'s `icons` map, or null when no repo icon was discovered.
        icon: item.icon ?? null,
      }))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  // The initial GET can start summaries. A question may already have arrived by the time the POST reaches us.
  type PendingQuestions = ReturnType<typeof deps.briefing.pendingQuestions>;
  function questionTag(view: BriefingView, pending: PendingQuestions = []) {
    const keys = view.cards.filter((c) => c.ask && homeNeedsYou(c)).map((c) => [c.itemId, questionKey(c)]);
    for (const q of pending) keys.push([q.itemId, q.contentKey]);
    return keys.length ? etagOf(JSON.stringify(keys)) : "";
  }

  /** Home reads its cards and threads separately. Don't put one question's buttons on the next. */
  function slimState(view: BriefingView, tag = questionTag(view), live?: WorkItem[]) {
    const ahead = deps.briefing.ahead(view, live);
    const news = view.cards.map((c) => ahead.get(c.itemId) ?? c);
    return {
      questionTag: tag,
      cards: view.cards.map(({ itemId, handle, state, ask, answers, contentKey, reply }, i) => ({
        itemId, handle, state, ...(ask ? { ask, questionKey: questionKey({ itemId, contentKey, reply }) } : {}),
        ...(answers?.length ? { answers } : {}), ...(news[i].unread ? { unread: true } : {}), ...(news[i].unheard ? { unheard: news[i].unheard } : {}),
      })),
      unread: news.filter((c) => c.unread).length,
      memory: [],
      following: [],
      machines: machines(),
      activeSession: active?.id ?? null,
      billingAlert: deps.hangups.alert(),
      version: { rev: brainRev },
    };
  }

  /** Give Home a short question directly from the computer while the classifier is still working. No choices,
   * changes to the store, notifications or voice. The final GETs always replace this temporary view. */
  function firstQuestions(seen: string | undefined, preview: boolean) {
    const view = deps.briefing.view();
    const pending = preview ? deps.briefing.pendingQuestions() : [];
    const tag = questionTag(view, pending);
    if (!tag || tag === seen) return;
    const state = { updatedAt: view.updatedAt, ...slimState(view, tag) };
    const threads = threadRows(view);
    if (pending.length) {
      const byId = new Map(pending.map((q) => [q.itemId, q]));
      const cards = new Map(state.cards.map((c) => [c.itemId, c]));
      for (const row of threads) {
        const q = byId.get(row.id);
        if (!q) continue;
        const previous = cards.get(row.id);
        row.questionKey = q.contentKey;
        row.summary = null;
        row.state = "needs_decision";
        cards.set(row.id, {
          itemId: row.id, handle: row.name, state: row.state, ask: q.ask, questionKey: q.contentKey,
          unread: previous?.unread, unheard: previous?.unheard,
        });
      }
      state.cards = [...cards.values()];
    }
    return { state, threads };
  }

  // Local to this account and world. A second POST joins exactly the same work, with the original deadline.
  // A finished or expired id is already done. In particular a retry never starts a second refresh.
  const refreshing = new Map<string, Promise<void>>();
  async function manualRefresh(body: { early?: string; seen?: string; waitFor?: string } | null) {
    const complete = () => send(200, { ok: true, updatedAt: deps.briefing.view().updatedAt });
    if (typeof body?.waitFor === "string") {
      await refreshing.get(body.waitFor);
      return complete();
    }
    const timers = new Map<boolean, ReturnType<typeof setTimeout>>();
    const stop: (() => void)[] = [];
    const question = body?.early === "questions" && new Promise<NonNullable<ReturnType<typeof firstQuestions>>>((resolve, reject) => {
      const available = (preview: boolean) => {
        if (timers.has(preview)) return;
        timers.set(preview, setTimeout(() => {
          timers.delete(preview);
          // A question could have changed again or been answered during the grace period.
          try {
            const snapshot = firstQuestions(body.seen, preview);
            if (snapshot) resolve(snapshot);
          } catch (e) {
            reject(e);
          }
        }, preview ? PREVIEW_GRACE_MS : QUESTION_GRACE_MS));
      };
      stop.push(deps.briefing.onQuestion(() => available(false)));
      stop.push(deps.briefing.onPendingQuestion(() => available(true)));
      if (typeof body.seen === "string" && questionTag(deps.briefing.view()) !== body.seen) available(false);
      if (deps.briefing.pendingQuestions().length) available(true);
    });
    try {
      deps.briefing.looking();
      const read = deps.refresh().catch((e) => deps.log(`briefing: manual refresh failed: ${describe(e)}`));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, REFRESH_WAIT_MS)));
      const done = Promise.race([read, timeout]).finally(() => clearTimeout(timer));
      const snapshot = question ? await Promise.race([done, question]) : await done;
      if (!snapshot) return complete();
      const waitFor = randomUUID();
      refreshing.set(waitFor, done);
      void done.then(() => refreshing.delete(waitFor));
      deps.waitUntil?.(read);
      return send(200, { ok: true, updatedAt: snapshot.state.updatedAt, early: { waitFor, ...snapshot } });
    } finally {
      for (const off of stop) off();
      for (const timer of timers.values()) clearTimeout(timer);
    }
  }

  /**
   * A tap on the phone that changes a thread (contracts §3): carried out at once, the signed-in tap being the user's yes,
   * and kept for the timeline. An unsettle is of a settled thread; anything else of an open one. `fields`: a snooze's
   * `until`, a reply's `message` (and a kept reply's `keptId`, and its `draftId` if it was dictated).
   */
  /** Parses an optional Walkie-Talkie `watch` block on `POST /api/reply`, which arms a wait atomically before returning. */
  function parseReplyWatch(raw: unknown): { conversationId: string; timeoutMinutes: number; loop: LoopMode } | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const w = raw as Record<string, unknown>;
    if (typeof w.conversationId !== "string" || !CONVERSATION_ID.test(w.conversationId)) return null;
    const isPb = (x: unknown): x is LoopMode["playback"] => x === "read" || x === "point_by_point" || x === "talk";
    const isAfter = (x: unknown): x is NonNullable<LoopMode["afterInput"]> => x === "confirm" || x === "auto_send" || x === "draft";
    const playback: LoopMode["playback"] = isPb(w.playback) ? w.playback : "read";
    const longFallback: LoopMode["playback"] | undefined = isPb(w.longFallback) ? w.longFallback : undefined;
    const longParagraphs = typeof w.longParagraphs === "number" && Number.isInteger(w.longParagraphs) && w.longParagraphs >= 2 && w.longParagraphs <= 30 ? w.longParagraphs : undefined;
    const timeoutMinutes = typeof w.timeoutMinutes === "number" && Number.isInteger(w.timeoutMinutes) && w.timeoutMinutes >= 5 && w.timeoutMinutes <= 60 ? w.timeoutMinutes : 30;
    const skillId = typeof w.skillId === "string" && w.skillId.length <= 64 ? w.skillId : undefined;
    const afterInput = isAfter(w.afterInput) ? w.afterInput : undefined;
    return {
      conversationId: w.conversationId,
      timeoutMinutes,
      loop: { playback, ...(longFallback ? { longFallback } : {}), ...(longParagraphs !== undefined ? { longParagraphs } : {}), ...(skillId ? { skillId } : {}), ...(afterInput ? { afterInput } : {}) },
    };
  }

  /** A missing action can be a managed restriction, local read-only access or an older connector. */
  function tapRefusal(target: string, action: TapAction | "start_work"): string | null {
    const actions = deps.adapter.actionsFor?.(target) ?? deps.adapter.actions;
    if (actions.includes(action)) return null;
    const policy = deps.adapter.orgRefusalFor?.(target, action);
    if (policy) return policy;
    if (action === "start_work") return "Your computer only lets 10 & 2 listen in, so nothing was started.";
    if (action === "follow_up") return "Your computer only lets 10 & 2 listen in, so nothing was sent.";
    if (action === "stop" && !actions.includes("follow_up")) return "Your computer only lets 10 & 2 listen in, so nothing was stopped.";
    return "Your computer can't do that yet. Update 10 & 2 on it, then try again.";
  }

  async function tapped(body: any, action: TapAction, fields: { until?: string; message?: string; keptId?: string; keptIds?: string[]; draftId?: string; questionId?: string; replyPrompt?: ReplyPrompt; questionKey?: string; afterReply?: string; guard?: Record<string, MemberSnap>; todoId?: string; attachments?: Attachment[] } = {}): Promise<Response> {
    // From a notification: an answer to its question, or a write after its reply (a quick reply or Reply…, Fable's 4-K).
    // A kept answer to a question (a Decision Deck's, sent from Drafts) is bound to it, but isn't from a notification.
    const noted = !!((fields.questionId && !fields.keptId && !fields.keptIds?.length) || fields.afterReply);
    const watch = action === "follow_up" && body.watch !== undefined ? parseReplyWatch(body.watch) : null;
    if (action === "follow_up" && body.watch !== undefined && !watch) return send(400, { error: "watch must include a valid conversationId" });
    const answer = noted ? (p: Proposal) => answerWithNote(p, body.typed === true) : tapAnswer;
    // A question's tap: whatever the brain answers, refusals included, the phone puts the line after the tap in its
    // notification's place, so from now on nothing is there for "Already answered." to replace (engine.ts `tapping`).
    if (noted && fields.questionId && typeof body.id === "string") deps.engine?.tapping(body.id, fields.questionId);
    const again = earlierTap(body, (p) => p.action === action && p.targets[0]?.itemId === body.id && p.fields.until === fields.until && p.fields.message === fields.message && p.fields.questionId === fields.questionId
      && p.fields.questionKey === fields.questionKey && (fields.questionKey && fields.replyPrompt === undefined || sameReplyPrompt(p.fields.replyPrompt, fields.replyPrompt))
      && p.fields.afterReply === fields.afterReply && sameFiles(p, fields.attachments), answer);
    if (again) return again;
    // Answering from a notification is Road Trip's and up (docs/launch/engine.md §8, §12 5): a button left on an old
    // notification after a downgrade is refused, with no level named; the app answers it on every level.
    if (noted && deps.engine && !deps.engine.limits().answerFromNotification) return notFromNote();
    // CLI `10and2 ask` signals (`s-` question IDs) dispatch directly through SignalRouter BEFORE ordinary thread lookup,
    // supporting both bound threads (even alongside a native question) and standalone `--source` scripts.
    if (action === "follow_up" && typeof fields.questionId === "string" && fields.questionId.startsWith("s-")) {
      const msg = typeof fields.message === "string" ? fields.message : "";
      const reqId = typeof body.requestId === "string" ? body.requestId : null;
      if (reqId) {
        const prior = sigReplyCache.get(reqId);
        if (prior) {
          if (prior.sigId !== fields.questionId || prior.message !== msg) {
            return send(409, { error: "That requestId was already used for another reply.", note: "That requestId was already used for another reply.", named: false });
          }
          return send(prior.status, prior.body);
        }
      }
      if (privacyOf(own).security === "faceid" && body.faceId !== true) {
        const err = "Use Face ID on your phone to send this answer.";
        return send(409, { error: err, note: err, named: false });
      }
      const cliAsk = signalRouter.findAsk(fields.questionId);
      if (!cliAsk) return send(404, { error: "That question is no longer open.", note: ANSWERED_NOTE, named: false });
      const rawIdx = typeof body.choiceIndex === "number" && Number.isInteger(body.choiceIndex) ? body.choiceIndex : undefined;
      const choiceIndex = rawIdx !== undefined && cliAsk.signal.choices && rawIdx >= 0 && rawIdx < cliAsk.signal.choices.length
        ? rawIdx
        : cliAsk.signal.choices?.indexOf(msg);
      const r = await signalRouter.answer(fields.questionId, {
        answer: msg,
        ...(choiceIndex !== undefined && choiceIndex >= 0 ? { choiceIndex } : {}),
        by: body.typed === true ? "reply" : "tap",
      });
      const respStatus = r.ok ? 200 : 409;
      const respBody = r.ok
        ? { ok: true, id: fields.questionId, state: "executed", result: "Sent.", note: `Sent "${msg}".`, named: true }
        : { error: r.error, note: r.error, named: false };
      if (reqId) {
        if (sigReplyCache.size >= 200) sigReplyCache.delete(sigReplyCache.keys().next().value!);
        sigReplyCache.set(reqId, { sigId: fields.questionId, message: msg, status: respStatus, body: respBody });
      }
      return send(respStatus, respBody);
    }
    const thread = typeof body.id === "string" ? namedItems(deps.briefing, action === "unsettle").find((n) => n.id === body.id) : undefined;
    // A question's thread that's gone or done has moved on from it too; so has a reply's (its words kept in Drafts while
    // it's still listed, settled).
    if (!thread && fields.afterReply) return notWritten(body, fields.afterReply, "moved_on");
    if (!thread) return send(404, { error: action === "unsettle" ? "no such settled thread" : "no such open thread", ...(fields.questionId ? { note: ANSWERED_NOTE, named: false } : {}) });
    // Its row can be ahead of the briefing: refused only where neither would have it. The tap itself goes by the thread now.
    const says = [thread.item.status, (deps.briefing.ahead().get(thread.id) ?? thread.item).status];
    if (action === "settle" && says.every((x) => x === "running")) return send(409, { error: `${thread.handle} is still working. Settle it once it finishes.` });
    if (action === "stop" && !says.some((x) => x === "running" || x === "waiting")) return send(409, { error: `${thread.handle} isn't running right now.` });
    const error = tapRefusal(thread.id, action);
    if (error) return send(409, { error, ...(fields.questionId ? { note: error, named: false } : {}) });
    const cannot = fields.attachments && attachmentRefusal(thread.id);
    if (cannot) return send(409, { error: cannot });
    // A suggested answer is an editable tap. Also bind any actual prompt so the connector can recheck it.
    if (fields.questionKey && fields.replyPrompt === undefined) fields.replyPrompt = replyPromptOf(thread.item);
    // How it was agreed to, kept with a send (the Timeline's "how each send was approved").
    const how = action === "follow_up" ? approvedOf(body) : {};
    // Keep a match from before Send. A fast reply can replace the card before the receipt arrives.
    const answered: string[] = action === "follow_up" && !noted
      ? (Array.isArray(body.parts) ? body.parts.map((part: any) => part?.messageId) : [body.messageId])
        .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
      : [];
    const atSend = answered.length ? deps.briefing.view().cards.find((c) => c.itemId === thread.id)?.reply : null;
    const sentAt = Date.now();
    const p = await deps.proposals.tap(action, { itemId: thread.id, handle: thread.handle, group: thread.group }, { ...fields, ...how }, body.requestId);
    deps.log(`tap ${p.id} ${action} ${thread.id} → ${p.state}`);
    // The phone reads its list again as soon as this answers.
    if (p.state === "executed") {
      if (action === "settle" || action === "unsettle") deps.briefing.moved(thread.id, { settled: action === "settle" });
      else if (action === "snooze" || action === "unsnooze") deps.briefing.moved(thread.id, { snoozedUntil: fields.until ?? null });
    }
    if (deps.analytics) trackChange(deps.analytics.track, p, tapVia(body.via, !!fields.keptId), body.dictated === true);
    // Walkie-Talkie (`loop` archetype): arm the wait BEFORE returning so fast replies aren't missed. Only on a clean send.
    let watched = false;
    if (watch && p.state === "executed") {
      const heardQuestion = thread.item.pendingQuestion ? (thread.item.questionId ?? null) : undefined;
      deps.waits.start(
        watch.conversationId,
        [{ item: thread.item, handle: thread.handle, since: sentAt, ...(heardQuestion !== undefined ? { heardQuestion } : {}) }],
        { via: "tap", watchMs: watch.timeoutMinutes * 60_000, mode: { loop: watch.loop } },
        sentAt,
      );
      watched = true;
    }
    // The send is final. A failed lookup must never turn it into a failed send. A retry above returns the original
    // receipt without looking at a different message id or advancing to a reply that arrived during the send.
    if (p.state === "executed" && answered.length) {
      await markThrough(deps, thread.id, answered, null, atSend)
        .catch((e) => deps.log(`reads: couldn't mark the reply answered on ${thread.id} (${describe(e)})`));
    }
    // The user answered the question: its news was heard (engine.ts `tapped`).
    if (fields.questionId && (p.state === "executed" || p.state === "unknown")) deps.engine?.tapped(thread.id, fields.questionId);
    // Sent from a notification (Fable's 4-K), or it may have gone (its outcome not known: Fable, 4-K's review): its
    // reply's news was had, and the thread's next reply notifies once.
    if (noted && (p.state === "executed" || p.state === "unknown")) deps.engine?.wrote(thread.id, fields.afterReply ?? null, fields.questionId);
    // Not sent after a reply it has moved on from (typed words), or with its computer offline (any words): kept in Drafts.
    if (fields.afterReply && p.state === "cancelled" && (p.result === WRITE_OFFLINE || (p.result === MOVED_ON && body.typed === true))) keepWritten(body, thread);
    // Typed words answering a question, with its computer offline (Fable, 4-K's review): kept there too.
    if (typedOffline(p, body.typed === true)) keepWritten(body, thread, p.fields.questionId);
    return watched ? tapAnswer(p, { watching: true, conversationId: watch!.conversationId }) : answer(p);
  }

  /**
   * A write from a reply's notification that didn't go (Fable's 4-K), its words kept in Drafts under its thread, by its
   * request id, so the same request again keeps one.
   */
  function keepWritten(body: any, thread: { id: string; handle: string; group: string; item: WorkItem }, questionId?: string) {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return;
    const id = `K-W${createHash("sha256").update(String(body.requestId)).digest("hex").slice(0, 16)}`;
    // A typed answer is editable. Keep the notification's prompt ID even if the cached list
    // has moved on. A write from a reply notification must never become an answer.
    const latest = replyPromptOf(thread.item);
    const replyPrompt: ReplyPrompt = questionId ? { kind: latest?.id === questionId && latest.kind !== "held" ? latest.kind : "input", id: questionId } : null;
    deps.store.keepReply({ id, threadId: thread.id, threadName: thread.handle, project: thread.group, text, note: null, draftId: null, conversationId: TAP, keptAt: Date.now(), replyPrompt });
    deps.log(`tap ${String(body.requestId)}: a write from a notification didn't go; kept as ${id}`);
  }

  /**
   * The answer to a write from a reply's notification refused before it reached the proposals (its thread gone from the
   * open threads): 409 with the line for its notification's place (`notWrittenLine`), its words kept in Drafts when its
   * thread is still listed (settled) and they were typed.
   */
  function notWritten(body: any, reachOut: string, why: "moved_on" | "offline"): Response {
    const r = deps.store.reachOut(reachOut);
    const settled = namedItems(deps.briefing, true).find((n) => n.id === body.id);
    const typed = body.typed === true && !!settled;
    if (typed) keepWritten(body, settled!);
    const names = privacyOf(own).names;
    const note = notWrittenLine({ why, thread: settled?.handle ?? r?.news.handle ?? "", names: names && !!(settled ?? r), machine: null, computers: 1, typed });
    return send(409, { error: why === "moved_on" ? MOVED_ON : WRITE_OFFLINE, note, named: names && !!(settled ?? r) });
  }

  /**
   * Typed words answering a question (Reply…) not sent because its computer is offline: kept in Drafts (Fable, 4-K's
   * review). Known by the refusal's own mark (`offline`), never by its words (the skeptic, 4-K's second review).
   */
  function typedOffline(p: Proposal, typed: boolean): boolean {
    return typed && !!p.fields.questionId && p.state === "cancelled" && p.fields.offline === true;
  }

  /** A notification's button tapped on a level that doesn't answer from one: nothing sent, the line naming no level. */
  const notFromNote = () => send(403, { error: NOT_FROM_NOTE, code: "forbidden", note: NOT_FROM_NOTE, named: false });

  /** A tap's answer: what became of it, a sentence for the phone when it didn't go through. `threadId`: the thread a start made. */
  const tapAnswer = (p: Proposal, more: object = {}) =>
    p.state === "executed" ? send(200, { ok: true, state: p.state, result: p.result, ...(p.action === "start_work" && p.fields.itemId ? { threadId: p.fields.itemId } : {}), ...more }) : send(p.state === "unknown" ? 502 : 409, { error: p.result ?? "Nothing was changed.", ...more });

  /**
   * A tap on one of a question's options (a notification's button): the tap's answer, with `note`, the line the phone
   * shows in the notification's place (docs/launch/engine.md §11, stage 2, After a tap). With thread names hidden
   * (Privacy) it names none. `named`: whether it names the thread, so a phone whose names were hidden since (the answer
   * on its way) shows one of its own that doesn't (ios/Driver/Notes.swift `line`).
   */
  const answerWithNote = (p: Proposal, typed = false) => {
    // The level changed while it was prepared (Proposals' last look before it goes): refused as one tapped after it.
    if (p.state === "cancelled" && p.result === NOT_FROM_NOTE) return notFromNote();
    const names = privacyOf(own).names;
    // A write after a reply (Fable's 4-K) the thread has moved on from, or its computer offline, or typed words
    // answering a question with its computer offline: the line for its notification's place, which says whether its
    // words are in Drafts (they are when typed, or offline).
    const offlineAnswer = typedOffline(p, typed);
    if ((p.fields.afterReply && p.state === "cancelled" && (p.result === MOVED_ON || p.result === WRITE_OFFLINE)) || offlineAnswer) {
      const offline = p.result === WRITE_OFFLINE || offlineAnswer;
      const item = deps.briefing.allItems().find((i) => i.id === p.targets[0]?.itemId);
      const computers = deps.adapter.connectionStatus?.().length || new Set(deps.briefing.allItems().map((i) => i.machine ?? "")).size;
      const note = notWrittenLine({ why: offline ? "offline" : "moved_on", thread: p.targets[0]?.handle ?? "", names, machine: item?.machine ?? null, computers, typed });
      return tapAnswer(p, { note, named: names && !offline });
    }
    const to = names ? ` to ${p.targets[0]?.handle ?? "your thread"}` : "";
    const refused = p.result ?? "Nothing was sent.";
    const naming = p.targets.some((t) => refused.includes(t.handle));
    // Typed words that went, names hidden: none of them on the lock screen ("Sent.", as the iPhone's own line; Fable's
    // 4-0 (5), the skeptic, 4-K's second review).
    const note = p.state === "executed" ? (typed && !names ? "Sent." : `Sent${to}: ${p.fields.message ?? ""}`)
      : p.state === "unknown" ? `Sent${to}, but it may not have arrived.`
      // A refusal that names the thread (a receipt's "Failed for API: …") doesn't, with names hidden.
      : !names && naming ? "Nothing was sent."
      : refused;
    return tapAnswer(p, { note, named: names && (p.state === "executed" || p.state === "unknown" || naming) });
  };

  /**
   * The phone's id for a tap: sent again (its answer was lost, or twice at once), it's answered with the first's outcome,
   * if it's the same change (`same`). Null: a new tap. A malformed id is 400. Answered without waiting when it's new,
   * so the same tap sent twice at once finds the first one kept.
   */
  function earlierTap(body: any, same: (p: Proposal) => boolean, answer: (p: Proposal) => Response = tapAnswer): Response | Promise<Response> | null {
    if (body.requestId !== undefined && !(typeof body.requestId === "string" && CONVERSATION_ID.test(body.requestId))) return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
    const earlier = body.requestId ? deps.proposals.earlierTap(body.requestId) : null;
    if (!earlier) return null;
    if (!same(earlier.proposal)) return send(409, { error: "That tap was already used for another change. Try again." });
    return earlier.done.then((p) => answer(p));
  }

  /** Answers being carried out now, by request id: the same tap sent again (a lost answer, a double tap) joins its run. */
  const answering = new Map<string, Promise<Proposal>>();

  /**
   * Send or Don't, tapped for proposal `id` (contracts §3, "In a call"): only for a change still waiting for a yes in the
   * live call. The signed-in tap is the user's yes or "don't": it's carried out (or called off) as the spoken one is, and
   * Driver is told so it can say so. `requestId` makes it safe to send again: the same id is answered with what became
   * of the proposal; the same id for another proposal or the other button is 409.
   */
  async function tappedAnswer(body: any, id: string, verb: "confirm" | "cancel", via: "call" | "approve" = "call"): Promise<Response> {
    const requestId = body.requestId;
    if (!(typeof requestId === "string" && CONVERSATION_ID.test(requestId))) return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
    const key = `answer:${requestId}`;
    const earlier = deps.store.get(key);
    if (earlier) {
      if (earlier !== `${verb}:${id}`) return send(409, { error: "That tap was already used for another change. Try again." });
      return answerOf(verb, await (answering.get(requestId) ?? deps.store.proposal(id)!));
    }
    const p = deps.store.proposal(id);
    if (!p || p.conversationId === TAP) return send(404, { error: "No such change." });
    if (!active || starting || active.conversationId !== p.conversationId) return send(409, { error: "That call has ended, so nothing was changed." });
    // Hanging up: the call can no longer tell the user what became of it.
    if (active.session.closing) return send(409, { error: "That call is ending, so nothing was changed." });
    // The id is this proposal's from here on, whatever the answer: sent again for another, it's refused.
    deps.store.set(key, `${verb}:${id}`);
    // Answered already, aloud or with a tap from another request: what became of it.
    if (p.state !== "proposed") return answerOf(verb, p);
    if (Date.now() > p.expiresAt) {
      deps.store.putProposal({ ...p, state: "expired" });
      return answerOf(verb, { ...p, state: "expired" });
    }
    const session = active.session;
    const track = trackOf(active.id, active.conversationId);
    const run = (async () => {
      if (verb === "confirm") await deps.proposals.confirm(p.conversationId, id, "tap");
      else deps.proposals.cancel(p.conversationId, id);
      const after = deps.store.proposal(id)!;
      deps.log(`tap ${requestId}: ${verb} ${id} → ${after.state}`);
      track("proposal_answered", { answer: verb === "confirm" ? "yes" : "no", via: "tap", action: p.action });
      if (verb === "confirm") trackChange(track, after, "voice");
      session.tapped(verb, after, via);
      return after;
    })();
    answering.set(requestId, run);
    try {
      return answerOf(verb, await run);
    } finally {
      answering.delete(requestId);
    }
  }

  /**
   * Face ID, asked on the phone's screen by itself for proposal `id` waiting in the live call, didn't see the user: it
   * failed, or nobody was seen within 15 s of its sheet (stage 2b; Fable's 2b topic 6). The send is kept in Drafts as
   * "Waiting for your Face ID", and the voice says "I couldn't see you…". Cancel on the sheet isn't this. Nothing is sent.
   */
  function unseenAnswer(id: string): Response {
    const p = deps.store.proposal(id);
    if (!p || p.conversationId === TAP) return send(404, { error: "No such change." });
    if (!active || starting || active.conversationId !== p.conversationId || active.session.closing) return send(409, { error: "That call has ended." });
    if (p.state !== "proposed") return send(409, { error: NO_LONGER_WAITING });
    const kept = deps.proposals.unseen(id);
    if (!kept) return send(409, { error: NO_LONGER_WAITING });
    active.session.unseen(p);
    return send(200, { ok: true, keptId: kept.id });
  }

  /**
   * "Approve to send" answered from its notification (stage 2b; Fable's 2b topic 7), `id` its send's: during the call a
   * proposal still waiting there (`P-…`), Approve its Send, Don't send its Don't, which the voice tells ("Sent.", "Not
   * sent."); after it, a reply or prompt kept waiting for Face ID (`K-…`, or a proposal kept since), Approve sending it
   * as Send in Drafts does, Don't send leaving it in Drafts as an ordinary draft. The phone asked for Face ID before an
   * Approve. One no longer waiting: "That's no longer waiting, so nothing was sent." The answer is a tap's (`note`).
   */
  async function approvalAnswer(body: any, id: string): Promise<Response> {
    const approve = body.approve === true;
    const p = /^P-/.test(id) ? deps.store.proposal(id) : null;
    if (p && p.state === "proposed" && p.conversationId !== TAP) {
      if (!active || starting || active.conversationId !== p.conversationId || active.session.closing) return send(409, { error: NO_LONGER_WAITING, note: NO_LONGER_WAITING, named: false });
      const res = await tappedAnswer(body, id, approve ? "confirm" : "cancel", "approve");
      if (res.status !== 200) return res;
      const answer = (await res.json()) as Record<string, unknown>;
      return send(200, { ...answer, note: approve ? typeof answer.result === "string" ? answer.result : "Sent." : "Nothing was sent.", named: false });
    }
    // A proposal kept since (its 120 s, the call's end, the car) is its kept reply now.
    const keptId = p?.state === "cancelled" && p.fields.keptId ? p.fields.keptId : /^K-/.test(id) ? id : null;
    const kept = keptId ? deps.store.keptReply(keptId) : null;
    // Don't send leaves the words in Drafts as an ordinary draft, whether or not it was still waiting: never lost.
    if (kept && !approve && !sendingKept.has(kept.id)) {
      if (kept.waiting) deps.store.keepReply({ ...kept, waiting: undefined });
      deps.log(`kept ${kept.id}: Don't send on Approve to send; it stays in Drafts`);
      return send(200, { ok: true, state: "kept", note: "Nothing was sent.", named: false });
    }
    // The same Approve again (a lost answer, a double tap): answered as the first, never sent twice (`earlierTap`).
    const again = approve && keptId && typeof body.requestId === "string" && deps.proposals.earlierTap(body.requestId);
    if (again) return sendKept({ ...body, keptId, via: "lock_screen" });
    if (!kept || kept.waiting !== "faceid" || sendingKept.has(kept.id)) return send(409, { error: NO_LONGER_WAITING, note: NO_LONGER_WAITING, named: false });
    return sendKept({ ...body, keptId: kept.id, via: "lock_screen" }, () => deps.analytics?.track("reply_kept", { action: "sent", count: 1 }));
  }

  /** What became of a proposal answered with a tap, as the phone shows it: like any tap's answer (`tapAnswer`). */
  function answerOf(verb: "confirm" | "cancel", p: Proposal): Response {
    const expired = "That waited too long for a yes, so nothing was changed. Ask again.";
    if (p.state === "expired") return send(409, { error: expired });
    if (verb === "cancel") {
      if (p.state === "cancelled") return send(200, { ok: true, state: "cancelled", result: "Nothing was changed." });
      return send(409, { error: p.state === "executing" ? "It's already being carried out and can't be stopped now." : `Too late: ${p.result ?? "it already happened."}` });
    }
    switch (p.state) {
      case "executed":
      case "partial":
      // Set up for later (stage 4b): agreed to with Schedule; nothing is sent until its time.
      case "scheduled":
        return send(200, { ok: true, state: p.state, result: p.result });
      case "unknown":
        return send(502, { error: p.result ?? "Couldn't tell whether that went through." });
      case "executing":
        return send(409, { error: "That's already being carried out." });
      case "failed":
        return send(409, { error: p.result ?? "That didn't go through." });
      case "cancelled":
        // A sentence from carrying it out ("… so I called this off"), or a short reason: a name changed, a newer change.
        return send(409, { error: p.result === "a name changed" ? "A thread changed since it was read back, so nothing was changed. Ask again." : p.result?.endsWith(".") ? p.result : "That was called off, so nothing was changed." });
      default:
        return send(409, { error: "Nothing was changed. Try again." });
    }
  }

  /** Kept replies being sent now: one is sent once at a time, and isn't changed or discarded meanwhile. */
  const sendingKept = deps.proposals.sendingKept;
  const earlierKept = () => send(409, { error: "Your earlier message may have been sent. Check the thread before sending again." });

  /**
   * Replies kept for later (contracts §3, "Kept replies"), newest first, as the phone's Drafts lists them: named as the
   * briefing names their threads now. One whose thread was settled since is listed, `settled`, for the user to decide;
   * one whose thread the briefing doesn't know is left out (still kept). One a send carried out has sent already (the
   * brain stopped before it was no longer kept: Drafts' several sent as one, say) is never listed, and no longer kept.
   */
  function keptSnapshot() {
    const open = new Map(namedItems(deps.briefing).map((n) => [n.id, n]));
    const settled = new Map(namedItems(deps.briefing, true).map((n) => [n.id, n]));
    const all = deps.store.keptReplies();
    const sent = deps.store.sentKept(all.map((k) => k.id));
    // Being sent now: that send drops it once it's done.
    for (const id of sent) if (!sendingKept.has(id)) deps.store.dropKept(id);
    const active = all.filter((k) => !sent.has(k.id));
    const kept = active.flatMap((k) => {
      // A new thread's prompt: named by its project, if it has one yet ("" for none), with the access it starts with.
      // `waiting: "faceid"`: kept because it waited for Send with Face ID and wasn't tapped (Drafts: "Waiting for your Face ID").
      const waiting = k.waiting ? { waiting: k.waiting } : {};
      if (isNewThread(k.threadId)) {
        // The access a tap on Send would start it with (`tapStart`'s profile), shown before it's started.
        const profile = deps.proposals.profileOf(parseNewThread(k.threadId)?.profile ?? null);
        // A deep audit starts read-only, whatever the profile.
        const access = k.audit ? { access: accessLine("approval-required") } : "error" in profile ? {} : { access: accessLine(profile.runtimeMode) };
        return [{ id: k.id, threadId: k.threadId, threadName: k.threadName, project: k.project, text: k.text, keptAt: k.keptAt, conversationId: k.conversationId, settled: false, ...waiting, ...access }];
      }
      const n = open.get(k.threadId) ?? settled.get(k.threadId);
      return n ? [{ id: k.id, threadId: k.threadId, threadName: n.handle, project: n.group, text: k.text, keptAt: k.keptAt, conversationId: k.conversationId, settled: !open.has(k.threadId), ...(k.questionKey ? { questionKey: k.questionKey } : {}), ...(k.questionId ? { fixedChoice: true } : {}), ...waiting }] : [];
    });
    const { sentIds, sentRequestIds } = deps.store.recentSentKept();
    return { kept, keptIds: active.map((k) => k.id), sentIds, sentRequestIds };
  }

  /**
   * A kept reply sent with a tap (contracts §3, "Kept replies"): its text, or `text` (edited on the phone), to its
   * thread, as any tapped reply is (`tapped`: the same `requestId` rules and answers). Once it's gone through it's no
   * longer kept, and the same request again gets the first answer. A dictated one goes with its first line again.
   */
  async function sendKept(body: any, sent?: () => void): Promise<Response> {
    if (typeof body.keptId !== "string") return send(400, { error: "keptId is required" });
    const files = attachmentsOf(body);
    if (files === null) return send(400, { error: BAD_FILES });
    if (body.requestId === undefined) return send(400, { error: "requestId is required" });
    const text = typeof body.text === "string" ? body.text.trim() : undefined;
    if (body.text !== undefined && !text) return send(400, { error: "Write a reply first." });
    if (text && text.length > DRAFT_MAX) return send(400, { error: "That reply is too long to send in one go." });
    const again = earlierTap(body, (p) => {
      if (p.fields.keptId !== body.keptId || !sameFiles(p, files) || (body.questionKey !== undefined && body.questionKey !== p.fields.questionKey)
        || (text !== undefined && tappedWords(p.fields.message ?? "") !== text)) return false;
      // Send all can omit the thread, and an older phone may have lost the project it picked. A destination it
      // does give must agree with the first send, even after the kept row itself is gone.
      if (p.action === "follow_up") return body.placeId == null && (body.id === undefined || body.id === p.targets[0]?.itemId);
      return sameStart(p, body.id, body.placeId);
    });
    if (again) {
      const answer = await again;
      // Sent, but no longer kept only if the brain stopped in between: it is now.
      if (answer.status === 200 && !sendingKept.has(body.keptId)) deps.store.dropKept(body.keptId);
      return answer;
    }
    const kept = deps.store.keptReply(body.keptId);
    if (!kept) return send(404, { error: "That reply isn't kept any more: it was sent or discarded." });
    // Sent by an earlier tap before the brain could drop the kept row: drop it now and never send it again.
    if (deps.store.sentKept([kept.id]).has(kept.id)) {
      if (!sendingKept.has(kept.id)) deps.store.dropKept(kept.id);
      return send(404, { error: "That reply isn't kept any more: it was sent or discarded." });
    }
    if (body.questionKey !== undefined && body.questionKey !== kept.questionKey) return send(409, { error: "That draft answers a different question. Check the thread before replying." });
    if (kept.questionId && ((text !== undefined && text !== kept.text) || body.quote || files)) return send(409, { error: FIXED_CHOICE });
    if ((body.id !== undefined && body.id !== kept.threadId) || (body.placeId != null && !isNewThread(kept.threadId))) {
      return send(400, { error: "That kept reply is for another thread." });
    }
    if (sendingKept.has(kept.id)) return send(409, { error: "That reply is being sent right now." });
    if (deps.store.unconfirmedKept([kept.id])) return earlierKept();
    if (namedItems(deps.briefing, true).some((n) => n.id === kept.threadId)) return send(409, { error: "That thread is done, so nothing was sent. Bring it back first, or discard the reply." });
    sendingKept.add(kept.id);
    try {
      const words = text ?? kept.text;
      const message = kept.note ? `${kept.note}\n\n${words}` : words;
      // A new thread's prompt, kept in a call: started where it says (one with no project yet is refused, to start by voice).
      // Bound as it was kept: a deep audit starts read-only, and a deck's answer goes only to its question, its thread unmoved.
      const res = isNewThread(kept.threadId) ? await tappedStart(body, kept.threadId, message, kept.id, kept.audit)
        : await tapped({ ...body, id: kept.threadId }, "follow_up", {
          message, keptId: kept.id, ...(kept.draftId ? { draftId: kept.draftId } : {}), ...(files ? { attachments: files } : {}),
          replyPrompt: kept.replyPrompt, questionKey: kept.questionKey,
          ...(kept.questionId ? { questionId: kept.questionId } : {}), ...(kept.guard ? { guard: { [kept.threadId]: kept.guard } } : {}),
        });
      if (res.status === 200) {
        deps.store.dropKept(kept.id);
        sent?.();
      }
      return res;
    } finally {
      sendingKept.delete(kept.id);
    }
  }

  /**
   * A thread's drafts sent as one message (contracts §3, "Drafts sent as one"): `parts`, each the user's words and the
   * paragraph they answer if they picked one, put together in the order given (`tappedReplies`) and sent as any tapped
   * reply is (`tapped`: the same `requestId` rules and answers). A part with `keptId` is a reply kept for later in a
   * call, to this thread, as the phone shows it: no longer kept once the message has gone through, and a dictated
   * one's first line starts the message.
   */
  async function sendParts(body: any): Promise<Response> {
    const given: unknown[] | null = Array.isArray(body.parts) ? body.parts : null;
    if (!given?.length || given.length > REPLY_PARTS_MAX) return send(400, { error: `parts must list 1 to ${REPLY_PARTS_MAX} replies` });
    if (body.requestId === undefined) return send(400, { error: "requestId is required" });
    if (typeof body.id !== "string" || isNewThread(body.id)) return send(400, { error: "parts are replies to an open thread" });
    // Phones send a draft with files on its own.
    if (body.attachments !== undefined) return send(400, { error: BAD_FILES });
    const parts: { text: string; quote: string | null }[] = [];
    const keptIds: string[] = [];
    const keys = new Set<string>();
    const mixed = () => send(409, { error: "Those drafts were written for different questions. Check the thread before replying." });
    for (const one of given as any[]) {
      if (one?.questionId !== undefined || one?.answerText !== undefined) return send(400, { error: "Send an answer to a question on its own." });
      if (one?.attachments !== undefined) return send(400, { error: BAD_FILES });
      if (one?.questionKey !== undefined) {
        if (!isQuestionKey(one.questionKey)) return send(400, { error: "Invalid questionKey." });
        keys.add(one.questionKey);
      }
      const text = typeof one?.text === "string" ? one.text.trim() : "";
      if (!text) return send(400, { error: "Write a reply first." });
      parts.push({ text, quote: typeof one.quote === "string" ? one.quote : null });
      if (one.keptId !== undefined) {
        if (typeof one.keptId !== "string" || keptIds.includes(one.keptId)) return send(400, { error: "keptId must be a kept reply's id, once" });
        keptIds.push(one.keptId);
      }
    }
    if (keys.size > 1) return mixed();
    const message = tappedReplies(parts);
    if (message.length > DRAFT_MAX) return send(400, { error: "That reply is too long to send in one go." });
    // The same words to the same thread, carrying the same kept replies: a kept reply's first line is on the message
    // that went, and gone with the reply. Other kept replies with the same words are another send (409), never dropped.
    const sameKept = (p: Proposal) => JSON.stringify([...(p.fields.keptIds ?? [])].sort()) === JSON.stringify([...keptIds].sort());
    const again = earlierTap(body, (p) => p.action === "follow_up" && p.targets[0]?.itemId === body.id && tappedWords(p.fields.message ?? "") === tappedWords(message) && sameKept(p) && sameFiles(p, undefined)
      && (keys.size ? keys.has(p.fields.questionKey ?? "") : !p.fields.questionKey || keptIds.length > 0));
    if (again) {
      const answer = await again;
      // Sent, but still kept only if the brain stopped in between: not any more (the very ones the send that went carried).
      if (answer.status === 200) for (const id of keptIds) if (!sendingKept.has(id)) deps.store.dropKept(id);
      return answer;
    }
    const kept = keptIds.map((id) => deps.store.keptReply(id));
    if (kept.some((k) => !k)) return send(404, { error: "That reply isn't kept any more: it was sent or discarded." });
    const alreadySent = keptIds.length ? deps.store.sentKept(keptIds) : new Set<string>();
    if (alreadySent.size) {
      for (const id of alreadySent) if (!sendingKept.has(id)) deps.store.dropKept(id);
      return send(404, { error: "That reply isn't kept any more: it was sent or discarded." });
    }
    if (kept.some((k) => k!.threadId !== body.id)) return send(400, { error: "That kept reply is for another thread." });
    if (keptIds.some((id) => sendingKept.has(id))) return send(409, { error: "That reply is being sent right now." });
    if (deps.store.unconfirmedKept(keptIds)) return earlierKept();
    if (namedItems(deps.briefing, true).some((n) => n.id === body.id)) return send(409, { error: "That thread is done, so nothing was sent. Bring it back first, or discard the reply." });
    // Kept as bound (a Decision Deck's): an answer to its question goes word for word, on its own, never inside another
    // message; and each one's thread as it was decided on is checked now, and again as it's sent.
    const question = kept.find((k) => k!.questionId)?.questionId;
    if (question && (given.length > 1 || parts[0]!.quote || parts[0]!.text !== kept.find((k) => k!.questionId)!.text)) {
      return send(409, { error: FIXED_CHOICE });
    }
    const prompts = kept.map((k) => k!.replyPrompt).filter((q) => q !== undefined);
    for (const k of kept) if (k?.questionKey) keys.add(k.questionKey);
    if (keys.size > 1 || (keys.size && question) || prompts.some((q) => !sameReplyPrompt(q, prompts[0]))) return mixed();
    // Claim all the drafts before checking the computer. Even the check itself may outlast a voice send.
    for (const id of keptIds) sendingKept.add(id);
    try {
      const guards = kept.flatMap((k) => (k!.guard ? [k!.guard] : []));
      if (guards.length) {
        const live = await deps.adapter.list().catch(() => null);
        if (!live) return send(503, { error: "Couldn't reach your threads just now, so nothing was sent. Try again." });
        const item = live.find((i) => i.id === body.id);
        const moved = guards.map((g) => driftOf(g, item)).find(Boolean);
        if (moved) return send(409, { error: `That thread moved since you decided (${moved.why}), so nothing was sent. The replies are still in Drafts.` });
      }
      const note = kept.find((k) => k!.note)?.note;
      // Each kept reply goes with it, so one that is a dictated batch's item is claimed there before anything is sent.
      const res = await tapped(body, "follow_up", {
        message: note ? `${note}\n\n${message}` : message, ...(keptIds.length ? { keptIds } : {}),
        replyPrompt: prompts[0], questionKey: keys.values().next().value,
        ...(question ? { questionId: question } : {}), ...(guards.length ? { guard: { [body.id]: guards[0]! } } : {}),
      });
      if (res.status === 200) {
        for (const id of keptIds) deps.store.dropKept(id);
        if (keptIds.length) deps.analytics?.track("reply_kept", { action: "sent", count: keptIds.length });
      }
      return res;
    } finally {
      for (const id of keptIds) sendingKept.delete(id);
    }
  }

  /** A send's files (docs/launch/attachments.md): none given, undefined; ones that can't be used, null. */
  const attachmentsOf = (body: any) => body.attachments === undefined ? undefined : readAttachments(body.attachments);
  /** The same tap again carries the same files. */
  const sameFiles = (p: Proposal, files: Attachment[] | undefined) => JSON.stringify(p.fields.attachments ?? []) === JSON.stringify(files ?? []);
  function attachmentRefusal(target: string): string | null {
    try { return deps.adapter.attachmentRefusal ? deps.adapter.attachmentRefusal(target) : "Your computer can't take files from 10 & 2 yet."; }
    catch { return "That computer isn't connected any more, so files can't be sent there."; }
  }

  /** Goes on with the open thread or place `to` names (or a `new:` target's place), when a message to it can carry files now. */
  async function attachmentTo(url: URL, go: (target: string) => Promise<Response>): Promise<Response> {
    const to = url.searchParams.get("to") ?? "";
    const target = isNewThread(to) ? parseNewThread(to)?.placeId : to;
    const isPlace = (deps.adapter.places?.() ?? []).some((p) => p.id === target);
    if (!target || (!isPlace && !namedItems(deps.briefing).some((n) => n.id === target))) return send(404, { error: "That thread or project isn't there any more." });
    const held = !isPlace && deps.briefing.allItems().find((i) => i.id === target)?.gate;
    const why = tapRefusal(target, isPlace ? "start_work" : "follow_up") ?? attachmentRefusal(target)
      ?? (held ? "That thread is holding a command for you. Answer it first: files can't go with your answer." : null);
    return why ? send(409, { error: why }) : go(target);
  }

  /**
   * One file for a message about to be sent (`PUT /api/attachments/<id>?to=…`): its bytes go straight to the computer
   * holding `to` (an open thread, a place, or a `new:` target with one) and are kept by its connector, never here. The
   * message then names it. The same file again is taken again at once, so a send tried again sends it again.
   */
  async function putAttachment(req: Request, id: string, to: string): Promise<Response> {
    // Each is held whole here while it goes on: a phone sends them one after another.
    if (creates.puttingUp >= PUTTING_UP_MAX) return send(429, { error: "Other files are on their way. Nothing was sent. Try again in a moment." });
    creates.puttingUp++;
    try {
      const bytes = await readBytes(req, ATTACHMENT_BYTES);
      if (!bytes) return send(400, { error: TOO_BIG });
      if (!bytes.byteLength || createHash("sha256").update(bytes).digest("hex") !== id) return send(400, { error: "That file didn't arrive whole. Try again." });
      await deps.adapter.putAttachment!(to, id, bytes);
      return send(200, { ok: true });
    } catch (e) {
      deps.log(`attachment for ${to}: ${describe(e)}`);
      return send(502, { error: "Couldn't get that file to your computer. Nothing was sent. Try again." });
    } finally {
      creates.puttingUp--;
    }
  }

  /** Older phones lost the project picker on restart. The same unplaced prompt can recover its receipt by its
   * original id, even with no picker. An explicit project has to match, and a different prompt has a different id. */
  function sameStart(p: Proposal, id: unknown, placeId: unknown): boolean {
    if (p.action !== "start_work" || (placeId != null && placeId !== p.fields.placeId)) return false;
    if (id === undefined || id === p.fields.target) return true;
    if (typeof id !== "string" || !p.fields.placeId || (placeId == null && parseNewThread(id)?.placeId)) return false;
    return placedTarget(id, p.fields.placeId) === p.fields.target;
  }

  /**
   * A new thread started with a tap (contracts §3, "Tap to send"): a dictated draft's `new:` target (`target`), and its
   * prompt. `keptId`: it was kept for later in a call, and is no longer once it's started.
   */
  async function tappedStart(body: any, given: string, message: string, keptId?: string, audit?: { threadIds: string[]; scope: string }, todoId?: string): Promise<Response> {
    // A project picked on the phone (Drafts' picker, `placeId`): the same new thread, started there.
    const target = typeof body.placeId === "string" && body.placeId ? placedTarget(given, body.placeId) ?? given : given;
    const files = attachmentsOf(body);
    if (files === null) return send(400, { error: BAD_FILES });
    const again = earlierTap(body, (p) => sameStart(p, given, body.placeId) && p.fields.message === message && p.fields.keptId === keptId && sameFiles(p, files));
    if (again) return again;
    const start = parseNewThread(target);
    const error = start?.placeId && tapRefusal(start.placeId, "start_work");
    if (error) return send(409, { error });
    const cannot = files && start?.placeId && attachmentRefusal(start.placeId);
    if (cannot) return send(409, { error: cannot });
    const p = await deps.proposals.tapStart(target, message, body.requestId, keptId, { ...approvedOf(body), ...(todoId ? { todoId } : {}), ...(files ? { attachments: files } : {}) }, undefined, audit);
    if ("error" in p) return send(409, p);
    deps.log(`tap ${p.id} start_work ${p.fields.placeId} → ${p.state}`);
    if (deps.analytics) trackChange(deps.analytics.track, p, tapVia(body.via), body.dictated === true);
    return tapAnswer(p);
  }

  /** The machines whose threads are in the briefing: this one, and every other one with threads ("…, on Quartz"). */
  /** What an automation's spec is checked against: the caller's open threads and projects, and now. */
  const specContext = (): SpecContext => ({ threads: namedItems(deps.briefing).map((n) => ({ id: n.id, handle: n.handle })), projects: deps.engine?.projectNames() ?? [], now: Date.now() });

  /** `POST /api/rules`' answers that set a watch, by request id, the latest few: the same tap sent again gets the same. */
  type Ruled = { requestId: string; target: string; status: number; answer: Record<string, unknown>; at: number };
  const RULED_KEY = "rule_requests";
  const ruledBefore = (): Ruled[] => {
    try {
      const a = JSON.parse(deps.store.get(RULED_KEY) ?? "[]");
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };
  const ruling = new Map<string, { target: string; run: Promise<{ status: number; answer: Record<string, unknown> }> }>();

  /**
   * `POST /api/rules` (docs/launch/engine.md §11 stage 5; Fable's topics 4, 6 and 7): a watch made by hand on thread
   * `id` (a thread's page, or Siri with `via: "siri"`), or the call's card's OK (`card`, the id the call's view gave it),
   * each with the sheet's choices. `requestId` makes it safe to send again: the same id for the same thread or card is
   * answered as it was the first time, for another 409. Only what set a watch is kept: a refusal (Call me back and
   * Notifications both off, a thread with nothing to wait for) may be tried again with the same id once it's sorted.
   */
  async function setRule(body: any): Promise<Response> {
    const requestId = body.requestId;
    if (!(typeof requestId === "string" && CONVERSATION_ID.test(requestId))) return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
    const unified = body.spec !== undefined || specFromSheet(body) !== null;
    const target = typeof body.card === "string" ? `card:${body.card}` : unified ? `spec:${createHash("sha256").update(JSON.stringify(body.spec ?? specFromSheet(body))).digest("hex").slice(0, 24)}` : `thread:${String(body.id)}`;
    const taken = { error: "That tap was already used for another change. Try again." };
    const earlier = ruledBefore().find((a) => a.requestId === requestId);
    if (earlier) return earlier.target === target ? send(earlier.status, earlier.answer) : send(409, taken);
    const going = ruling.get(requestId);
    if (going && going.target !== target) return send(409, taken);
    const run = going?.run ?? makeRule(body).then((r) => {
      if (r.status === 200) deps.store.set(RULED_KEY, JSON.stringify([...ruledBefore(), { requestId, target, ...r, at: Date.now() }].slice(-50)));
      return r;
    }).finally(() => ruling.delete(requestId));
    if (!going) ruling.set(requestId, { target, run });
    const r = await run;
    return send(r.status, r.answer);
  }

  async function makeRule(body: any): Promise<{ status: number; answer: Record<string, unknown> }> {
    const choices = choicesOf(body);
    if (typeof choices === "string") return { status: 400, answer: { error: choices } };
    // The card's OK: the live call's own, set as a yes to its readback is (VoiceSession `tappedCard`).
    if (typeof body.card === "string") {
      if (!active || starting || active.session.closing) return { status: 409, answer: { error: CARD.ended } };
      const r = await active.session.tappedCard(body.card, choices);
      // `kept`: a change made on its sheet the brain can't make; nothing set, and the card still waits.
      return "error" in r ? { status: 409, answer: { error: r.error, ...(r.kept ? { kept: true } : {}) } } : { status: 200, answer: { ok: true, ...r } };
    }
    const engine = deps.engine;
    // As in `rulesRoute`: on a brain just started too, it's checked against the threads and joins them as they are now.
    await engine?.viewedOnce();
    const siri = body.via === "siri";
    // The unified rule (automations.ts): a spec from the Rule Builder, or the sheet's several threads or standing watch.
    if (body.spec !== undefined || specFromSheet(body) !== null) {
      if (!engine) return { status: 404, answer: { error: "not found" } };
      const checked = checkSpec(body.spec ?? specFromSheet(body), specContext());
      if ("error" in checked) return { status: checked.error === GONE ? 404 : 400, answer: { error: checked.error } };
      const made = engine.addAutomation(checked.spec, { via: siri ? "siri" : "app", profile: deps.profiles?.[0] });
      if ("line" in made) return { status: 409, answer: { error: made.line } };
      engine.changed();
      deps.log(`watch: ${made.rule.id} set by ${siri ? "Siri" : "the app"}`);
      return { status: 200, answer: { ok: true, id: made.rule.id, line: `${made.row.said}`, rule: made.row } };
    }
    const thread = typeof body.id === "string" ? namedItems(deps.briefing).find((n) => n.id === body.id) : undefined;
    if (!thread) return { status: 404, answer: { error: "That thread isn't open any more." } };
    // Every world has an engine, a demo's too (stage 5); a brain built without one has no watches to make.
    if (!engine) return { status: 404, answer: { error: "not found" } };
    // Nothing can reach the phone (Call me back and Notifications off, or with Call me back on today's call-back used and
    // Notifications off): no line promises a call or a notification (Fable, topic 7), for a watch already there too, which
    // stays. Each names only a switch that's off (the second and third reviews of stage 5): for a watch there that asks
    // for a notification with Notifications off while a call can be made, Notifications.
    const neither = { status: 409, answer: { error: engine.keptLine(siri) } };
    const notesOff = { status: 409, answer: { error: siri ? SIRI_NOTES_OFF : SHEET.watchedNotesOff } };
    const answer = (w: Wait) => ({ status: 200, answer: { ok: true, id: headOf(w).id, line: engine.setLineOf(w, thread.handle, siri), rule: engine.watching().find((r) => r.id === headOf(w).id) ?? null } });
    const already = (w: Wait) => (engine.reachOf(w) !== "kept" ? answer(w) : engine.reach() === "kept" ? neither : notesOff);
    if (engine.reach() === "kept") return neither;
    // One per thread (Fable, topic 6): one already there is the answer.
    const before = engine.watchOn(thread.id);
    if (before) return already(before);
    const live = await deps.adapter.list().catch(() => null);
    const item = live?.find((i) => i.id === thread.id) ?? thread.item;
    let connected = false;
    try {
      connected = !!live?.some((i) => i.id === thread.id) && deps.adapter.connected(thread.id);
    } catch {}
    const patient = awaitingSubagents(item, live ?? []);
    const now = Date.now();
    const can = armable({ item, handle: thread.handle, connected, patient }, now);
    // The app's Watch Strip arms a thread that isn't working too (`allowIdle`, or `via: "app"`): for its next reply,
    // from its last, never ending as "never started"; a question it has open now isn't news. Siri, and a phone that
    // doesn't ask, keep the refusal.
    const idle = "refused" in can && connected && !siri && (body.allowIdle === true || body.via === "app");
    if ("refused" in can && !idle) return { status: 409, answer: { error: can.refused } };
    const since = "since" in can ? can.since : item.lastRunAt ? Date.parse(item.lastRunAt) || now : now;
    // Looked at again after the computers answered: another for the thread may have got in meanwhile.
    const meanwhile = engine.watchOn(thread.id);
    if (meanwhile) return already(meanwhile);
    const made = engine.watchOne(`watch-${randomUUID()}`, { item, handle: thread.handle, since, patient, ...(idle ? { preArmed: true, heardQuestion: item.pendingQuestion ? (item.questionId ?? null) : undefined } : {}) }, choices, siri ? "siri" : "app", now);
    if ("line" in made) return { status: 409, answer: { error: made.line } };
    deps.log(`watch: ${headOf(made).id} set by ${siri ? "Siri" : "the app"} on ${thread.id}`);
    return answer(made);
  }

  // --- Dictation outside a call (dictate-split.ts, docs/launch/dictate-split.md) ---

  /** Where a new thread can start: each place whose computer lets 10 & 2 start one, as `GET /api/places` lists them. */
  const startable = () => (deps.adapter.actions.includes("start_work") ? deps.adapter.places?.() ?? [] : [])
    .filter((p) => (deps.adapter.actionsFor?.(p.id) ?? deps.adapter.actions).includes("start_work"));

  /** The open threads a dictation may be for, with each one's purpose and last summary. */
  function routeThreads(recent = recentActs(Date.now())): RouteThread[] {
    const purposes = deps.store.purposeLines();
    const cards = new Map(deps.store.cards().map((c) => [c.itemId, c.summary]));
    return namedItems(deps.briefing).map((n) => ({
      itemId: n.id, handle: n.handle, group: n.group, purpose: purposes.get(n.id) ?? null,
      summary: cards.get(n.id) ?? null, recent: recent.get(n.id) ?? null, replyPrompt: replyPromptOf(n.item),
    }));
  }

  /** The thread of the user's newest act, open or not (a tie: none), so "that thread" is never an older one instead. */
  function latestAct(acts: Map<string, RecentAct>): string | null {
    const [first, second] = [...acts].sort((a, b) => b[1].at - a[1].at);
    return first && (!second || second[1].at < first[1].at) ? first[0] : null;
  }

  /**
   * The threads the user acted on lately (`RECENT_MS`), the newest act each: a mode on it in a call, or a send or a start
   * that went (by voice: a call's; otherwise sent). News they only heard doesn't count.
   */
  function recentActs(now: number): Map<string, RecentAct> {
    const acts = new Map<string, RecentAct>();
    const note = (itemId: string | undefined, act: RecentAct) => {
      if (!itemId || now - act.at > RECENT_MS || act.at > now) return;
      const had = acts.get(itemId);
      if (!had || had.at < act.at) acts.set(itemId, act);
    };
    for (const f of loadModes(deps.store, now).frames) note(f.itemId, { at: f.enteredAt, via: "call" });
    // Only a message sent or a thread started: following, snoozing or stopping one isn't working with it. Proposed up
    // to an hour before the window, as a yes can come later.
    for (const p of deps.store.sendsSince(now - RECENT_MS - 3600_000)) {
      // A call's, said yes to or started at once in it; otherwise a tap's. When it went: the yes, if later.
      const via = p.fields.approved === "voice" || (!p.fields.approved && p.conversationId !== TAP) ? "call" : "sent";
      const act: RecentAct = { at: Math.max(p.createdAt, p.fields.heardYesAt ?? 0), via };
      // Of a partial send, only the threads it reached.
      for (const t of p.targets) if (p.state === "executed" || deps.store.operation(`${p.id}:${t.itemId}`)?.state === "done") note(t.itemId, act);
      note(p.fields.itemId, act);
    }
    return acts;
  }

  /** A dictation's words from the phone, or why they can't be taken. */
  function dictationOf(text: unknown): string | { error: string } {
    const t = typeof text === "string" ? text.trim() : "";
    if (!t) return { error: "Nothing was dictated." };
    if (t.length > DICTATION_MAX) return { error: "That dictation is too long to take in one go." };
    return t;
  }

  /**
   * The dictation models, at most `DICTATE_AT_ONCE` asked at a time for this account: past that, a dictation is worked
   * out in code (the fallback `routeDictation` and `splitGishgallop` have), so a burst of them can't run up model calls
   * the day's background safety limit only counts once they're answered. Each is gated on that limit as it's asked.
   */
  let dictating = 0;
  const bounded = (m?: DictateModel): DictateModel | undefined => m && (async (instructions, input) => {
    if (dictating >= DICTATE_AT_ONCE) throw new Error("other dictations are being worked out now");
    dictating++;
    try {
      return await m(instructions, input);
    } finally {
      dictating--;
    }
  });
  const dictateModels = { route: bounded(deps.dictate?.route), split: bounded(deps.dictate?.split) };

  /** A batch made from `text` and kept: split by the model when there is one, else one thread of every word said. */
  async function makeBatch(text: string, defaults: NewThreadDefaults, conversationId: string | null): Promise<DictateBatch> {
    const { sharedContext, items } = await splitGishgallop(dictateModels.split, text, startable(), routeThreads(), defaults, deps.log);
    const now = Date.now();
    const b: DictateBatch = { id: `G-${randomUUID().replaceAll("-", "").slice(0, 16)}`, rawText: text, sharedContext, items, createdAt: now, updatedAt: now, conversationId };
    deps.store.saveDictateBatch(b, now);
    deps.log(`dictate: ${b.id} split into ${items.length} ${items.length === 1 ? "thread" : "threads"}${conversationId ? ` for ${conversationId}` : ""}`);
    return b;
  }

  /** A stable key for item `i` of batch `b`: its kept reply's id and its new thread's target are made from it. */
  const itemKey = (batchId: string, i: BatchItem) => createHash("sha256").update(`${batchId}:${i.index}`).digest("hex");
  /** A start from the batch: its tap's key, made once and kept with the item (dictate-items.ts), and the tap it makes. */
  const freshKey = () => `D${randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const tapOf = (key: string) => `T-${key}`;
  /** The batch's claims being carried out now, by owner (`tapOf`): one not here, or in Proposals, the brain stopped. */
  const batchRunning = deps.proposals.batchClaims;
  /** What may still be kept in Drafts, edited or saved: not started, not being started, not perhaps started. */
  const undecided = (i: BatchItem) => i.status === "pending" || i.status === "saved" || i.status === "failed";

  /**
   * Whether Start N threads can try item `i` of batch `b` again: one whose outcome isn't known, started by the batch's
   * own tap (its key, `requestKey`) and, if that tap is unknown, still within the time it may safely be tried again
   * (`RETRY_MS`), from when it went: its tap's, or with none kept (the brain stopped before it was), from when the item
   * was claimed for it (`claimedAt`, else the batch's last change). Not one a call or Drafts started (Start can't try
   * their start again: it's busy), nor one past that time. Start itself holds to the same (`runBatch`).
   */
  function retryable(i: BatchItem, b: DictateBatch, now = Date.now()): boolean {
    if (i.status !== "unknown" || !i.requestKey || i.startedBy !== tapOf(i.requestKey)) return false;
    const tap = deps.store.proposal(tapOf(i.requestKey));
    if (tap && tap.state !== "unknown") return true;
    return now <= (tap?.createdAt ?? i.claimedAt ?? b.createdAt) + RETRY_MS;
  }
  /** Batch `b` as the phone is sent it: each item with whether Start can try it again (`retryable`). */
  const shown = (b: DictateBatch) => ({ ...b, items: b.items.map(({ replyPrompt: _, ...i }) => ({ ...i, retryable: retryable(i, b) })) });

  /** Both Start and Save keep the question the reply was written for. An older batch may have
   * it on the copy in Drafts alone. Null is a binding too, even if a question arrived since. */
  function batchPrompt(i: BatchItem, thread: WorkItem, keptId = i.keptId): ReplyPrompt {
    if (i.replyPrompt !== undefined) return i.replyPrompt;
    const before = keptId ? deps.store.keptReply(keptId) : null;
    return before?.threadId === thread.id && before.replyPrompt !== undefined ? before.replyPrompt : replyPromptOf(thread);
  }

  /**
   * Item `i` as it is now, in Drafts (Not sent): a reply to its thread, or a new thread's prompt in its project (none
   * yet: Not sent asks which), under one id however often it's kept, so an edit replaces what's there. Its id, or why
   * not: a reply to a thread that's gone.
   */
  function keepCopy(b: DictateBatch, i: BatchItem, now = Date.now()): { keptId: string } | { error: string } {
    const key = itemKey(b.id, i);
    const id = `K-${key.slice(0, 8)}`;
    const conversationId = b.conversationId ?? TAP;
    if (i.kind === "reply") {
      const thread = namedItems(deps.briefing).find((n) => n.id === i.threadId);
      if (!thread) return { error: "That thread isn't open any more." };
      const replyPrompt = batchPrompt(i, thread.item, id);
      deps.store.keepReply({ id, threadId: thread.id, threadName: thread.handle, project: thread.group, text: i.prompt, note: null, draftId: null, conversationId, keptAt: now, replyPrompt });
    } else {
      const place = spokenPlaces(startable()).find((p) => p.id === i.placeId) ?? null;
      deps.store.keepReply({ id, threadId: newThreadTarget({ placeId: place?.id ?? null, profile: null }, key.slice(8, 16)), threadName: place?.name ?? "", project: place?.name ?? "", text: i.prompt, note: null, draftId: null, conversationId, keptAt: now });
    }
    return { keptId: id };
  }

  /**
   * Item `i` kept in Drafts. `mark`: the user chose to save it; else (back in a call) it's only kept safe, still to be
   * decided. One started, being started or perhaps started is left as it is.
   */
  function keepItem(b: DictateBatch, i: BatchItem, mark: boolean, now = Date.now()): BatchItem {
    if (!undecided(i)) return i;
    // Only kept safe (back in a call): one that failed is still to be decided.
    const status = mark ? "saved" as const : i.status === "failed" ? "pending" as const : i.status;
    if (i.keptId && deps.store.keptReply(i.keptId)) {
      if (status === i.status) return i;
      const { error: _, ...rest } = i;
      return { ...rest, status };
    }
    const k = keepCopy(b, i, now);
    if ("error" in k) return unkept(i, k.error);
    const { error: _, ...rest } = i;
    return { ...rest, status, keptId: k.keptId };
  }

  /** Items `next` written over batch `id`'s, each only while it's still as `before` was (not claimed or started since). */
  function putItems(id: string, next: BatchItem[], before: BatchItem[]): DictateBatch | null {
    return deps.store.changeDictateBatch(id, (cur) => {
      let changed = false;
      const items = cur.items.map((x) => {
        const n = next.find((y) => y.index === x.index);
        const was = before.find((y) => y.index === x.index);
        if (!n || !was || x.status !== was.status || x.keptId !== was.keptId || JSON.stringify(n) === JSON.stringify(x)) return x;
        changed = true;
        return n;
      });
      return changed ? { ...cur, items, updatedAt: Date.now() } : cur;
    });
  }

  /**
   * Items kept and since started or sent from Drafts or a call (`send_kept`), and starts from the batch whose outcome
   * wasn't known and have since been found to have gone, are started.
   */
  function refreshed(found: DictateBatch): DictateBatch {
    // A claim no start is carrying out now (the brain stopped in the middle of it): it may have gone.
    const running = (by: string) => deps.proposals.isRunning(by);
    const b = found.items.some((i) => i.status === "starting" && !running(i.claim!.by)) ? deps.store.changeDictateBatch(found.id, (cur) => stalled(cur, running, Date.now())) ?? found : found;
    const went = (i: BatchItem): Proposal | null => {
      if (i.status === "started") return null;
      const kept = i.keptId ? deps.store.keptProposals(i.keptId).find((p) => p.state === "executed" || p.state === "partial") : undefined;
      if (kept) return kept;
      const tap = i.requestKey && i.status === "unknown" ? deps.store.proposal(tapOf(i.requestKey)) : null;
      return tap && (tap.state === "executed" || tap.state === "partial") ? tap : null;
    };
    if (!b.items.some((i) => went(i))) return b;
    return deps.store.changeDictateBatch(b.id, (cur) => ({
      ...cur,
      updatedAt: Date.now(),
      items: cur.items.map((i) => {
        const p = went(i);
        if (!p) return i;
        // Every reply that send carried (several sent as one: `keptIds`) went with it, so none is in Drafts any more.
        for (const k of new Set([...(p.fields.keptId ? [p.fields.keptId] : []), ...(p.fields.keptIds ?? [])])) if (!sendingKept.has(k)) deps.store.dropKept(k);
        const { claim: _c, error: _e, startedBy: _s, claimedAt: _a, ...rest } = i;
        return { ...rest, status: "started" as const, ...(p.action === "start_work" && p.fields.itemId ? { createdThreadId: p.fields.itemId } : {}) };
      }),
    })) ?? b;
  }

  /**
   * The phone's changes to items (`overrides`, by item number from 0: a title, a prompt, a project or a thread), every
   * one checked against this account's places and threads before any is used: the items with them, which changed, and
   * those kept in Drafts whose copy there is then out of date. One no longer undecided is checked, and left as it is.
   * Why not, for any that can't be used: nothing is changed then.
   */
  function overridden(b: DictateBatch, overrides: unknown): { items: BatchItem[]; changed: boolean; recopy: number[] } | string {
    if (overrides === undefined || overrides === null) return { items: b.items, changed: false, recopy: [] };
    if (typeof overrides !== "object" || Array.isArray(overrides)) return "overrides must be an object of item numbers";
    const places = spokenPlaces(startable());
    const threads = namedItems(deps.briefing);
    const items = [...b.items];
    const recopy: number[] = [];
    let changed = false;
    for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
      const at = items.findIndex((i) => String(i.index) === k);
      if (at < 0) return "That batch has no such item.";
      if (!v || typeof v !== "object" || Array.isArray(v)) return "Each override must be an object.";
      const o = v as Record<string, unknown>;
      const other = Object.keys(o).find((x) => !["title", "prompt", "placeId", "threadId"].includes(x));
      if (other) return `An override can't change ${other}.`;
      if (o.placeId != null && o.threadId != null) return "An item goes to a project or a thread, not both.";
      let i = items[at];
      if (o.title !== undefined) {
        const t = typeof o.title === "string" ? cleanTitle(o.title) : null;
        if (!t) return "A title can't be empty.";
        i = t === i.title ? i : { ...i, title: t };
      }
      if (o.prompt !== undefined) {
        const t = typeof o.prompt === "string" ? o.prompt.trim() : "";
        if (!t) return "A prompt can't be empty.";
        if (t.length > DICTATION_MAX) return "That prompt is too long to send in one go.";
        i = t === i.prompt ? i : { ...i, prompt: t };
      }
      if (o.placeId != null) {
        if (typeof o.placeId !== "string") return "That project isn't one 10 & 2 can start threads in now.";
        const place = places.find((p) => p.id === o.placeId);
        if (!place) return "That project isn't one 10 & 2 can start threads in now.";
        if (i.kind !== "new_thread" || i.placeId !== place.id) i = { ...i, kind: "new_thread", placeId: place.id, placeName: place.name, threadId: null, threadName: null, replyPrompt: undefined };
      }
      if (o.threadId != null) {
        if (typeof o.threadId !== "string") return "That thread isn't open any more.";
        const thread = threads.find((n) => n.id === o.threadId);
        if (!thread) return "That thread isn't open any more.";
        if (i.kind !== "reply" || i.threadId !== thread.id) i = { ...i, kind: "reply", threadId: thread.id, threadName: thread.handle, placeId: null, placeName: null, replyPrompt: replyPromptOf(thread.item) };
      }
      if (i === items[at] || !undecided(items[at])) continue;
      changed = true;
      // Kept before it changed: Drafts' copy is kept again as it is now, under the same id.
      if (i.keptId) recopy.push(i.index);
      items[at] = i;
    }
    return { items, changed, recopy };
  }

  /**
   * Item `i` no longer in Drafts, and why: its copy there can't be made as it is now (a reply whose thread is gone), so
   * the one there, out of date, goes too, and the batch alone has it, as edited. Never kept: Close keeps it on the phone.
   */
  function unkept(i: BatchItem, error: string): BatchItem {
    if (i.keptId) deps.store.dropKept(i.keptId);
    const { keptId: _k, ...rest } = i;
    return { ...rest, status: "failed", error };
  }

  /**
   * Batch `cur` with the phone's checked edits (`overridden`), and the copies in Drafts of those kept there made as they
   * are now, in the same transaction as the batch's change (`changeDictateBatch`), so the batch and Drafts never say
   * two things. An edit to a reply whose thread is gone fails it, and its copy in Drafts goes (`unkept`).
   */
  function withEdits(cur: DictateBatch, e: { items: BatchItem[]; changed: boolean; recopy: number[] }, now: number): DictateBatch {
    if (!e.changed) return cur;
    const edited: DictateBatch = { ...cur, items: e.items, updatedAt: now };
    return {
      ...edited,
      items: edited.items.map((i) => {
        if (!e.recopy.includes(i.index) || !undecided(i) || !i.keptId) return i;
        const k = keepCopy(edited, i, now);
        return "error" in k ? unkept(i, k.error) : i;
      }),
    };
  }

  /**
   * Batch `id` with the phone's edits (`overrides`), all checked before any is kept: nothing changes when one can't be
   * used (400). Once kept, an item in Drafts is kept there as edited.
   */
  function editBatch(id: string, overrides: unknown): { batch: DictateBatch } | { status: number; error: string } {
    const found = deps.store.dictateBatch(id);
    if (!found) return { status: 404, error: "That dictation isn't kept any more." };
    // Checked whole before anything is looked at again or changed: a request that can't be used changes nothing.
    const checked = overridden(found, overrides);
    if (typeof checked === "string") return { status: 400, error: checked };
    refreshed(found);
    const out = { refused: null as string | null };
    const b = deps.store.changeDictateBatch(id, (cur) => {
      const e = overridden(cur, overrides);
      if (typeof e === "string") return (out.refused = e), cur;
      return withEdits(cur, e, Date.now());
    });
    if (!b) return { status: 404, error: "That dictation isn't kept any more." };
    if (out.refused) return { status: 400, error: out.refused };
    return { batch: b };
  }

  /**
   * One item started (a new thread, starred, as a tap starts one) or sent (a reply), claimed already, as a tap of its
   * own under its key (`requestKey`): the same key again is answered as it went, so nothing is ever sent twice.
   */
  async function startItem(batchId: string, i: BatchItem, body: any): Promise<StartOutcome> {
    const rid = i.requestKey!;
    const failed = (result: string): StartOutcome => ({ state: "failed", result });
    const how = approvedOf(body);
    const kept = i.keptId ? { keptId: i.keptId } : {};
    let p: Proposal | { error: string };
    const found = deps.proposals.earlierTap(rid);
    // Gone before with this key and not known to have gone through: tried again under the same key, which the connector
    // answers as it went (`retryTap`), so it's found out rather than left unknown, and never sent twice.
    const earlier = found && { done: found.done.then(async (e) => (e.state === "unknown" ? (await deps.proposals.retryTap(e.id)) ?? e : e)) };
    if (i.kind === "reply") {
      const thread = namedItems(deps.briefing).find((n) => n.id === i.threadId);
      if (!earlier && !thread) return failed("That thread isn't open any more.");
      const error = !earlier && tapRefusal(thread!.id, "follow_up");
      if (error) return failed(error);
      p = earlier ? await earlier.done : await deps.proposals.tap("follow_up", { itemId: thread!.id, handle: thread!.handle, group: thread!.group },
        { message: i.prompt, replyPrompt: batchPrompt(i, thread!.item), ...kept, ...how }, rid);
    } else {
      if (!earlier && !i.placeId) return failed("Choose a project for it first.");
      const error = !earlier && tapRefusal(i.placeId!, "start_work");
      if (error) return failed(error);
      const target = newThreadTarget({ placeId: i.placeId, profile: null }, itemKey(batchId, i).slice(8, 16));
      p = earlier ? await earlier.done : await deps.proposals.tapStart(target, i.prompt, rid, i.keptId, how, i.title);
    }
    if ("error" in p) return failed(p.error);
    deps.log(`dictate: ${batchId} item ${i.index} ${p.action} → ${p.state}`);
    if (!earlier && deps.analytics) trackChange(deps.analytics.track, p, tapVia(body.via), true);
    if ((p.state === "executed" || p.state === "partial") && i.keptId) deps.store.dropKept(i.keptId);
    return { state: p.state, result: p.result, createdThreadId: p.action === "start_work" ? p.fields.itemId ?? null : null };
  }

  /**
   * `POST /api/dictate/batches/:id/start`'s requests that went through, by request id, the latest 50: the same tap again
   * is answered with its counts and the batch as it is now.
   */
  type BatchStart = { requestId: string; batchId: string; started: number; saved: number; failed: number; unknown?: number; busy?: number };
  const BATCH_STARTS = "dictate_starts";
  const batchStartsBefore = (): BatchStart[] => {
    try {
      const a = JSON.parse(deps.store.get(BATCH_STARTS) ?? "[]");
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };
  const batchStarting = new Map<string, { batchId: string; run: Promise<{ status: number; answer: Record<string, unknown> }> }>();

  /**
   * Starts the items picked (`indices`, else every one not started yet), each as a tap of its own, one after another, so
   * one that fails doesn't stop the rest; with `saveRest`, the others are kept in Drafts. `requestId` makes it safe to
   * send again: the same id for the same batch is answered as it was, for another 409. Each item is claimed in the batch
   * before it goes (dictate-items.ts), so another phone's Start, Drafts' Send or a call can't start it too (`busy`).
   */
  async function startBatch(id: string, body: any): Promise<Response> {
    const requestId = body.requestId;
    if (!(typeof requestId === "string" && CONVERSATION_ID.test(requestId))) return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
    const taken = { error: "That tap was already used for another change. Try again." };
    const earlier = batchStartsBefore().find((x) => x.requestId === requestId);
    if (earlier) {
      if (earlier.batchId !== id) return send(409, taken);
      const b = deps.store.dictateBatch(id);
      const { requestId: _r, batchId: _b, ...counts } = earlier;
      return b ? send(200, { batch: shown(refreshed(b)), unknown: 0, busy: 0, ...counts }) : send(404, { error: "That dictation isn't kept any more." });
    }
    const going = batchStarting.get(requestId);
    if (going && going.batchId !== id) return send(409, taken);
    const run = going?.run ?? runBatch(id, body).then((r) => {
      if (r.status === 200) {
        const { started, saved, failed, unknown, busy } = r.answer as { started: number; saved: number; failed: number; unknown: number; busy: number };
        deps.store.set(BATCH_STARTS, JSON.stringify([...batchStartsBefore(), { requestId, batchId: id, started, saved, failed, unknown, busy }].slice(-50)));
      }
      return r;
    }).finally(() => batchStarting.delete(requestId));
    if (!going) batchStarting.set(requestId, { batchId: id, run });
    const r = await run;
    return send(r.status, r.answer);
  }

  async function runBatch(id: string, body: any): Promise<{ status: number; answer: Record<string, unknown> }> {
    const found = deps.store.dictateBatch(id);
    if (!found) return { status: 404, answer: { error: "That dictation isn't kept any more." } };
    // Every field checked before anything is looked at again or changed: a request that can't be used changes nothing.
    if (body.saveRest !== undefined && typeof body.saveRest !== "boolean") return { status: 400, answer: { error: "saveRest must be true or false" } };
    const checked = overridden(found, body.overrides);
    if (typeof checked === "string") return { status: 400, answer: { error: checked } };
    const chosen = batchSelected(checked.items, body.indices);
    if ("error" in chosen) return { status: 400, answer: { error: chosen.error } };
    refreshed(found);
    const now = Date.now();
    // Nothing changes until the whole request is checked, its edits and its items; then they're kept, and the items
    // claimed, together.
    const out = { refused: null as string | null, claimed: [] as BatchItem[], busy: [] as BatchItem[], want: new Set<number>() };
    const at = deps.store.changeDictateBatch(id, (cur) => {
      const e = overridden(cur, body.overrides);
      if (typeof e === "string") return (out.refused = e), cur;
      const picked = batchSelected(e.items, body.indices);
      if ("error" in picked) return (out.refused = picked.error), cur;
      // One that may have gone and can't safely be tried again (`retryable`: another's start, or past `RETRY_MS`, a tap
      // kept or not) is never claimed: trying it again could start it twice. Counted as busy.
      const late = picked.filter((i) => i.status === "unknown" && !retryable(i, cur, now));
      out.want = new Set(picked.filter((i) => i.status !== "started" && !late.includes(i)).map((i) => i.index));
      // Edited, Drafts' copies with them (those picked too: one that doesn't start stays in Drafts as edited), then claimed.
      const edited = withEdits(cur, e, now);
      const c = claimItems(edited, out.want, now, freshKey, tapOf);
      [out.claimed, out.busy] = [c.claimed, [...c.busy, ...late]];
      for (const i of c.claimed) batchRunning.add(tapOf(i.requestKey!));
      return c.batch;
    }, now);
    if (!at) {
      for (const i of out.claimed) batchRunning.delete(tapOf(i.requestKey!));
      return { status: 404, answer: { error: "That dictation isn't kept any more." } };
    }
    if (out.refused) return { status: 400, answer: { error: out.refused } };
    let [started, failed, unknown] = [0, 0, 0];
    for (const i of out.claimed) {
      let o: StartOutcome;
      try {
        o = await startItem(id, i, body);
      } catch (e) {
        deps.log(`dictate: ${id} item ${i.index}: starting it failed (${describe(e)})`);
        o = { state: "unknown" };
      }
      const settled = deps.store.changeDictateBatch(id, (cur) => settleItem(cur, i.index, tapOf(i.requestKey!), o, Date.now()));
      batchRunning.delete(tapOf(i.requestKey!));
      const status = settled?.items.find((x) => x.index === i.index)?.status;
      if (status === "started") started++;
      else if (status === "unknown") unknown++;
      else failed++;
    }
    let saved = 0;
    if (body.saveRest === true) {
      const b = deps.store.dictateBatch(id);
      const before = (b?.items ?? []).filter((i) => !out.want.has(i.index) && (i.status === "pending" || i.status === "failed"));
      const next = before.map((i) => keepItem(b!, i, true));
      saved = next.filter((i) => i.status === "saved").length;
      putItems(id, next, before);
    }
    const next = deps.store.dictateBatch(id) ?? at;
    return { status: 200, answer: { batch: shown(next), started, saved, failed, unknown, busy: out.busy.length } };
  }

  /**
   * `POST /api/dictate/batches/:id/save`'s answers, by request id, the latest 50: the same Save again changes nothing
   * more, and says what that Save did, the items it couldn't keep (`failedIndices`) included, whatever happened since.
   */
  type BatchSave = { requestId: string; batchId: string; saved: number; failed: number; failedIndices?: number[] };
  const BATCH_SAVES = "dictate_saves";
  const batchSavesBefore = (): BatchSave[] => {
    try {
      const a = JSON.parse(deps.store.get(BATCH_SAVES) ?? "[]");
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };

  /**
   * Save all to Drafts, with the phone's edits (`overrides`, checked whole first: nothing changes when one can't be
   * used): every item still to decide kept in Not sent. Each item's outcome is in the batch (`failed`, with why), and
   * those this Save couldn't keep are `failedIndices`. `requestId` (Close's, sent again while its answer hasn't come):
   * the same Save again is answered as it went, its counts and `failedIndices` as they were then (an item that failed
   * a later Start isn't one this Save couldn't keep), with the batch as it is now, keeping nothing again (one discarded
   * from Drafts since stays discarded); another batch's is 409. What it keeps and the record of it are kept in one
   * transaction, so a Save is never kept without its answer, nor kept again.
   */
  function saveBatch(id: string, body: any): { status: number; answer: Record<string, unknown> } {
    const requestId = body.requestId;
    if (requestId !== undefined && !(typeof requestId === "string" && CONVERSATION_ID.test(requestId))) return { status: 400, answer: { error: "requestId must be 8 to 64 letters, digits, - or _" } };
    return deps.store.db.transaction(() => {
      const earlier = requestId ? batchSavesBefore().find((x) => x.requestId === requestId) : undefined;
      if (earlier) {
        if (earlier.batchId !== id) return { status: 409, answer: { error: "That tap was already used for another change. Try again." } };
        const found = deps.store.dictateBatch(id);
        if (!found) return { status: 404, answer: { error: "That dictation isn't kept any more." } };
        const b = refreshed(found);
        const failedIndices = (earlier.failedIndices ?? []).filter((idx) => {
          const it = b.items.find((x) => x.index === idx);
          return !!it && undecided(it) && !it.keptId;
        });
        return { status: 200, answer: { batch: shown(b), saved: earlier.saved, failed: failedIndices.length, failedIndices } };
      }
      const e = editBatch(id, body.overrides);
      if (!("batch" in e)) return { status: e.status, answer: { error: e.error } };
      const b = e.batch;
      const before = b.items.filter(undecided);
      const next = before.map((i) => keepItem(b, i, true));
      putItems(id, next, before);
      const after = deps.store.dictateBatch(id) ?? b;
      const failedIndices = after.items.filter((i) => before.some((x) => x.index === i.index) && i.status === "failed").map((i) => i.index);
      const failed = failedIndices.length;
      const saved = after.items.filter((i) => i.status === "saved").length;
      if (requestId) deps.store.set(BATCH_SAVES, JSON.stringify([...batchSavesBefore(), { requestId, batchId: id, saved, failed, failedIndices }].slice(-50)));
      return { status: 200, answer: { batch: shown(after), saved, failed, failedIndices } };
    });
  }

  /**
   * Back in a call from dictating several threads (`batchId`, split already on the phone's word, or `gishgallopText`,
   * split here): every item still to decide is kept in Drafts at once, as a new thread's prompt is, so nothing is lost
   * whatever happens in the call, and Driver opens by naming them by their own numbers and asking what to do with them
   * (`dictate_batch` does it); with none left to decide, it says they've all started.
   */
  async function gishgallopOpening(conversationId: string, body: any, reading: Extract<Opening, { kind: "reading" }>, defaults: NewThreadDefaults): Promise<Opening> {
    let b: DictateBatch | null = null;
    if (body.batchId !== undefined) {
      b = typeof body.batchId === "string" && CONVERSATION_ID.test(body.batchId) ? deps.store.dictateBatch(body.batchId) : null;
      if (!b) throw new Refused("That dictation isn't kept any more.");
    } else {
      const text = dictationOf(body.gishgallopText);
      if (typeof text !== "string") throw new Refused(text.error);
      b = await makeBatch(text, defaults, conversationId);
    }
    const now = Date.now();
    refreshed(b);
    // This call's now: what it's going through starts again from the opening.
    const at = deps.store.changeDictateBatch(b.id, (cur) => ({ ...cur, conversationId, queue: [], focus: null, updatedAt: now }), now) ?? b;
    const before = at.items.filter((i) => i.status === "pending" || i.status === "failed");
    putItems(at.id, before.map((i) => keepItem(at, i, false, now)), before);
    const next = deps.store.dictateBatch(at.id) ?? at;
    // Listed, as kept in Drafts, only those Drafts lists (`keptListed`, as `GET /api/kept` does): one that couldn't be
    // kept, or was kept before its thread went (a reply Drafts no longer shows), is said apart, never called kept.
    const listed = (i: BatchItem) => {
      const k = i.keptId ? deps.store.keptReply(i.keptId) : null;
      return !!k && keptListed(deps.briefing, k.threadId);
    };
    const open = next.items.filter((i) => undecided(i) && listed(i));
    const unkept = next.items.filter(undecided).length - open.length;
    // Being started now, or perhaps started (its outcome not known): neither to offer nor to say has started.
    const uncertain = next.items.filter((i) => i.status === "starting" || i.status === "unknown").length;
    deps.log(`voice ${conversationId}: back with ${next.id}, ${open.length} of ${next.items.length} to start, each kept${uncertain ? `, ${uncertain} not known yet` : ""}${unkept ? `, ${unkept} not kept` : ""}`);
    return {
      kind: "gishgallop",
      batch: {
        id: next.id, items: open.map((i) => ({ number: i.index + 1, title: i.title, where: i.kind === "reply" ? (i.threadName ?? "a thread") : i.placeName })), project: batchProject(open),
        started: next.items.filter((i) => i.status === "started").length, uncertain, ...(unkept ? { unkept } : {}),
      },
      read: reading.read,
      news: reading.news,
    };
  }

  function machines(): string[] {
    if (deps.threadMachines) return deps.threadMachines();
    const others = deps.briefing.allItems().map((i) => / on (\w[\w-]*)$/.exec(i.group)?.[1]).filter((m): m is string => !!m);
    return [...new Set([deps.demo?.machine ?? spokenHost(), ...others])];
  }

  function agentRingResponse(settings: AgentRingSettings, saved = false) {
    const devices = agentRingDevices(deps.adapter);
    return send(200, { ...(saved ? { ok: true } : {}), ...settings, devices, machines: devices.map((d) => d.id) });
  }

  async function handle(req: Request, url: URL, timing: RequestTiming, pre?: any): Promise<Response> {
    {
      if (req.method === "POST" && url.pathname === "/api/session") {
        const body = pre ?? await readJson(req);
        requireDevice(timing);
        if (typeof body.sdp !== "string" || !body.sdp.startsWith("v=")) return send(400, { error: "sdp offer required" });
        // The test call (ring.ts `TEST_RING`) has nothing to answer: a phone that doesn't know it opens no call, uses no minutes.
        if (body.conversationId === TEST_RING.conversationId) return send(409, { error: TEST_CALL_ANSWERED });
        // The phone ended the lock screen's board as it started this call (its `LiveActivity.start`), whether or not the
        // call gets going: it isn't kept current any more, and no `end` goes to it as the call takes the wait.
        const staged = stagedCallback(body);
        // Never reinterpret a selected callback as an untargeted ring or a new conversation.
        if (body.reachOut !== undefined && (typeof body.reachOut !== "string" || !body.reachOut.trim() || body.reachOut.length > MAX_REACH_OUT)) {
          return send(400, { error: "Invalid call-back notification." });
        }
        const reachOut: string | null = body.reachOut ?? null;
        // Agent-timed and standing-rule rings must never incur a Connect-while-ringing missed-call charge, even on older
        // phones that ignore `Push.connectOnAnswer`: reject `staged: true` before any billable provider call.
        if (staged && isAgentTimedReachOut(reachOut, deps.store)) {
          return send(409, { error: "Agent-timed calls connect when you answer.", code: "connect_on_answer" });
        }
        if (!staged) deps.boards?.forget();
        const given = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : null;
        // The phone's conversation voice; one GPT-Live doesn't have is ignored (the call's settings say which, then).
        const voice = (CONVERSATION_VOICES as readonly string[]).includes(body.voice) ? String(body.voice) : null;
        // Memory was taken out (9 December): an older phone still sends `memoryDays`, its 0 for Memory off, and recalls
        // as many days as it says.
        const legacyDays = body.memoryDays === undefined ? undefined : legacyRecallDays(body.memoryDays);
        // Rejoining the last conversation is a phone's: `rejoin`, or an older phone's `memoryDays` above 0. Recalling
        // earlier ones is every client's: `RECALL_DAYS`, or an older phone's own window (none with Memory off).
        const rejoins = body.rejoin === true || body.rejoin === "true" || (legacyDays ?? 0) > 0;
        const recallDays = legacyDays ?? RECALL_DAYS;
        // Taken now, before waiting in line: a stop from here on cancels this request.
        const accepted = stops;
        // Where the phone is (its zone, CarPlay), kept on its record and in `ring_phone_tz` even with no push record.
        const tz = tzOf(body.tz);
        if (deps.ringer) deps.ringer.situate(tz, typeof body.car === "boolean" ? body.car : undefined);
        else if (tz) savePhoneZone(deps.store, tz);
        // A ring answered, or Call back on a notification: the ring that led here is connecting (engine.ts, item 8).
        // A call opened directly on one thread (Android Auto tile tap, or a thread page's Call button).
        const itemId = typeof body.itemId === "string" && body.itemId.length > 0 && body.itemId.length <= 300 ? body.itemId : null;
        if (!staged && body.mode === "callback") deps.engine?.connecting(given, reachOut);
        // How the phone reads replies aloud, should the user ask Driver to read one, and in which of OpenAI's voices
        // (none when it reads in its own).
        const readingStyle = styleOf(body, body.readingStyle, fastAllowed());
        const readingVoice = (READING_VOICES as readonly string[]).includes(body.readingVoice) ? String(body.readingVoice) : undefined;
        // A reply the user dictated, back from the phone to be sent: it must have been heard back there in full.
        const draft = body.mode === "reading" && body.draft !== undefined ? parseDraft(body.draft) : null;
        if (body.mode === "reading" && body.draft !== undefined) {
          if (!draft) return send(400, { error: "That reply couldn't be read." });
          // A new thread's prompt comes back to the call as the dictation ends, to be kept and asked about (`dictatedOpening`).
          if (!isNewThread(draft.itemId) && body.heardBack !== true && body.heardBack !== "true") return send(409, { error: "Hear the reply back before sending it." });
        }
        const queued = performance.now();
        if (!staged) activeStarts++;
        const run = creating.then(async () => {
          requireDevice(timing);
          if (staged && active) throw new Refused(CALL_IN_PROGRESS);
          if (stagedSession) await closeStaged();
          const catchUpStart = performance.now();
          // The briefing brought up to date before the opening is built from it: on staging a call opened telling a
          // question that had gone 13 s before, its thread's change still waiting to be read (the stage 3 staging run).
          const briefingReady = caughtUp().then(() => Math.round(performance.now() - catchUpStart));
          // A callback selects its news from the live engine and connector. Its session config uses the briefing
          // only after both reads finish. Other openings (e.g. a thread call) consult the briefing immediately.
          if (body.mode !== "callback") await briefingReady;
          const openingStart = performance.now();
          const greeting = greetingOf(body);
          const { conversationId, open, created, news, heard, tellFollowed } = await opening(given, body.mode, accepted, rejoins, greeting, reachOut, itemId);
          const openingReadsMs = Math.round(performance.now() - openingStart);
          const caughtUpMs = await briefingReady;
          requireDevice(timing);
          const measured: OpeningTiming = {
            ...timing, traceId: callbackTraceId(req.headers), queueMs: Math.round(catchUpStart - queued),
            caughtUpMs, openingReadsMs,
          };
          const id = conversationId ?? randomUUID();
          // Before a dictated reply is read back for the opening, which is in the call's language.
          const language = languageFor(body, id);
          deps.conversations.speaks(id, language);
          const reading = body.mode === "reading" ? await readingOpening(id, body, open) : null;
          let first = reading?.open ?? open;
          if (!reading && (open.kind === "continue" || open.kind === "resume" || open.kind === "rejoin")) first = unaskedPrompt(id) ?? first;
          // The untold news this opening tells (stage 2b), marked told only once said: none if the opening became another.
          const told = reading ? reading.told : first === open ? heard ?? [] : [];
          // At Face ID every time (Privacy) a reply and a start go only with Send on the phone, whatever it sent.
          const confirm = confirmUnder(confirmFor(body, id), privacyOf(own));
          if (draft && first.kind === "reading") first = await dictatedOpening(id, draft, first, keepRepliesOf(body), confirm);
          // Back from dictating several threads (Gishgallop): they're kept, and Driver asks what to do with them.
          if (!draft && first.kind === "reading" && (body.batchId !== undefined || body.gishgallopText !== undefined)) first = await gishgallopOpening(id, body, first, newThreadDefaultsFor(body, id));
          // The news must be in place before the session's first words, so `created` runs as the session is made.
          const started = await startSession(measured, body.sdp, id, first, recallDays, accepted, voice, created, news, readingStyle, readingVoice, fastOf(body, fastAllowed()).conversations, phoneBuildOf(headed(req)), keepRepliesFor(body, id), confirm, wakeWordOf(body), body.newThreads === "talk", tellFollowed && first === open ? "news" : greeting, newThreadPromptFor(body, id), newThreadDefaultsFor(body, id), threadNamesOf(body), told, announceOf(body), callBackHangUpFor(body, id), staged ? () => {
            deps.boards?.forget();
            deps.engine?.connecting(given, reachOut);
          } : undefined, spokenDetailFor(body, id), body.car === true, language);
          // What was read to the end counts as heard once there's a session to tell about it.
          reading?.heard();
          // The reply left unsent is kept here now: the phone drops its own copy.
          const kept = reading?.open.kind === "reading" ? reading.open.kept?.keptId : undefined;
          return kept ? { ...started, keptId: kept } : started;
        });
        creating = run.catch(() => {});
        try {
          const { spans, ...answer } = await run;
          requireDevice(timing);
          const response = send(200, answer);
          response.headers.set("X-Brain-Timing", JSON.stringify(spans));
          return response;
        } catch (e) {
          // A revoke can also make the provider reject an in-progress attach.
          if (e instanceof DeviceRevoked) throw e;
          requireDevice(timing);
          const status = (e as { status?: unknown }).status;
          deps.analytics?.track("session_failed", { stage: e instanceof Refused ? "refused" : "create", http_status: typeof status === "number" ? status : null });
          if (e instanceof Refused) return send(409, { error: e.message });
          throw e;
        } finally {
          if (!staged) activeStarts--;
        }
      }
      if (req.method === "POST" && url.pathname === "/api/session/answer") {
        const sessionId = (await readJson(req))?.sessionId;
        requireDevice(timing);
        const staged = stagedSession;
        if (staged?.deviceId && staged.deviceId !== timing.device?.id) return send(410, { error: "Staged session expired", expired: true });
        if (!staged || staged.sessionId !== sessionId || staged.live.closed) {
          if (staged && staged.sessionId === sessionId) closeStaged(sessionId);
          return send(410, { error: "Staged session expired", expired: true });
        }
        try {
          staged.promote();
        } catch (e) {
          staged.live.terminate();
          throw e;
        }
        return send(200, { ok: true, sessionId, conversationId: staged.conversationId });
      }
      // What became of a reply the phone handed over to send: sent, maybe sent (its outcome was lost), or not.
      const draftAsked = req.method === "GET" && url.pathname.match(/^\/api\/drafts\/([\w-]{8,64})$/);
      if (draftAsked) return send(200, draftStateOf(deps.store, draftAsked[1]));
      if (req.method === "POST" && url.pathname === "/api/session/stop") {
        // The phone's call is over. Either way the session ends, with any session request not yet made, and the changes
        // proposed in it (the user didn't hear how they'd turn out). Only the user's Stop (`cancelWaits`) also calls
        // off the waits and the call-back news not yet told; any other ending (the car's audio went, an interruption,
        // a failure) keeps them, so the next session still tells them. Without `cancelWaits`, nothing is cancelled
        // that the user didn't ask to cancel.
        const body = await readJson(req);
        if (Object.hasOwn(body, "stagedSessionId")) {
          if (typeof body.stagedSessionId === "string") closeStaged(body.stagedSessionId);
          return send(200, { ok: true });
        }
        closeStaged();
        const user = body.cancelWaits === true || body.cancelWaits === "true";
        stops++;
        // A call-back the user asked for outlives their Stop when the phone can be rung (ring.ts): it rings instead; or
        // while the lock screen shows its board (board.ts), which the phone registered just before this stop.
        if (user) deps.waits.cancelAll(keepsThroughStop(deps.ringer, deps.boards));
        if (user) deps.store.dropHandoff();
        // With no live session, any other ending ends no proposals: a session that ended by itself kept what waits for
        // Face ID as it ended (`endsCall`), and one that rolled over or handed off carries its conversation on, a change
        // waiting for a yes with it. The phone names no conversation, and the last one to end may not be this call's.
        deps.proposals.cancelOpen(user ? "stopped by user" : "the call ended", user ? undefined : active?.conversationId ?? "");
        // `handoff`: the phone went from the call to a mode of its own (the call screen's Dictate), which the user was
        // there for, like the brain's own hand-off.
        const focus = () => active?.view.snapshot(null).agenda?.find((i) => i.status === "current")?.name ?? "the thread in focus";
        active?.session.close(user ? { kind: "user_stop" } : body.handoff === "dictating" ? { kind: "dictating", handle: focus() } : { kind: "phone_end" });
        if (user) dropUntold();
        // A reading or a dictation it went on to is over, or a call it lost isn't coming back: maybe while the session is
        // still closing, whose end then says so.
        if (!active) deps.engine?.callEnded();
        else if (body.handoff !== "dictating") active.over = true;
        return send(200, { ok: true });
      }
      // The call screen's Quiet: the live session's Driver stops talking, the call goes on (`VoiceSession.interrupt`).
      // `sessionId`, the call the tap was on: a tap that arrives once another call has started stops nothing in it.
      if (req.method === "POST" && url.pathname === "/api/call/interrupt") {
        const body = await readJson(req);
        const hasSessionId = !!body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "sessionId");
        if (hasSessionId && (typeof body.sessionId !== "string" || !body.sessionId.trim())) {
          return send(400, { error: "invalid sessionId" });
        }
        const named = hasSessionId ? (body.sessionId as string) : null;
        const live = active && !starting && (named === null || named === active.id) ? active.session : null;
        return send(200, { ok: true, interrupted: live?.interrupt() ?? false });
      }
      // Home can ask for one early snapshot. Starting a session and older phones only wait for the full check.
      if (req.method === "POST" && url.pathname === "/api/refresh") {
        return manualRefresh(await readJson(req));
      }
      // Memory's Forget now, from an older phone: earlier changes stay out of what later calls recall.
      if (req.method === "POST" && url.pathname === "/api/memory/forget") {
        deps.store.forgetHistory();
        return send(200, { ok: true });
      }
      // The phone holds while a thread works: it long-polls here, then calls back when the wait is over.
      if (req.method === "GET" && url.pathname === "/api/wait") {
        // Ready only once it may reach the user: not before its not-before (stage 3.6). A watch longer than an hour that
        // has held an hour, or one over before its not-before, lets the holding phone go when its news can reach them
        // another way (Fable, topic 7; `Engine.letGo`): `hold` with `letGo`, how ("call" or "notify"), and `handle`, so
        // the phone ends its hold "Still watching API. 10 & 2 will call when there's news." (or, for "notify", "Still
        // watching API. You'll get a notification when there's news.", Fable's topic 7; an older phone reads a hold
        // with nothing to call back about, which its own limit ends); `none` to a phone that doesn't hold.
        const answerOf = async (w: Wait, holds: boolean) => {
          // Its threads' computer gone offline while it watches (stage 3.7; Fable, topic 11): the holding phone takes it
          // as it takes a reply, and calls back with its opening; the wait goes on.
          const offline = !w.ready ? deps.engine?.offlineFor(w.conversationId) : null;
          if (offline) return { state: "ready", handle: offline.news.handle, outcome: "offline" };
          // A thread holding a command for the user (stage 4c): taken as a question is, and the wait goes on.
          const held = !w.ready ? deps.engine?.heldFor(w.conversationId) : null;
          if (held) return { state: "ready", handle: held.news.handle, outcome: "held" };
          const early = deps.waits.early(w);
          if (w.ready && !early) {
            const loop = w.mode?.loop;
            const r = w.replies.length === 1 ? w.replies[0] : null;
            // Walkie-Talkie auto-play ONLY on clean `finished` or `question` (never failed, offline, held, gone, or timed out).
            if (loop && loop.playback !== "talk" && r && (r.outcome === "finished" || r.outcome === "question") && !r.gone && !r.held && !r.offline) {
              const replies = (await deps.adapter.replies?.(r.itemId).catch(() => null)) ?? null;
              const latest = replies?.[0] ?? null;
              const rep = latest ? null : await deps.adapter.report(r.itemId).catch(() => null);
              const text = latest?.text ?? rep?.text ?? "";
              const latestMessageId = latest?.messageId ?? rep?.reply?.messageId ?? null;
              if (text.trim()) {
                const chunks = chunkReply(masked(text));
                const threshold = loop.longParagraphs ?? 8;
                const effective = chunks.length >= threshold ? (loop.longFallback ?? "read") : loop.playback;
                const timeoutMinutes = Math.max(1, Math.round(headOf(w).lifetime.watchMs / 60_000));
                const loopMeta = {
                  ...(loop.longFallback ? { longFallback: loop.longFallback } : {}),
                  ...(loop.longParagraphs !== undefined ? { longParagraphs: loop.longParagraphs } : {}),
                  timeoutMinutes,
                  ...(loop.skillId ? { skillId: loop.skillId } : {}),
                  ...(loop.afterInput ? { afterInput: loop.afterInput } : {}),
                  ...(effective !== loop.playback ? { skillPlayback: loop.playback } : {}),
                };
                if (effective === "point_by_point" && chunks.length) {
                  const namedItem = namedItems(deps.briefing).find((n) => n.id === r.itemId);
                  const made = prepareReplyWalkReading(
                    deps.store,
                    {
                      walkId: `loop-${w.conversationId}`,
                      itemId: r.itemId,
                      name: r.handle,
                      group: namedItem?.group ?? "",
                      messageId: latestMessageId ?? `loop-${w.readyAt ?? Date.now()}`,
                      intro: `${r.handle}, ${chunks.length} ${chunks.length === 1 ? "point" : "points"}.`,
                      chunks: chunks.map((c) => ({ n: c.n, text: `Point ${c.n}. ${c.text}` })),
                      pauseAfterParagraph: true,
                      skipCode: true,
                    },
                    new Date(w.readyAt ?? Date.now()),
                  );
                  return {
                    state: "ready",
                    handle: w.handle,
                    outcome: w.ready,
                    reply: { itemId: BRIEFING_ITEM, messageId: made.reading.id },
                    loop: {
                      itemId: r.itemId,
                      handle: r.handle,
                      playback: "point_by_point",
                      ...loopMeta,
                      ...(latestMessageId ? { replyMessageId: latestMessageId } : {}),
                    },
                  };
                }
                if (effective === "read" && latestMessageId) {
                  return {
                    state: "ready",
                    handle: w.handle,
                    outcome: w.ready,
                    reply: { itemId: r.itemId, messageId: latestMessageId },
                    loop: { itemId: r.itemId, handle: r.handle, playback: "read", ...loopMeta, replyMessageId: latestMessageId },
                  };
                }
                if (effective === "read" && chunks.length) {
                  const namedItem = namedItems(deps.briefing).find((n) => n.id === r.itemId);
                  const made = prepareReplyWalkReading(
                    deps.store,
                    {
                      walkId: `loop-${w.conversationId}`,
                      itemId: r.itemId,
                      name: r.handle,
                      group: namedItem?.group ?? "",
                      messageId: `loop-${w.readyAt ?? Date.now()}`,
                      intro: `${r.handle}.`,
                      chunks: chunks.map((c) => ({ n: c.n, text: c.text })),
                      pauseAfterParagraph: false,
                      skipCode: true,
                    },
                    new Date(w.readyAt ?? Date.now()),
                  );
                  return {
                    state: "ready",
                    handle: w.handle,
                    outcome: w.ready,
                    reply: { itemId: BRIEFING_ITEM, messageId: made.reading.id },
                    loop: { itemId: r.itemId, handle: r.handle, playback: "read", ...loopMeta },
                  };
                }
              }
            }
            return { state: "ready", handle: w.handle, outcome: w.ready };
          }
          if (deps.waits.heldAnHour(w) || early) {
            const letGo = deps.engine ? deps.engine.letGo(w) : deps.ringer?.canRing() ? "call" : null;
            if (letGo) return holds ? { state: "hold", handle: w.handle, letGo } : { state: "none" };
          }
          const waitingLoop = w.mode?.loop && w.items.length === 1
            ? {
                itemId: w.items[0]!.itemId,
                handle: w.items[0]!.handle,
                ...w.mode.loop,
                timeoutMinutes: Math.max(1, Math.round(headOf(w).lifetime.watchMs / 60_000)),
              }
            : undefined;
          return { state: "waiting", handle: w.handle, outcome: null, ...(waitingLoop ? { loop: waitingLoop } : {}) };
        };
        const id = url.searchParams.get("conversation") ?? "";
        const seconds = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 25);
        // Every answer says where the user is in the modes that nest (modes.ts), so a hold, a reading or a dictation shows it too.
        const sendWait = (body: object) => send(200, withModes(body));
        // Hung up for the phone to read a reply out, or to record one in the user's words: which, unless the
        // conversation's wait is newer. (Every new session drops the hand-off, so one that's left is from the session that
        // just hung up; a wait may be older, kept through an interruption.) The phone asks for its reading
        // (`/api/readings`), which is being made already. A ready wait's news is told when the phone comes back.
        // `handoff=1`, from a phone in the call: answers the moment this conversation hands off to the phone (`reading`,
        // `dictating`), so the phone closes the call and starts at once, rather than after the hang-up and another ask;
        // `none` after `wait`, and the phone asks again while the call is on (docs/launch/voice-speed.md).
        // `hold=1`: this phone holds as a mode (`hold`); an older one is told the call ended, as it was before.
        const holds = url.searchParams.get("hold") === "1";
        if (url.searchParams.get("handoff") === "1") {
          const handedOff = () => {
            const h = deps.store.handoff(id);
            if (h && "hold" in h) return holds ? { state: "hold", ...(h.handle ? { handle: h.handle } : {}), ...(h.loop ? { loop: h.loop } : {}) } : null;
            if (h && "dictate" in h) return { state: "dictating", handle: h.handle, itemId: h.dictate.itemId, ...(h.dictate.gishgallop ? { gishgallop: true } : {}), ...(h.dictate.route ? { route: true } : {}), ...(h.loop ? { loop: h.loop } : {}) };
            if (h && "reply" in h) return { state: "reading", handle: h.handle, reply: h.reply, ...(h.loop ? { loop: h.loop } : {}) };
            return null;
          };
          const now = handedOff();
          if (now || !seconds) return sendWait(now ?? { state: "none" });
          let stop = () => {};
          const told = await new Promise<object | null>((resolve) => {
            const timer = setTimeout(() => resolve(null), seconds * 1000);
            const off = deps.store.onHandoff((c) => {
              const answer = c === id ? handedOff() : null;
              if (answer) resolve(answer);
            });
            req.signal?.addEventListener("abort", () => resolve(null), { once: true });
            stop = () => (clearTimeout(timer), off());
          });
          stop();
          return sendWait(told ?? { state: "none" });
        }
        // `onhold=1`: the phone is on hold (confirmed). Whatever it was handed (a reading, a dictation) is over, and the
        // hold lasts while it asks. Without a hand-off the brain has let go (a Stop, a new call): the answer says so.
        if (holds && url.searchParams.get("onhold") === "1") deps.store.keepHold(id);
        // While it asks, this phone is holding: the brain doesn't ring it (ring.ts).
        const asked = deps.ringer?.holding(id);
        try {
          const handoff = deps.store.handoffAt(id);
          if (handoff && handoff.at >= (deps.waits.get(id)?.startedAt ?? 0)) {
            const h = handoff.handoff;
            // Only a phone that asks (`rollover=1`) knows "continue"; an older one hears the call ended, as it did before.
            if ("rollover" in h) return sendWait(url.searchParams.get("rollover") === "1" ? { state: "continue" } : { state: "none" });
            // On hold: a wait (a call-back armed, whenever it began) says what's watched, and ends the long poll when it's
            // ready; without one, the hold goes on.
            if ("hold" in h) {
              const w = deps.waits.get(id) ? await deps.waits.until(id, seconds * 1000) : await deps.waits.started(id, seconds * 1000);
              return sendWait(w ? await answerOf(w, holds) : { state: holds ? "hold" : "none" });
            }
            return sendWait("dictate" in h ? { state: "dictating", handle: h.handle, itemId: h.dictate.itemId, ...(h.dictate.gishgallop ? { gishgallop: true } : {}), ...(h.dictate.route ? { route: true } : {}), ...(h.loop ? { loop: h.loop } : {}) } : { state: "reading", handle: h.handle, reply: h.reply, ...(h.loop ? { loop: h.loop } : {}) });
          }
          const w = await deps.waits.until(id, seconds * 1000);
          return sendWait(w ? await answerOf(w, holds) : { state: "none" });
        } finally {
          asked?.();
        }
      }
      // The phone that rings when a wait it isn't holding for is over (ring.ts): its VoIP push token, and whether it's
      // a development build's (Apple's sandbox) or TestFlight's and the App Store's. DELETE: signed out, or ringing off.
      // From stage 2a (docs/launch/engine.md §11, item 6) one record per account from one install: its VoIP token, its
      // alert token and whether Notifications are on (which makes following's rule), its zone and CarPlay audio. An
      // older phone sends only its VoIP token, and no install.
      if (url.pathname === "/api/phone" && deps.ringer) {
        const body = await readJson(req);
        const install = typeof body.install === "string" && /^[\w-]{8,64}$/.test(body.install) ? body.install : null;
        if (req.method === "POST") {
          const token = ringTokenOf(body.token, body.env);
          const input = phoneInputOf(body, install, token);
          if (typeof input === "string") return send(400, { error: input });
          // The sign-in session the Worker verified, so its end forgets this phone (FAB-MOB-4); none on Lattice.
          const session = sessionOf(headed(req));
          deps.ringer.registerPhone(session ? { ...input, session } : input);
          // `notifications`: whether following's rule is on; an older phone (no install) gets today's answer.
          return send(200, { ok: true, rings: deps.ringer.canRing(), ...(install ? { notifications: !!deps.engine?.following() } : {}) });
        }
        if (req.method === "DELETE") {
          // A token of one kind, forgotten only if the install matches, and the token too when one is named (a phone
          // relaunched before the OS gave its token again names none: this install's own); else (an older phone) as before.
          // Accept either APNs hex or FCM registration tokens on delete, since forgetToken matches exact equality.
          const delToken = apnsTokenOf(body.token) ?? fcmTokenOf(body.token);
          if (install && (body.kind === "voip" || body.kind === "alert")) {
            const which = body.token === undefined ? null : body.kind === "voip" ? delToken : alertTokenOf(body.token);
            if (body.token === undefined || which) deps.ringer.forgetToken(install, body.kind, which);
          } else deps.ringer.forget(delToken ?? undefined);
          return send(200, { ok: true });
        }
      }
      // Settings → Calls → Ring Me Back (docs/launch/agent-cli.md §5): dedicated brain-validated store (never `/api/preferences`).
      if (url.pathname === "/api/agent-ring") {
        if (req.method === "GET") return agentRingResponse(readAgentRing(signalStore));
        if (req.method === "PUT") {
          const patch = validateAgentRingPatch(await readJson(req));
          if (typeof patch === "string") return send(400, { error: patch, code: "bad_request" });
          return agentRingResponse(saveAgentRing(signalStore, patch), true);
        }
      }
      if (req.method === "POST" && url.pathname === "/api/agent-ring/resume") {
        return agentRingResponse(resumeAgentRing(signalStore), true);
      }
      if (req.method === "POST" && url.pathname === "/api/agent-ring/missed") {
        const { reachOut } = await readJson(req);
        if (typeof reachOut !== "string" || !reachOut.startsWith("sig:") || reachOut.length > 200) return send(400, { error: "reachOut must name an agent's ring", code: "bad_request" });
        deps.engine?.agentRingMissed(reachOut);
        return agentRingResponse(readAgentRing(signalStore), true);
      }
      // Settings → Calls → Call me back → Test call (stage 5, Fable's topic 8): calls the registered phone once, in
      // `seconds`, or says why not (ring.ts `test`).
      if (req.method === "POST" && url.pathname === "/api/phone/test" && deps.ringer) {
        const result = deps.ringer.test();
        return send(200, result === "ringing" ? { ok: true, result, seconds: TEST_RING_IN_MS / 1000 } : { ok: true, result });
      }
      // Watching (docs/launch/engine.md §2; stage 2a item 9): each call-back still watching, as a sentence and the time
      // left, and Stop, which also drops what it queued and hasn't sent.
      // Stage 5 (Fable's topics 3, 5 and 6): `form`, the sheet for a new watch on a thread, its name the phone's.
      if (req.method === "GET" && url.pathname === "/api/rules") {
        return sendConditional(req, 200, { rules: deps.engine?.watching() ?? [], ...(deps.engine ? { form: deps.engine.newForm(), projects: deps.engine.projectNames(), ruleOptions: RULE_OPTIONS } : {}) });
      }
      // Plain English read into a spec, in code (no model call): the Rule Builder's sentence and its readback.
      if (req.method === "POST" && url.pathname === "/api/rules/parse") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 500) return send(400, { error: "text must be 1 to 500 characters" });
        if (!deps.engine) return send(404, { error: "not found" });
        const parsed = parseRule(body.text, { ...specContext(), zone: deps.engine.phoneZone() });
        return parsed.ok ? send(200, parsed) : send(400, parsed);
      }
      // A watch made by hand, by Siri, or the call's card's OK (stage 5): `setRule`.
      if (req.method === "POST" && url.pathname === "/api/rules") return setRule(await readJson(req));
      const ruleOne = req.method === "DELETE" && url.pathname.match(/^\/api\/rules\/([\w-]{1,120})$/);
      if (ruleOne) {
        if (!deps.engine?.stop(ruleOne[1])) return send(404, { error: SHEET.gone });
        return send(200, { ok: true });
      }
      // The sheet's OK on a watch that's set (stage 5; Fable's topics 3 and 5): Watching's Change, the hold's card.
      const ruleChange = req.method === "PUT" && url.pathname.match(/^\/api\/rules\/([\w-]{1,120})$/);
      if (ruleChange && ruleChange[1].startsWith(AUTO_PREFIX)) {
        const body = await readJson(req);
        if (!deps.engine) return send(404, { error: SHEET.gone });
        if (body.spec === undefined) return send(400, { error: "spec required" });
        await deps.engine.viewedOnce();
        const checked = checkSpec(body.spec, specContext());
        if ("error" in checked) return send(checked.error === GONE ? 404 : 400, { error: checked.error });
        const r = deps.engine.changeAutomation(ruleChange[1], checked.spec);
        return "row" in r ? send(200, { ok: true, rule: r.row }) : send(r.status, { error: r.line });
      }
      if (ruleChange) {
        const choices = choicesOf(await readJson(req));
        if (typeof choices === "string") return send(400, { error: choices });
        const live = choices.when === "tests" ? await deps.adapter.list().catch(() => []) : undefined;
        const r = deps.engine?.change(ruleChange[1], choices, live) ?? { status: 404 as const, line: SHEET.gone };
        return "row" in r ? send(200, { ok: true, rule: r.row }) : send(r.status, { error: r.line });
      }
      // The board (board.ts; stage 5, Fable's topic 9): the Live Activity the phone is leaving on the lock screen as a
      // call on hold ends, its push token and Apple's service for it, and whether the car's audio is on (then there's no
      // board: never something to read while driving). Sent before the call's stop, so a wait the user asked for
      // outlives their End (`keepsThroughStop`). `board`: it's kept current (this brain can push and something is
      // watched), with `state`, which the phone shows at once; otherwise the phone ends its activity. DELETE: the phone
      // took it back (Hide, a call or a reading, gone from the lock screen); nothing watched is stopped by it.
      // A brain with no push key (Lattice, a demo world) keeps none.
      if (url.pathname === "/api/activity") {
        const body = await readJson(req);
        const token = typeof body.token === "string" && /^[0-9a-f]{64,400}$/i.test(body.token) ? body.token : null;
        if (req.method === "POST") {
          if (!token || (body.env !== "sandbox" && body.env !== "production")) return send(400, { error: "an activity push token and its environment (sandbox or production)" });
          // The sign-in session the Worker verified, so its end forgets this activity too (FAB-MOB-4); none on Lattice.
          const state = (await deps.boards?.register(token, body.env, body.car === true || body.car === "true", sessionOf(headed(req)))) ?? null;
          return send(200, state ? { ok: true, board: true, state } : { ok: true, board: false });
        }
        if (req.method === "DELETE") {
          deps.boards?.forget(token ?? undefined);
          return send(200, { ok: true });
        }
      }
      if (req.method === "POST" && url.pathname === "/api/wait/cancel") {
        closeStaged();
        stops++;
        deps.waits.cancelAll(keepsThroughStop(deps.ringer, deps.boards));
        deps.store.dropHandoff();
        dropUntold();
        return send(200, { ok: true });
      }
      // The phone's thread picker: every open top-level thread, newest first, with what the briefing knows and the star.
      // `icons=0` omits base64 project icons (clients that don't display them); `haveIcons=<h1,h2,…>` omits icons the
      // client already holds by content hash so icons transfer once per hash.
      if (req.method === "GET" && url.pathname === "/api/threads") {
        await lookHome(url);
        const threads = threadRows();
        const omitIcons = url.searchParams.get("icons") === "0";
        const haveIcons = new Set((url.searchParams.get("haveIcons") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
        const allIcons = omitIcons ? {} : (deps.adapter.icons?.() ?? {});
        const icons: Record<string, string> = {};
        if (!omitIcons) {
          for (const t of threads) if (t.icon && !haveIcons.has(t.icon) && Object.hasOwn(allIcons, t.icon)) icons[t.icon] = allIcons[t.icon]!;
        }
        const openSignals = signalRouter.openAsks().map((a) => a.signal.id);
        return sendConditional(req, 200, { threads, ...(Object.keys(icons).length ? { icons } : {}), ...(openSignals.length ? { openSignals } : {}) });
      }
      // Commands that wait (docs/launch/engine.md §11 stage 4; Fable's 4-H2): Let it run (after Face ID or with the phone
      // unlocked, as Privacy's Commands that wait says, checked on the phone) or Stop it, for that hold only. On every
      // level: the hold is the computer's. Never a follow-up: only this lets it run.
      if (req.method === "POST" && url.pathname === "/api/held") {
        const body = await readJson(req);
        const thread = typeof body.id === "string" ? namedItems(deps.briefing).find((n) => n.id === body.id) : undefined;
        if (!thread) return send(404, { error: "no such open thread" });
        if (typeof body.hold !== "string" || !body.hold || body.hold.length > 200 || typeof body.letRun !== "boolean") return send(400, { error: "hold and letRun are required" });
        const how = body.how === "faceid" || body.how === "unlocked" ? body.how : undefined;
        if (body.letRun && !how) return send(400, { error: "how is required to let it run: faceid or unlocked" });
        if (!deps.adapter.answerHold) return send(409, { error: HELD_NO_LONGER, line: HELD_NO_LONGER });
        const undo = deps.engine?.answeringHold(thread.item, body.hold, body.letRun, how) ?? (() => {});
        const r = await deps.adapter.answerHold(thread.id, body.hold, body.letRun).catch((e): Receipt => ({ ok: false, unknown: true, error: describe(e) }));
        if (r === "unsupported" || (!r.ok && !r.unknown)) {
          undo();
          const error = r === "unsupported" || r.error === HELD_NO_LONGER || /^No longer waiting/.test(r.error) ? HELD_NO_LONGER : r.error;
          return send(409, { error, line: error });
        }
        deps.log(`held ${thread.id}: ${body.letRun ? "let run" : "stopped"} from the phone${r.ok ? "" : " (may not have arrived)"}`);
        // Its end is seen at once, so the line in its notification's place says how it ended.
        deps.engine?.changed();
        if (!r.ok) return send(502, { error: r.error, line: r.error });
        return send(200, { ok: true, line: body.letRun ? LET_RUN : toldNo(thread.handle) });
      }
      if (req.method === "POST" && url.pathname === "/api/star") {
        const body = await readJson(req);
        const thread = typeof body.id === "string" ? namedItems(deps.briefing).find((n) => n.id === body.id) : undefined;
        if (!thread) return send(404, { error: "no such open thread" });
        const on = body.starred !== false && body.starred !== "false";
        // Undo of a follow puts back the setting the follow replaced, as the phone had it (docs/launch/engine.md §11, 3.1):
        // only unfollowing.
        if (body.notify !== undefined && (on || !isNotify(body.notify))) return send(400, { error: "notify is for unfollowing: rules, both, questions or nothing" });
        // Only a change is a tap for the timeline: starring a starred thread again isn't.
        if (deps.store.stars().has(thread.id) !== on) {
          const p = deps.proposals.noted(on ? "follow" : "unfollow", { itemId: thread.id, handle: thread.handle, group: thread.group });
          if (deps.analytics) trackChange(deps.analytics.track, p, "tap");
        }
        setStar(deps, thread.item, on, body.notify);
        // Only `ok`, as before 3.1: the phones of stage 2a and main decode the answer as `[String: Bool]`, so a string
        // in it would fail them on a follow that went through. The thread's setting after it is `GET /api/threads`'.
        return send(200, { ok: true });
      }
      // A thread's own notifications, set by hand (its page, Settings → Notifications): never its star.
      const notifyOne = url.pathname.match(/^\/api\/threads\/([^/]{1,300})\/notify$/);
      if (notifyOne && req.method === "PUT") {
        const body = await readJson(req);
        let id: string;
        try {
          id = decodeURIComponent(notifyOne[1]);
        } catch {
          return send(404, { error: "no such open thread" });
        }
        const thread = namedItems(deps.briefing).find((n) => n.id === id);
        if (!thread) return send(404, { error: "no such open thread" });
        if (!isNotify(body.notify)) return send(400, { error: "notify must be rules, both, questions or nothing" });
        setNotify(deps, thread.item, body.notify);
        return send(200, { ok: true, notify: body.notify });
      }
      // Snooze a thread until a time (an ISO date-time within 90 days), or wake it (`until: null`), with a tap.
      if (req.method === "POST" && url.pathname === "/api/snooze") {
        const body = await readJson(req);
        if (body.until === null) return tapped(body, "unsnooze");
        // A retried tap is judged as of the first one, so it still gets the first's answer once that time has passed.
        const first = typeof body.requestId === "string" ? deps.proposals.earlierTap(body.requestId)?.proposal.createdAt : undefined;
        const until = typeof body.until === "string" ? parseUntil(body.until, first ?? Date.now()) : null;
        if (!until) return send(400, { error: "until must be a future time within 90 days, or null to wake the thread" });
        return tapped(body, "snooze", { until: until.toISOString() });
      }
      // Settle a thread (the app's Done), or bring a settled one back (`settled: false`), with a tap.
      if (req.method === "POST" && url.pathname === "/api/settle") {
        const body = await readJson(req);
        return tapped(body, body.settled === false || body.settled === "false" ? "unsettle" : "settle");
      }
      // Stop a running thread (interrupt its active run), with a tap.
      if (req.method === "POST" && url.pathname === "/api/stop") {
        const body = await readJson(req);
        return tapped(body, "stop");
      }
      // Send a thread a reply with a tap (the composer's Send): the user's own words, with no call and no readback.
      // Running threads take it as a spoken reply does: the work system has it.
      if (req.method === "POST" && url.pathname === "/api/reply") {
        const body = await readJson(req);
        // Check before routing batches, kept drafts or new threads. An answer must
        // never fall through to a send that ignores which question was on screen.
        const questionId = body.questionId;
        if (questionId !== undefined && (!isQuestionId(questionId) || body.parts !== undefined || body.keptId !== undefined ||
          body.afterReply !== undefined || typeof body.id !== "string" || isNewThread(body.id))) {
          return send(400, { error: "That answer needs a valid question on one open thread." });
        }
        // Older servers discarded IDs over 200 characters. New phones omit text
        // for those IDs so the old route refuses instead of sending unguarded.
        if (body.answerText !== undefined) {
          if (!questionId || body.text !== undefined || typeof body.answerText !== "string") return send(400, { error: "Invalid question answer." });
          body.text = body.answerText;
        }
        if (body.questionKey !== undefined && (!isQuestionKey(body.questionKey) || body.parts !== undefined ||
          body.questionId !== undefined || body.afterReply !== undefined || (typeof body.id === "string" && isNewThread(body.id)))) {
          return send(400, { error: "A questionKey belongs to one reply to an open thread." });
        }
        // Never one that's an answer's own option, nor a write from a notification: neither has files to give.
        const files = attachmentsOf(body);
        if (files === null || (files && (questionId !== undefined || body.afterReply !== undefined))) return send(400, { error: BAD_FILES });
        // A reply kept for later in a call (Not sent): sent as it was kept, or as edited.
        if (body.keptId !== undefined && body.parts !== undefined) return send(400, { error: "Send a kept reply by itself, or among parts." });
        if (body.keptId !== undefined) return sendKept(body, () => deps.analytics?.track("reply_kept", { action: "sent", count: 1 }));
        // A thread's drafts, sent as one message.
        if (body.parts !== undefined) return sendParts(body);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return send(400, { error: "Write a reply first." });
        if (text.length > DRAFT_MAX) return send(400, { error: "That reply is too long to send in one go." });
        // Always a request id: a reply sent twice (a retry, a double tap) must go out once.
        if (body.requestId === undefined) return send(400, { error: "requestId is required" });
        // Optional To do item linked to this reply/start: checked in this account and auto-ticked once sent.
        const todoId = typeof body.todoId === "string" && body.todoId.trim() ? body.todoId.trim() : undefined;
        if (todoId) {
          const item = deps.store.todo(todoId);
          if (!item || item.deletedAt != null) return send(404, { error: "No such to-do item." });
        }
        // A dictated draft's new thread ("new:…", drafts.ts): started with this as its first prompt.
        if (typeof body.id === "string" && isNewThread(body.id)) return tappedStart(body, body.id, text, undefined, undefined, todoId);
        // A quick reply or Reply…'s words on a reply's notification (Fable's 4-K): after that reply (its reach-out) only.
        const afterReply = typeof body.afterReply === "string" && body.afterReply.length > 0 && body.afterReply.length <= 300 ? body.afterReply : undefined;
        if (body.afterReply !== undefined && !afterReply) return send(400, { error: "afterReply must be a reply notification's reachOut, without questionId" });
        return tapped(body, "follow_up", { message: tappedReply(text, typeof body.quote === "string" ? body.quote : null), ...(body.questionKey ? { questionKey: body.questionKey } : {}), ...(questionId ? { questionId } : {}), ...(afterReply ? { afterReply } : {}), ...(todoId ? { todoId } : {}), ...(files ? { attachments: files } : {}) });
      }
      // Files for a message: whether they can go to a thread or a place now, and each one's bytes before the message.
      if (req.method === "GET" && url.pathname === "/api/attachments") return attachmentTo(url, async () => send(200, { ok: true }));
      const attachment = req.method === "PUT" && url.pathname.match(/^\/api\/attachments\/([\w-]{1,64})$/);
      if (attachment) return attachmentTo(url, (to) => putAttachment(req, attachment[1]!, to));
      // Replies kept for later in calls (the phone's Drafts): listed, edited before sending, discarded, or all sent.
      if (req.method === "GET" && url.pathname === "/api/kept") return sendConditional(req, 200, keptSnapshot());
      // What the account has done with the app in the last 30 days: the paywall's header (the look, 12 November).
      if (req.method === "GET" && url.pathname === "/api/usage") return sendConditional(req, 200, { days: USAGE_DAYS, ...deps.store.usage(Date.now() - USAGE_DAYS * 86_400_000) });
      // Where a new thread can start (Drafts' picker for a prompt with no project yet), most recently active first.
      if (req.method === "GET" && url.pathname === "/api/places") {
        const places = (deps.adapter.actions.includes("start_work") ? spokenPlaces(deps.adapter.places?.() ?? []) : [])
          .filter((p) => (deps.adapter.actionsFor?.(p.id) ?? deps.adapter.actions).includes("start_work"))
          .sort((a, b) => (b.activeAt ?? "").localeCompare(a.activeAt ?? ""));
        // Each with its project, machine and coding app, for Settings → New threads' lists; and every coding model they
        // offer, once per name and provider, under its heading, for its Coding model (a name and provider: each place's
        // own list is matched when a thread starts, thread-models.ts).
        return sendConditional(req, 200, { places: places.map((p) => ({ id: p.id, name: p.name, activeAt: p.activeAt, ...placeParts(p) })), codingModels: codingModels(places) });
      }
      if (req.method === "POST" && url.pathname === "/api/kept/send") {
        const body = await readJson(req);
        const items: unknown[] | null = Array.isArray(body.items) ? body.items : null;
        if (!items?.length || items.length > SEND_ALL_MAX) return send(400, { error: `items must list 1 to ${SEND_ALL_MAX} kept replies` });
        // One after another, each a reply tap of its own: one that doesn't go through doesn't stop the rest.
        const results = [];
        let sent = 0;
        for (const item of items) {
          const one: any = item && typeof item === "object" ? item : {};
          let status: number;
          let answer: any;
          try {
            const res = await sendKept(one, () => sent++);
            status = res.status;
            answer = await res.json();
          } catch (e) {
            deps.log(`kept ${String(one.keptId)}: sending it failed (${describe(e)})`);
            [status, answer] = [502, { error: "Couldn't tell whether that went through. Check the thread before sending it again." }];
          }
          results.push({
            keptId: typeof one.keptId === "string" ? one.keptId : null, ok: status === 200, state: status === 200 ? answer.state : status === 502 ? "unknown" : "unsent",
            ...(answer.result ? { result: answer.result } : {}), ...(answer.error ? { error: answer.error } : {}),
          });
        }
        if (sent) deps.analytics?.track("reply_kept", { action: "sent", count: sent });
        return send(200, { results });
      }
      const keptOne = url.pathname.match(/^\/api\/kept\/([\w-]{1,64})$/);
      if (keptOne && req.method === "PUT") {
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return send(400, { error: "Write a reply first." });
        if (text.length > DRAFT_MAX) return send(400, { error: "That reply is too long to send in one go." });
        if (sendingKept.has(keptOne[1])) return send(409, { error: "That reply is being sent right now." });
        if (!deps.store.editKept(keptOne[1], text)) {
          if (deps.store.keptReply(keptOne[1])?.questionId) return send(409, { error: FIXED_CHOICE });
          return send(404, { error: "That reply isn't kept any more: it was sent or discarded." });
        }
        deps.analytics?.track("reply_kept", { action: "edited", count: 1 });
        return send(200, { ok: true });
      }
      // Discarded; one that's gone already is too (a retry after a lost answer).
      if (keptOne && req.method === "DELETE") {
        if (sendingKept.has(keptOne[1])) return send(409, { error: "That reply is being sent right now." });
        if (deps.store.keptReply(keptOne[1])) deps.analytics?.track("reply_kept", { action: "deleted", count: 1 });
        deps.store.dropKept(keptOne[1]);
        return send(200, { ok: true });
      }
      // User tasks & notes ("To do"): account-scoped in SQLite so they work even when every computer is offline.
      const knownTodoProjects = (items: TodoItem[]) => todoProjects([
        ...namedItems(deps.briefing).map((n) => projectFromThread(n.item)),
        ...(deps.adapter.places?.() ?? []).map((p) => placeParts(p).project),
        ...items.map((it) => it.project),
      ]);
      if (req.method === "GET" && url.pathname === "/api/todos") {
        const now = Date.now();
        const convId = url.searchParams.get("conversationId");
        let changes: ReturnType<typeof deps.store.todoChangesForConversation> | undefined;
        if (convId !== null && convId !== "") {
          if (!CONVERSATION_ID.test(convId) || !deps.store.conversation(convId)) return send(404, { error: "No such conversation." });
          changes = deps.store.todoChangesForConversation(convId);
        }
        const items = deps.store.listTodos({ now });
        const deleted = deps.store.deletedTodos(now);
        const openTasks = items.filter((it) => it.kind === "task" && !it.done).length;
        const openNotes = items.filter((it) => it.kind === "note").length;
        const projects = knownTodoProjects(items);
        return send(200, { items, deleted, openTasks, openNotes, projects, serverTime: now, ...(changes !== undefined ? { changes } : {}) });
      }
      if (req.method === "POST" && url.pathname === "/api/todos") {
        const body = await readJson(req);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) return send(400, { error: "Write something first." });
        const requestId = typeof body.requestId === "string" && body.requestId.trim() ? body.requestId.trim() : null;
        if (body.requestId !== undefined && body.requestId !== null && (!requestId || !CONVERSATION_ID.test(requestId))) {
          return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
        }
        if (body.project !== undefined && body.project !== null && typeof body.project !== "string") {
          return send(400, { error: "project must be a string." });
        }
        let threadId: string | null = null;
        let threadName: string | null = typeof body.threadName === "string" && body.threadName.trim() ? body.threadName.trim() : null;
        let project: string | null = body.project !== undefined ? cleanTodoProject(body.project) : null;
        if (body.threadId !== undefined && body.threadId !== null && body.threadId !== "") {
          const tid = String(body.threadId);
          const found = namedItems(deps.briefing).find((n) => n.id === tid) ?? namedItems(deps.briefing, true).find((n) => n.id === tid);
          if (!found) return send(404, { error: "No such thread." });
          threadId = found.id;
          threadName = found.handle;
          if (body.project === undefined) project = projectFromThread(found.item);
        }
        const kind = body.kind === "note" ? "note" : "task";
        const note = typeof body.note === "string" ? body.note : null;
        const added = deps.store.addTodo({ title, note, kind, threadId, threadName, project }, { requestKey: requestId ? `todo:add:${requestId}` : null });
        if (!added) return send(400, { error: "Write something first." });
        return send(200, { item: added.item, change: added.change });
      }
      if (req.method === "POST" && url.pathname === "/api/todos/undo") {
        const body = await readJson(req);
        const changeId = typeof body.changeId === "string" ? body.changeId.trim() : "";
        if (!changeId) return send(400, { error: "changeId is required." });
        const requestId = typeof body.requestId === "string" && body.requestId.trim() ? body.requestId.trim() : null;
        if (body.requestId !== undefined && body.requestId !== null && (!requestId || !CONVERSATION_ID.test(requestId))) {
          return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
        }
        const undone = deps.store.undoTodoChange(changeId, { requestKey: requestId ? `todo:undo:${requestId}` : null });
        if (!undone) return send(404, { error: "That change can't be undone." });
        return send(200, { item: undone.item, change: undone.change });
      }
      const todoRestore = req.method === "POST" && url.pathname.match(/^\/api\/todos\/([\w-]{1,64})\/restore$/);
      if (todoRestore) {
        const restored = deps.store.restoreTodo(todoRestore[1]);
        if (!restored) return send(404, { error: "That item isn't there any more." });
        return send(200, { item: restored.item, change: restored.change });
      }
      const todoOne = url.pathname.match(/^\/api\/todos\/([\w-]{1,64})$/);
      if (todoOne && req.method === "PUT") {
        const body = await readJson(req);
        const requestId = typeof body.requestId === "string" && body.requestId.trim() ? body.requestId.trim() : null;
        if (body.requestId !== undefined && body.requestId !== null && (!requestId || !CONVERSATION_ID.test(requestId))) {
          return send(400, { error: "requestId must be 8 to 64 letters, digits, - or _" });
        }
        const patch: Parameters<typeof deps.store.updateTodo>[1] = {};
        if (body.title !== undefined) {
          const title = typeof body.title === "string" ? body.title.trim() : "";
          if (!title) return send(400, { error: "Title can't be empty." });
          patch.title = title;
        }
        if (body.note !== undefined) patch.note = typeof body.note === "string" ? body.note : null;
        if (body.kind !== undefined) {
          if (body.kind !== "task" && body.kind !== "note") return send(400, { error: "kind must be task or note." });
          patch.kind = body.kind;
        }
        if (body.done !== undefined) patch.done = Boolean(body.done);
        if (body.project !== undefined) {
          if (body.project !== null && typeof body.project !== "string") {
            return send(400, { error: "project must be a string." });
          }
          patch.project = cleanTodoProject(body.project);
        }
        if (body.threadId !== undefined) {
          if (body.threadId === null || body.threadId === "") {
            patch.threadId = null;
            patch.threadName = null;
          } else {
            const tid = String(body.threadId);
            const found = namedItems(deps.briefing).find((n) => n.id === tid) ?? namedItems(deps.briefing, true).find((n) => n.id === tid);
            if (!found) return send(404, { error: "No such thread." });
            patch.threadId = found.id;
            patch.threadName = found.handle;
            if (body.project === undefined) {
              const existing = deps.store.todo(todoOne[1]);
              const tp = projectFromThread(found.item);
              if (tp && !existing?.threadId && !existing?.project) patch.project = tp;
            }
          }
        }
        const revision = typeof body.revision === "number" && Number.isInteger(body.revision) ? body.revision : null;
        const updated = deps.store.updateTodo(todoOne[1], patch, { revision, requestKey: requestId ? `todo:put:${todoOne[1]}:${requestId}` : null });
        if (!updated) return send(404, { error: "That item isn't there any more." });
        if ("conflict" in updated) return send(409, { error: "That item changed elsewhere. Review the latest words.", item: updated.conflict });
        return send(200, { item: updated.item, change: updated.change });
      }
      if (todoOne && req.method === "DELETE") {
        const removed = deps.store.deleteTodo(todoOne[1]);
        if (!removed) return send(404, { error: "That item isn't there any more." });
        return send(200, { item: removed.item, change: removed.change });
      }
      // What happened, newest first: replies, calls and taps, in pages (timeline.ts).
      if (req.method === "GET" && url.pathname === "/api/timeline") {
        await lookHome();
        const q = timelineQuery(url);
        if ("error" in q) return send(400, q);
        const page = await timeline(deps, q);
        return page ? send(200, page) : send(404, { error: "no such thread" });
      }
      // Dictation outside a call (dictate-split.ts): where one goes, a long one split into threads, and those started or saved.
      if (req.method === "POST" && url.pathname === "/api/dictate/route") {
        const body = await readJson(req);
        const text = dictationOf(body.text);
        if (typeof text !== "string") return send(400, text);
        const now = Date.now();
        const acts = recentActs(now);
        return send(200, await routeDictation(dictateModels.route, text, routeThreads(acts), startable(), newThreadDefaultsOf(body.newThreadDefaults), deps.log, { now, latest: latestAct(acts) }));
      }
      if (req.method === "POST" && url.pathname === "/api/dictate/split") {
        const body = await readJson(req);
        const text = dictationOf(body.text);
        if (typeof text !== "string") return send(400, text);
        const conversationId = body.conversationId === undefined || body.conversationId === null ? null : String(body.conversationId);
        if (conversationId !== null && !(CONVERSATION_ID.test(conversationId) && deps.store.conversation(conversationId))) return send(404, { error: "No such conversation." });
        return send(200, { batch: shown(await makeBatch(text, newThreadDefaultsOf(body.newThreadDefaults), conversationId)) });
      }
      const batchOne = req.method === "GET" && url.pathname.match(/^\/api\/dictate\/batches\/([\w-]{8,64})$/);
      if (batchOne) {
        const b = deps.store.dictateBatch(batchOne[1]);
        return b ? send(200, { batch: shown(refreshed(b)) }) : send(404, { error: "That dictation isn't kept any more." });
      }
      const batchStart = req.method === "POST" && url.pathname.match(/^\/api\/dictate\/batches\/([\w-]{8,64})\/start$/);
      if (batchStart) return startBatch(batchStart[1], await readJson(req));
      const batchSave = req.method === "POST" && url.pathname.match(/^\/api\/dictate\/batches\/([\w-]{8,64})\/save$/);
      if (batchSave) {
        const r = saveBatch(batchSave[1], await readJson(req));
        return send(r.status, r.answer);
      }
      // The phone's edits to items still to decide (titles, prompts, where they go), kept before Back to the call.
      const batchEdit = req.method === "POST" && url.pathname.match(/^\/api\/dictate\/batches\/([\w-]{8,64})\/edit$/);
      if (batchEdit) {
        const r = editBatch(batchEdit[1], (await readJson(req)).overrides);
        return "batch" in r ? send(200, { batch: shown(r.batch) }) : send(r.status, { error: r.error });
      }
      // The live call as the phone shows it: its agenda, receipts and the change waiting for a yes. Receipts only new or
      // changed since `since`, an earlier answer's `next`. Optional `withUpdates=1|done` folds `/api/updates` into the
      // board response so the phone can stop its separate 3 s updates poll during a live call. Optional `wait=1..15`
      // long-polls while `If-None-Match` matches the current snapshot, returning immediately on any change (or 404 when
      // the call ends) and `304 Not Modified` on timeout.
      if (req.method === "GET" && url.pathname === "/api/calls/current") {
        if (!(starting ?? active?.view)) return send(404, { error: "No call is live." });
        // Where the phone is (stage 2b): car, locked, ear or screen; anything else (`unknown`: headphones, the ear not
        // told from the screen) not known from now on. None given (an older phone): as it was.
        const at = url.searchParams.get("at");
        if (at !== null) phoneAt = isAt(at) ? at : null;
        const since = url.searchParams.get("since");
        const withUpdates = url.searchParams.get("withUpdates");
        const waitS = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 15);
        const inm = req.headers.get("if-none-match");
        let cachedUpdates: { watching: string[]; replies: unknown[]; unavailable: string[]; scope?: string[] } | null = null;
        let updatesAt = 0;
        const buildCurrent = async () => {
          const view = starting ?? active?.view;
          if (!view) return null;
          const state = !starting && active ? active.session.liveState() : undefined;
          // `speaking`: Driver's voice is coming, whatever `state` says (a readback, "Okay." while it thinks): Quiet's cue.
          const speaking = !starting && active ? active.session.speaking() : undefined;
          const base = withModes(view.snapshot(since, state, speaking));
          if (withUpdates === "1" || withUpdates === "done") {
            const now = Date.now();
            const done = deps.proposals.recentlyDone();
            if (withUpdates === "1") {
              if (!cachedUpdates || now - updatesAt >= 2_500) {
                const wall = firewallOf(deps.store);
                cachedUpdates = { ...(await updates.snapshot()), ...(wall ? { scope: [...wall.scope] } : {}) };
                updatesAt = now;
              }
              const body = { ...base, updates: { ...cachedUpdates, done } };
              const etagInput = { ...base, updates: { ...cachedUpdates, done: done.map((d) => d.id) } };
              return { body, etag: etagOf(JSON.stringify(etagInput)) };
            }
            const body = { ...base, updates: { watching: [], replies: [], unavailable: [], done } };
            const etagInput = { ...base, updates: { done: done.map((d) => d.id) } };
            return { body, etag: etagOf(JSON.stringify(etagInput)) };
          }
          return { body: base, etag: etagOf(JSON.stringify(base)) };
        };
        let snap = await buildCurrent();
        if (!snap) return send(404, { error: "No call is live." });
        if (waitS > 0 && inm && matchesEtag(inm, snap.etag)) {
          const deadline = Date.now() + waitS * 1000;
          while (Date.now() < deadline && !req.signal?.aborted) {
            const step = Math.min(250, Math.max(25, deadline - Date.now()));
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, step);
              req.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
            });
            if (req.signal?.aborted) break;
            snap = await buildCurrent();
            if (!snap) return send(404, { error: "No call is live." });
            if (!matchesEtag(inm, snap.etag)) break;
          }
        }
        if (matchesEtag(inm, snap.etag)) {
          return new Response(null, { status: 304, headers: { etag: snap.etag, "cache-control": "private, no-cache", vary: "accept-encoding" } });
        }
        return new Response(JSON.stringify(snap.body), { status: 200, headers: { "content-type": "application/json", etag: snap.etag, "cache-control": "private, no-cache", vary: "accept-encoding" } });
      }
      // Where the user is in the modes, and Settings → Calls: In a rundown, let through, and In a mode, news from (modes.ts).
      const modesSettings = () => ({ modes: modesNow(deps.store).view, letThrough: accountLetThrough(deps.store), scope: accountScope(deps.store) });
      if (req.method === "GET" && url.pathname === "/api/modes") return send(200, modesSettings());
      if (req.method === "PUT" && url.pathname === "/api/modes") {
        const body = await readJson(req);
        const l = body?.letThrough;
        const scope = body?.scope;
        if (l === undefined && scope === undefined) return send(400, { error: "letThrough or scope is needed" });
        if (l !== undefined && l !== "nothing" && l !== "questions" && l !== "problems") return send(400, { error: "letThrough is nothing, questions or problems" });
        if (scope !== undefined && !MODE_SCOPES.includes(scope)) return send(400, { error: "scope is thread, acted or rundown" });
        if (l !== undefined) deps.store.set(LET_THROUGH_KEY, l);
        if (scope !== undefined) deps.store.set(SCOPE_KEY, scope);
        return send(200, modesSettings());
      }
      // The phone's level sheet (Call mode): go back to a level of the modes, or leave them all. The live call is told.
      if (req.method === "POST" && url.pathname === "/api/modes") {
        const body = await readJson(req);
        const depth = body?.go === "exit" ? 0 : body?.go === "to" && Number.isInteger(body.depth) && body.depth >= 0 ? body.depth : null;
        if (depth === null) return send(400, { error: "go is to (with depth) or exit" });
        const r = popTo(loadModes(deps.store), depth, Date.now());
        if (r.left.length) {
          // A deck left with a commit under way: it's called off, its picks still staged.
          haltDeckCommits(deps.store, r.left, "They left the deck before it was confirmed, so this was called off.");
          saveModes(deps.store, { ...r.stack, parked: false });
          active?.session.modesTapped();
        }
        return send(200, { modes: modesNow(deps.store).view });
      }
      // The change waiting for the user's yes in the live call, answered with a tap: Send (confirm) or Don't (cancel).
      const answered = req.method === "POST" && url.pathname.match(/^\/api\/proposals\/([\w-]{1,64})\/(confirm|cancel)$/);
      if (answered) return tappedAnswer(await readJson(req), answered[1], answered[2] as "confirm" | "cancel");
      // Face ID asked on the phone's screen for the change waiting in the live call didn't see the user (stage 2b).
      const unseen = req.method === "POST" && url.pathname.match(/^\/api\/proposals\/([\w-]{1,64})\/unseen$/);
      if (unseen) return unseenAnswer(unseen[1]);
      // "Approve to send", answered from its notification (stage 2b): Approve or Don't send.
      const approval = req.method === "POST" && url.pathname.match(/^\/api\/approvals\/([\w-]{1,64})$/);
      if (approval) return approvalAnswer(await readJson(req), approval[1]);
      // The account, on a brain without accounts (Lattice): no meter, so no credits. The cloud answers this itself.
      if (req.method === "GET" && url.pathname === "/api/account") {
        const machines = deps.adapter.connectionStatus?.() ?? [{ name: deps.adapter.name, connected: deps.adapter.connected() }];
        // `engine`: this brain runs the engine (every account, since stage 3.3's levels), so the phone shows Notifications,
        // Privacy's rows and Watching; `callMeBack`, whether it can ring the phone (Lattice has no push key) and the day's.
        // `answerFromNotification`: the level answers from a notification (Fable's 4-K: Settings → Notifications → Quick
        // replies is greyed without it).
        return sendConditional(req, 200, { userId: "lattice", mode: "lattice", credits: null, allowance: null, machines, staleAfterDays: staleAfterDays(own), privacy: privacyOf(own), followNew: followNewOf(own).choice, engine: !!deps.engine, ...(deps.engine ? { callMeBack: deps.engine.callMeBack(), answerFromNotification: deps.engine.limits().answerFromNotification, ...deps.engine.accountRules() } : {}), board: !!deps.boards?.shows(), commandsWait: deps.adapter.holdsCommands?.(), rev: brainRev });
      }
      // Local cues during a call use this read-only path, with no GPT-Live events or classification work.
      if (req.method === "GET" && url.pathname === "/api/updates") {
        // `done`: changes carried out in the last 30 s, so the phone plays its tone once for each, and only for those.
        // `scope`: while a mode is open (modes.ts), the only threads whose replies get the phone's tone; the rest are held.
        const wall = firewallOf(deps.store);
        const snap = await updates.snapshot();
        const done = deps.proposals.recentlyDone();
        const body = { ...snap, done, ...(wall ? { scope: [...wall.scope] } : {}) };
        const etagInput = { ...snap, done: done.map((d) => d.id), ...(wall ? { scope: [...wall.scope] } : {}) };
        return sendConditional(req, 200, body, etagInput);
      }
      // The replies new to the user: each thread's latest, until it's read out in full or opened in T3.
      if (req.method === "GET" && url.pathname === "/api/inbox") {
        look();
        await deps.briefing.woken(WOKEN_MS);
        void syncVisits(deps);
        return send(200, { replies: await newReplies(deps) });
      }
      // The player checks one open thread, starred or not. Unlike opening its page, browsing the index and checking
      // for arrivals never acknowledges news, prepares speech or returns the words. Polls share the watcher's cache.
      if (req.method === "GET" && url.pathname === "/api/reading-replies") {
        const thread = namedItems(deps.briefing).find((n) => n.id === url.searchParams.get("id"));
        if (!thread) return send(404, { error: "no such open thread" });
        const latest = url.searchParams.get("latest") === "1";
        const live = latest ? (await updates.replies([thread.id]))[0] : null;
        const refs = latest
          ? live && (live.item.status !== "running" || live.item.pendingQuestion) ? [live.reply] : []
          : await deps.adapter.replies?.(thread.id) ?? [];
        const read = deps.store.reads().get(thread.id);
        const visited = (live?.item ?? thread.item).visitedAt;
        return sendConditional(req, 200, { replies: refs.map((r) => ({
          messageId: r.messageId, finishedAt: r.at, unread: isNew(r, read, visited),
        })) });
      }
      // A thread's replies, newest first, to pick an earlier one to hear (and any linked documents on the latest reply).
      if (req.method === "GET" && url.pathname === "/api/replies") {
        const thread = namedItems(deps.briefing).find((n) => n.id === url.searchParams.get("id"));
        if (!thread) return send(404, { error: "no such open thread" });
        // Its replies that are news as the list is asked for: one coming while it's fetched isn't in what's shown.
        const news = deps.engine?.untoldReplies(thread.id) ?? [];
        // For its reading (below): as it is by the time the replies are in, never waited for.
        let live: WorkItem[] | undefined;
        const asked = url.searchParams.get("reading") === "written";
        if (asked) deps.adapter.list().then((l) => (live = l), () => {});
        const [past, rep] = await Promise.all([deps.adapter.replies?.(thread.id) ?? [], deps.adapter.report(thread.id).catch(() => null)]);
        const replies = shownReplies(past);
        // The app opened on the thread: the replies it shows were seen (a followed reply leaves following's batch).
        deps.engine?.opened(thread.id, news, replies[0]?.finishedAt ?? null);
        // The latest reply's reading, for a phone to show before `POST /api/readings` answers with it.
        const reading = asked ? await readingInHand(deps, thread.id, past, rep, live, url.searchParams.get("skipCode") === "true").catch((e) => (deps.log(`reading: couldn't make ${thread.id}'s with its replies (${describe(e)})`), null)) : null;
        // A phone that shows the reading's paragraphs can do without the text of the replies before it.
        const listed = url.searchParams.get("text") === "latest" ? replies.map(({ text, ...r }) => (r.latest ? { ...r, text } : r)) : replies;
        // The reading first, beside the latest reply's text: compressed, words sent twice cost next to nothing only within
        // 32 kB of each other, and the replies before it can be far longer.
        return send(200, { ...(reading ? { reading } : {}), replies: listed, ...(rep?.docs?.length ? { docs: rep.docs } : {}) });
      }
      if (req.method === "GET" && url.pathname === "/api/voices") {
        const settings = current();
        // The voices the account's engine has: the replacement lacks fable, nova and onyx (it reads them in marin), so
        // they aren't offered; a phone that saved one keeps it, and hears marin.
        const reading = settings.readingEngine === REALTIME_READER ? REALTIME_READING_VOICES : READING_VOICES;
        // Read in two voices, one of each sex, the names in between sound the same: the phone offers Female and Male. The
        // list stays for phones from before (25 December). A sex for every voice a phone may have saved, not only those listed.
        const two = await deps.speech?.twoVoices();
        return send(200, { conversation: CONVERSATION_VOICES, reading, conversationDefault: settings.voice, readingDefault: "marin", sample: settings.sampleText, ...(two ? { readingSexes: readingSexes(READING_VOICES) } : {}) });
      }
      // A reading voice saying the same few words as every other (Ops' `sampleText`), to hear it before choosing it.
      // Free (contracts §4).
      if (req.method === "GET" && url.pathname === "/api/voices/sample") {
        const voice = url.searchParams.get("voice") ?? "";
        if (!(READING_VOICES as readonly string[]).includes(voice)) return send(400, { error: "unknown voice" });
        const samples = deps.samples ?? deps.speech;
        if (!samples) return send(503, { error: "speech isn't set up on this brain" });
        const audio = await samples.audio(current().sampleText, voice).catch((e) => speechFailure(e, deps.log, true));
        if (audio instanceof Response) return audio;
        return new Response(new Uint8Array(audio), { status: 200, headers: { "content-type": "audio/aac", "content-length": String(audio.length), "cache-control": "private, max-age=86400" } });
      }
      // Replies to read out in full: the given threads' latest, or every reply new to the user, as spoken segments.
      // With `announce` (several read in a row: "Read new replies"), each starts with whose reply it is.
      if (req.method === "POST" && url.pathname === "/api/readings") {
        const body = await readJson(req);
        const ids = typeof body.ids === "string" && body.ids.trim() ? body.ids.split(",").map((s: string) => s.trim()).filter(Boolean) : null;
        const style = styleOf(body, body.style, fastAllowed());
        // Consume any ready Walkie-Talkie loop wait for `itemId` once the phone begins reading its reply aloud.
        const markLoopWaitTold = (itemId: string) => {
          for (const w of deps.waits.all()) {
            if (w.ready && w.mode?.loop && w.replies.some((r) => r.itemId === itemId)) deps.waits.told(w.conversationId, w);
          }
        };
        // A briefing (stage 4; Fable's 4-I): one made ahead (a notification's Hear it, fetched `ahead` in the background
        // too), one a call made to read in full, or the latest (Hear my briefing), one reading per thread.
        if (typeof body.messageId === "string" && ids?.length === 1 && ids[0] === BRIEFING_ITEM) {
          const ahead = body.ahead === true || body.ahead === "true";
          const readings = await briefingReadings(deps, body.messageId, { ahead, skipCode: style.skipCode, fast: style.fast });
          if (readings?.length === 1) markLoopWaitTold(readings[0]!.itemId);
          return readings ? send(200, { readings }) : send(404, { error: "That briefing isn't kept any more." });
        }
        // One thread's linked document, asked for directly by `docId`.
        if (typeof body.docId === "string" && ids?.length === 1) {
          if (!namedItems(deps.briefing).some((n) => n.id === ids[0])) return send(404, { error: "no such open thread" });
          const reading = await prepareDocument(deps, ids[0], body.docId, style);
          return reading ? send(200, { readings: [reading] }) : send(404, { error: "no such document" });
        }
        // One thread's particular reply (or a `doc:<docId>` handoff from `read_aloud`).
        if (typeof body.messageId === "string" && ids?.length === 1) {
          if (!namedItems(deps.briefing).some((n) => n.id === ids[0])) return send(404, { error: "no such open thread" });
          const list = await prepareReplies(deps, ids[0], body.messageId, style);
          if (!list.length) return send(404, { error: docIdOf(body.messageId) ? "no such document" : "no such reply" });
          if (body.ahead !== true && body.ahead !== "true") markLoopWaitTold(ids[0]);
          if (style.documents === "after" && !docIdOf(body.messageId)) {
            const primary = list.at(-1)?.docs?.find((d) => d.offer === "primary");
            if (primary) {
              const docReading = await prepareDocument(deps, ids[0], primary.id, style);
              if (docReading) list.push(docReading);
            }
          }
          return send(200, { readings: list });
        }
        const announce = body.announce === true || body.announce === "true";
        await deps.briefing.woken(WOKEN_MS);
        const prepared = await prepare(deps, ids, announce ? { ...style, announce } : style);
        if (style.documents !== "after") return send(200, { readings: prepared });
        const withDocs = [];
        for (const r of prepared) {
          withDocs.push(r);
          const primary = r.docs?.find((d) => d.offer === "primary");
          if (primary) {
            const docReading = await prepareDocument(deps, r.itemId, primary.id, style);
            if (docReading) withDocs.push(docReading);
          }
        }
        return send(200, { readings: withDocs });
      }
      // The user's own words to read back in the reading voice (a dictated reply, before it's sent): kept as a reading,
      // one segment per part the phone plays, so its audio is any reading's (below), metered and kept the same way.
      // The same words make the same reading, so hearing them again costs nothing.
      if (req.method === "POST" && url.pathname === "/api/readings/text") {
        const body = await readJson(req);
        const parts: unknown = body.segments;
        if (!Array.isArray(parts) || !parts.length || parts.length > 200 || !parts.every((p) => typeof p === "string" && p.trim() && p.length <= 2000)
          || (parts as string[]).join("").length > DRAFT_MAX) {
          return send(400, { error: "segments: 1–200 non-empty strings, within a reply's length" });
        }
        const segments = (parts as string[]).map((text, paragraph) => ({ text: text.trim(), paragraph }));
        const id = createHash("sha256").update(JSON.stringify(["text", segments])).digest("hex").slice(0, 24);
        deps.store.putReading(id, "", "", JSON.stringify({ text: true }), segments);
        return send(200, { reading: { id, segments } });
      }
      // The briefing, on demand: an intro, then a part for each thread a call would cover, as a reading whose segments
      // carry their thread's id; the same cards give the same reading. Its audio is any reading's (below).
      if (req.method === "POST" && url.pathname === "/api/briefing") {
        look();
        const body = await readJson(req);
        await deps.briefing.woken(WOKEN_MS);
        const hour = Number.isInteger(body.hour) && body.hour >= 0 && body.hour <= 23 ? body.hour : undefined;
        return send(200, await prepareBriefing(deps, { fast: fastOf(body, fastAllowed()).readings, skipCode: body.skipCode !== false && body.skipCode !== "false", hour }));
      }
      const segmentAudio = req.method === "GET" && url.pathname.match(/^\/api\/readings\/([0-9a-f]{24})\/(\d{1,4})$/);
      if (segmentAudio) {
        const text = deps.store.readingSegments(segmentAudio[1])?.[Number(segmentAudio[2])]?.text;
        if (text === undefined) return send(404, { error: "no such reading or segment" });
        const voice = url.searchParams.get("voice") ?? "marin";
        if (!(READING_VOICES as readonly string[]).includes(voice)) return send(400, { error: "unknown voice" });
        if (!deps.speech) return send(503, { error: "speech isn't set up on this brain" });
        const audio = await deps.speech.audio(text, voice).catch((e) => speechFailure(e, deps.log));
        if (audio instanceof Response) return audio;
        // The minutes making it used, once (made ahead, or for this request), so a call's playback can count them.
        const used = deps.speech.charge(text, voice);
        return new Response(new Uint8Array(audio), {
          status: 200,
          headers: { "content-type": "audio/aac", "content-length": String(audio.length), "cache-control": used ? "private, no-store" : "private, max-age=604800, immutable", ...(used ? { "x-driver-used-seconds": String(used) } : {}) },
        });
      }
      // The reader played or answered `messageId`. A reader with individual replies can finish an earlier one.
      if (req.method === "POST" && url.pathname === "/api/read") {
        const body = await readJson(req);
        if (typeof body.id !== "string" || typeof body.messageId !== "string") return send(400, { error: "id and messageId required" });
        // A thread's part of the briefing (`messageId` the briefing's id): its summary is heard, nothing is read.
        if (body.briefing === true) {
          const r = briefingHeard(deps.store, body.id, body.messageId);
          return send("error" in r ? 404 : 200, r);
        }
        // Finishing a linked document never marks the thread's reply read.
        if (docIdOf(body.messageId)) return send(200, { ok: true, skipped: true });
        // Walkie-Talkie's Point by Point reading of a reply whose message id wasn't known (`loop-<readyAt>`, `/api/wait`):
        // there's no reply of that id to mark read.
        if (body.messageId.startsWith("loop-")) return send(200, { ok: true, skipped: true });
        replyWalkHeard(deps.store, body.id, body.messageId);
        const conversationId = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : null;
        if (body.through === true) {
          const taken = await markThrough(deps, body.id, [body.messageId], conversationId);
          return taken ? send(200, { ok: true }) : send(409, { error: "no such reply to mark read" });
        }
        const r = await markRead(deps, body.id, body.messageId, conversationId);
        return send("error" in r ? 409 : 200, r);
      }
      // A report the user wrote in the app (Settings → Help → Report a problem), sent after the phone's whole log: a flag
      // like a call's, with their latest conversation and that log, for Ops' Flags and the flag watch (Google Play's
      // in-app reporting of what an AI said). Ops is told only where it is, never the words.
      if (req.method === "POST" && url.pathname === "/api/diagnostics/report") {
        if (!deps.flags) return send(503, { error: "this brain keeps no reports" });
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text || text.length > REPORT_MAX) return send(400, { error: `text required, ${REPORT_MAX} characters at most` });
        // Each is a file here and a row in the one Ops object every account reports to, so one account can't bury
        // everyone else's: a few a day (FAB-ISO-1).
        const day = new Date().toISOString().slice(0, 10);
        const today = (() => {
          try {
            const c = JSON.parse(deps.store.get(REPORTS_KEY) ?? "null");
            return c?.day === day && Number.isInteger(c.n) ? (c.n as number) : 0;
          } catch {
            return 0;
          }
        })();
        if (today >= REPORTS_PER_DAY) return send(429, { error: "You've sent a lot of reports today. Send this one tomorrow." });
        const run = typeof body.log === "string" && CONVERSATION_ID.test(body.log) ? body.log : null;
        const sent = run && (await deps.files?.list("phone-logs").catch(() => []))?.some((l) => l.path === `phone-logs/${run}.log`);
        const at = Date.now();
        const path = await deps.flags.write({
          conversationId: deps.store.lastConversation(0) ?? "", sessionId: REPORT_SESSION, at, said: text, app: true,
          brainRev, phoneBuild: phoneBuildOf(headed(req)), ...(sent ? { phoneLog: `phone-logs/${run}.log` } : {}),
        });
        if (!path) return send(500, { error: "couldn't keep the report" });
        deps.store.set(REPORTS_KEY, JSON.stringify({ day, n: today + 1 }));
        deps.log(`report from the app: ${path}`);
        report({ kind: "flagged", sessionId: REPORT_SESSION, at, file: path });
        return send(200, { ok: true });
      }
      // The phone sends logs as it goes, so nobody has to copy them off it: the reading test's (milestone 3, step 0), and
      // its own.
      const logDir = req.method === "POST" && LOG_DIRS[url.pathname];
      if (logDir) {
        if (!deps.files) return send(503, { error: "this brain keeps no logs" });
        const body = await readJson(req);
        const from = Number(body.from);
        if (typeof body.run !== "string" || !CONVERSATION_ID.test(body.run) || !Number.isInteger(from) || from < 0 || typeof body.text !== "string") {
          return send(400, { error: "run, from and text required" });
        }
        return send(200, { lines: await appendTestLog(deps.files, `${logDir}/${body.run}.log`, from, body.text) });
      }
      if (req.method === "POST" && url.pathname === "/api/reports") {
        if (!deps.flags) return send(503, { error: "this brain keeps no reports" });
        const body = await readJson(req);
        const requestId = typeof body.requestId === "string" ? body.requestId : "";
        if (!REPORT_ID.test(requestId)) return send(400, { error: "requestId required" });
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text || text.length > REPORT_TEXT_MAX) return send(400, { error: `text required (at most ${REPORT_TEXT_MAX} characters)` });
        const rawSource = body.source === undefined || body.source === null ? "settings_help" : body.source;
        if (typeof rawSource !== "string" || !(REPORT_SOURCES as readonly string[]).includes(rawSource)) {
          return send(400, { error: "invalid source" });
        }
        const source = rawSource as ReportSource;
        const conversationId = body.conversationId === undefined || body.conversationId === null || body.conversationId === ""
          ? null
          : typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : false;
        if (conversationId === false) return send(400, { error: "invalid conversationId" });
        const logRun = body.logRun === undefined || body.logRun === null || body.logRun === ""
          ? null
          : typeof body.logRun === "string" && CONVERSATION_ID.test(body.logRun) ? body.logRun : false;
        if (logRun === false) return send(400, { error: "invalid logRun" });
        if (conversationId && !deps.store.conversation(conversationId) && !deps.store.sessionsOf(conversationId).length) {
          return send(404, { error: "no such conversation", code: "not_found" });
        }
        const same = (kept: { text?: string; source?: string; conversationId?: string | null }) =>
          kept.text === text && kept.source === source && (kept.conversationId ?? null) === conversationId;
        const storedRaw = deps.store.get(`report:req:${requestId}`);
        if (storedRaw) {
          const kept = JSON.parse(storedRaw);
          if (!same(kept)) return send(409, { error: "This request id was already used for another report.", code: "refused" });
          return send(200, { ok: true, id: requestId, file: kept.file, logAttached: kept.logAttached });
        }
        const inflight = reporting.get(requestId);
        if (inflight) {
          if (!same(inflight)) return send(409, { error: "This request id was already used for another report.", code: "refused" });
          const r = await inflight.promise;
          return send(r.status, r.body);
        }
        // Reserve the daily quota slot synchronously BEFORE awaiting storage so concurrent requests cannot race the cap.
        const at = Date.now();
        const dayKey = `report:day:${new Date(at).toISOString().slice(0, 10)}`;
        const storedCount = Number(deps.store.get(dayKey) ?? "0") || 0;
        const reserved = reportReservedByDay.get(dayKey) ?? 0;
        if (storedCount + reserved >= REPORTS_PER_DAY) {
          return send(429, { error: "You've sent today's reports. Try again tomorrow, or contact support.", code: "rate_limited" });
        }
        reportReservedByDay.set(dayKey, reserved + 1);
        const promise = (async () => {
          try {
            const saved = await deps.flags!.report({
              id: requestId, at, text, source, conversationId, logRun,
              brainRev, phoneBuild: phoneBuildOf(headed(req)), configVersion: current().version ?? null,
            });
            if (!saved) return { status: 500, body: { error: "Couldn't save your report. Try again." } };
            const fileNameOnly = saved.file.split("/").pop() ?? null;
            deps.store.set(`report:req:${requestId}`, JSON.stringify({ file: fileNameOnly, logAttached: saved.logAttached, text, source, conversationId }));
            const latestCount = Number(deps.store.get(dayKey) ?? "0") || 0;
            deps.store.set(dayKey, String(latestCount + 1));
            report({ kind: "flagged", sessionId: saved.sessionId, at, file: saved.file });
            deps.analytics?.track("debug_flagged", { flag: fileNameOnly, recording: null, after_fact: true });
            return { status: 200, body: { ok: true, id: requestId, file: fileNameOnly, logAttached: saved.logAttached } };
          } finally {
            const cur = (reportReservedByDay.get(dayKey) ?? 1) - 1;
            if (cur <= 0) reportReservedByDay.delete(dayKey); else reportReservedByDay.set(dayKey, cur);
          }
        })();
        reporting.set(requestId, { text, source, conversationId, promise });
        try {
          const r = await promise;
          return send(r.status, r.body);
        } finally {
          reporting.delete(requestId);
        }
      }
      if (req.method === "GET" && url.pathname === "/api/conversations") {
        // The latest drives, newest first, each with what Driver did in it (drives.ts), for the top of History.
        const names = new Map([...namedItems(deps.briefing, true), ...namedItems(deps.briefing)].map((n) => [n.id, n.handle]));
        const drives = recentDrives(deps.store).slice(-5).reverse()
          .map((d) => ({ start: d.start, end: d.end, summary: summaryText(summarize(deps.store, d, names)) }));
        return send(200, { conversations: deps.store.conversations(50), drives });
      }
      const one = req.method === "GET" && url.pathname.match(/^\/api\/conversations\/([\w-]{1,64})$/);
      if (one) {
        const id = one[1];
        const c = deps.store.conversation(id);
        if (!c) return send(404, { error: "no such conversation" });
        const summaryOnly = url.searchParams.get("summary") === "1";
        const entries = summaryOnly ? [] : [
          ...deps.store.turns(id).map((t) => ({ kind: t.role === "user" ? "you" : "driver", text: t.text, at: t.at })),
          ...deps.store
            .proposalsFor(id)
            .filter((p) => SHOWN.has(p.state))
            .map((p) => ({ kind: "change", text: p.readback, result: p.result, state: p.state, at: deps.store.carriedOutAt(p.id) ?? p.createdAt })),
        ].sort((a, b) => a.at - b.at);
        // The call as the phone showed it when it ended: its agenda and receipts (null for calls before 7 November).
        const record = deps.store.callView<CallRecord>(id);
        return sendConditional(req, 200, { id, ...c, entries, agenda: record?.agenda ?? null, receipts: record?.receipts ?? null });
      }
      // The minutes a call used, as the phone showed them when it ended: the Timeline shows the same number.
      const used = req.method === "PUT" && url.pathname.match(/^\/api\/conversations\/([\w-]{1,64})\/used$/);
      if (used) {
        const body = await readJson(req);
        if (typeof body.call !== "string" || !/^[\w-]{1,64}$/.test(body.call) || !Number.isInteger(body.seconds) || body.seconds < 0 || body.seconds > 86_400) {
          return send(400, { error: "call (an id) and seconds (0 to 86,400) required" });
        }
        if (!deps.store.conversation(used[1])) return send(404, { error: "no such conversation" });
        deps.store.setCallUsed(used[1], body.call, body.seconds);
        return send(200, { usedSeconds: deps.store.usedSeconds().get(used[1]) ?? 0 });
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        await lookHome(url);
        const live = await deps.adapter.list().catch(() => undefined);
        const view = deps.briefing.view(live);
        const slim = url.searchParams.get("slim") === "1";
        if (slim) {
          const rest = slimState(view, undefined, live);
          return sendConditional(req, 200, { updatedAt: view.updatedAt, ...rest }, rest);
        }
        const rest = {
          readFailures: view.readFailures,
          opener: view.opener,
          cards: view.cards.map(({ itemId, handle, title, group, state, summary, ask, answers, suggested, status, unread, unheard }) => ({ itemId, handle, title, group, state, summary, ask, answers: answers ?? [], suggested, status, unread, unheard })),
          unread: view.cards.filter((c) => c.unread).length,
          clutter: { total: view.clutterTotal, groups: view.clutter.map(({ parent, group, count }) => ({ parent, group, count })) },
          snoozed: view.snoozed,
          proposals: deps.store.recentProposals(10).map(({ id, action, targets, readback, state, result, createdAt }) => ({
            id, action, targets: targets.length > 5 ? `${targets.length} threads` : targets.map((t) => t.handle), readback, state, result, createdAt,
          })),
          // Memory was taken out (9 December); an older iPhone can't read the state without it.
          memory: [],
          following: threadRows().filter((t) => t.starred),
          machines: machines(),
          activeSession: active?.id ?? null,
          // Sessions whose hang-up failed and that OpenAI hasn't confirmed over: they may still be billing.
          billingAlert: deps.hangups.alert(),
          // How much of the last week's answering was in Fast mode, for Settings → Fast mode.
          fastUsage: { days: 7, ...deps.store.answersSince(Date.now() - 7 * 86_400_000) },
          // Which brain is answering, so the phone can show what's actually running.
          version: { rev: brainRev },
        };
        return sendConditional(req, 200, { updatedAt: view.updatedAt, ...rest }, rest);
      }
      return send(404, { error: "not found" });
    }
  }

  return {
    handle,
    reattach,
    // Another world's call is starting, or this one is closing (a mode switched, the world closed): a session still
    // being made here counts as stopped too (`stops`), so it's hung up as soon as it exists, never a second live call.
    closeActive: () => {
      closeStaged();
      stops++;
      active?.session.close({ kind: "replaced" });
    },
    forgetComputer: (deviceId) => void signalRouter.forget(deviceId).catch((e) => deps.log(`signals: a removed computer's (${describe(e)})`)),
    closeDevice: (deviceId) => {
      if (attaching?.deviceId === deviceId) deps.hangups.close(attaching.sessionId);
      if (stagedSession?.deviceId === deviceId) closeStaged();
      if (active?.deviceId === deviceId) {
        active.session.close({ kind: "ended_by_staff" });
        deps.proposals.revokeCall(active.conversationId);
      }
    },
    // A watch made by hand opens a conversation of its own (`watch-…`) with nothing said in it yet: answering its call
    // carries on this world too (a demo's, stage 5), not a fresh one.
    knows: (id) => deps.store.conversation(id) !== null || deps.waits.get(id) !== null,
    busy: () => activeStarts > 0 || !!active,
    canEvict: () => !activeStarts && !starting && !stagedSession && !closingStages.size && !sessions.size,
    heartbeat: () => (active ? { sessionId: active.id, ...active.session.stats() } : null),
    closeSession: (id, reason) => {
      if (stagedSession?.sessionId === id) {
        closeStaged(id);
        return "ended";
      }
      if (active?.id !== id) return "not_current";
      active.session.close({ kind: reason ?? "ended_by_staff" });
      return "ended";
    },
    close: async () => {
      closeStaged();
      stops++;
      active?.session.close({ kind: "shutdown" });
      stopSignals?.();
      await Promise.all([...[...sessions].map((s) => s.done), ...closingStages]);
    },
  };
}

/**
 * Whether a request is for demo mode: every request, on a brain that only demos (`DRIVER_DEMO=only`), or one the phone
 * sends with `x-driver-mode: demo` (Settings → Demo mode). An account's mode will decide this once there are accounts.
 */
export const wantsDemo = (cfg: Pick<Config, "demo">, req: Pick<Headed, "headers">) =>
  cfg.demo === "only" || String(req.headers["x-driver-mode"] ?? "") === "demo";

/**
 * The HTTP server: health, the desk page, the access checks, then each `/api/` request to its world. Without `demo`
 * (or with `DRIVER_DEMO=off`) that's always the real brain's; with it, a demo request goes to the current demo world.
 * A demo session that doesn't carry on a conversation of the current world (a fresh Start, the first in demo mode, or
 * any after a reset) gets a fresh world: every demo starts from the same workspace, and an old one's runs stop. While
 * the current one has a watch open or a call to make (`awaited`), a fresh Start joins it instead, as a new conversation
 * there, so the watch isn't thrown away (the second review of stage 5: make a watch, then try a call).
 */
/** A world with a watch open, or a call still to make (stage 5): starting a demo afresh would throw them away. */
export const awaited = (d: Pick<ServerDeps, "waits" | "ringer">) =>
  d.waits.all().some((w) => !w.ready || d.waits.early(w)) || (d.ringer?.due() ?? null) !== null;

export function createBrain(cfg: Config, deps: ServerDeps, demo?: DemoWorlds) {
  const creates = { count: 0, puttingUp: 0 };
  const real = api(cfg, deps, creates);
  let world: { api: Api; deps: Awaited<ReturnType<DemoWorlds>> } | null = null;
  let making: Promise<unknown> = Promise.resolve();
  /** The current demo world, or (`fresh`) a new one in its place. Made one at a time. */
  const demoWorld = (fresh: boolean): Promise<Api> => {
    const next = making.then(async () => {
      if (world && !fresh) return world.api;
      const old = world;
      const made = await demo!();
      world = { api: api(cfg, made, creates, deps.store), deps: made };
      if (old) void old.api.close().then(() => old.deps.close()).catch((e) => deps.log(`demo: closing the last demo failed: ${describe(e)}`));
      deps.log(old ? "demo: a fresh demo" : "demo: the first demo");
      return world.api;
    });
    making = next.catch(() => {});
    return next;
  };

  function closeDevice(deviceId: string) {
    real.closeDevice(deviceId);
    world?.api.closeDevice(deviceId);
  }

  /** Every request: through `node:http` on Lattice (`startServer`), from the Worker in the cloud. */
  async function handle(req: Request, requestContext?: RequestContext): Promise<Response> {
    const timing = { ...requestContext, arrival: performance.now() };
    const url = new URL(req.url);
    const h = headed(req);
    try {
      // Unauthenticated connection health, without thread content or credentials.
      if (req.method === "GET" && url.pathname === "/health") {
        const health = deps.briefing.health();
        const machines = deps.adapter.connectionStatus?.() ?? [{ name: deps.adapter.name, connected: deps.adapter.connected() }];
        return send(200, {
          ok: deps.adapter.connected(), machines, briefingCheckedAt: health.checkedAt, briefingStale: health.stale,
        });
      }
      if (!url.pathname.startsWith("/api/")) return send(404, { error: "not found" });
      if (!sameSite(h)) return send(403, { error: "cross-site request refused" });
      // In the cloud the Worker has already checked who's calling (contracts.md §1).
      if (!deps.authenticated) {
        if (proxiedWithoutCode(h, cfg.accessCode)) return send(403, { error: "set DRIVER_ACCESS_CODE to use the brain through a proxy" });
        if (!authorized(h, cfg.accessCode)) return send(401, { error: "access code required" });
      }
      // The account's consent, as the request arrives, before anything here waits (contracts §5). One place: here on
      // Lattice; a cloud brain's object has taken it already.
      deps.consent?.heard(h.headers["x-driver-analytics"]);
      // Settings → Privacy → Share usage analytics, said outright: only this shares again after an `off`. Its ticket is
      // taken now; reading the body waits, and a change meanwhile (any `off`, a later one of these) wins.
      if (req.method === "PUT" && url.pathname === "/api/analytics") {
        if (!deps.consent) return send(404, { error: "not found" });
        const ticket = deps.consent.next();
        const body = await readJson(req);
        if (typeof body.share !== "boolean") return send(400, { error: "share must be true or false" });
        deps.consent.set(body.share, ticket);
        return send(200, { ok: true, share: body.share });
      }
      // Who usage analytics are about (contracts §5): one person, demo or not.
      deps.analytics?.heard(h.headers["x-driver-analytics"], phoneBuildOf(h));
      // The user's vocabulary (vocabulary.ts), the settings that follow the account (preferences.ts) and their context
      // file (user-context.ts): theirs whether or not the phone is in demo mode, so always the real store.
      const worded = await vocabularyRoute(deps.store, req, url.pathname, () => readJson(req));
      if (worded) return send(worded.status, worded.body);
      const preferred = await preferencesRoute(deps.store, req, url.pathname, () => readJson(req));
      if (preferred) return send(preferred.status, preferred.body);
      const context = await contextRoute(deps.store, req, url.pathname, () => readJson(req));
      if (context) return send(context.status, context.body);
      // How long a question may wait on the user before its thread is stale (briefing.ts `aged`): the user's own setting,
      // demo mode or not, so always the real store. It shows at once in what the briefing gives.
      if (req.method === "PUT" && url.pathname === "/api/account/stale-after") {
        const days = staleAfterOf(await readJson(req).catch(() => null));
        if (days === undefined) return send(400, { error: "days must be a whole number from 1 to 365, or null" });
        setStaleAfterDays(deps.store, days);
        return send(200, { ok: true, staleAfterDays: days });
      }
      // Settings → Privacy (docs/launch/engine.md §2): thread names on the lock screen, and how 10 & 2 checks it's you
      // before sending. The account's own, demo mode or not, so always the real store.
      if (req.method === "PUT" && url.pathname === "/api/account/privacy") {
        const p = privacyFrom(await readJson(req).catch(() => null), privacyOf(deps.store));
        if (!p) return send(400, { error: "names must be true or false, and security none, unlocked or faceid" });
        setPrivacy(deps.store, p);
        // A board on the lock screen follows it from its next push (names hidden or shown, the buttons' level).
        void deps.boards?.update();
        return send(200, { ok: true, privacy: p });
      }
      // Your rules, Quiet for a while and the Focus filter (docs/launch/engine.md §11, 3.4): the account's own, demo
      // mode or not, so always the real engine.
      const ruled = await rulesRoute(deps.engine, req, url.pathname, () => readJson(req));
      if (ruled) return send(ruled.status, ruled.body);
      const skilled = await skillsRoute(deps.store, req, url.pathname, () => readJson(req));
      if (skilled) return send(skilled.status, skilled.body);
      // Settings → Notifications → Follow new threads (docs/launch/engine.md §11, 3.1): which new threads are followed.
      // The account's own, demo mode or not, so always the real store.
      if (req.method === "PUT" && url.pathname === "/api/account/follow-new") {
        const choice = followNewFrom(await readJson(req).catch(() => null));
        if (!choice) return send(400, { error: "choice must be never, started or every" });
        setFollowNew(deps.store, choice, Date.now());
        return send(200, { ok: true, followNew: choice });
      }

      const starting = req.method === "POST" && url.pathname === "/api/session";
      if (!demo || cfg.demo === "off" || !wantsDemo(cfg, h)) {
        if (starting && world) {
          const body = await readJson(req);
          if (stagedCallback(body) && world.api.busy()) return send(409, { error: CALL_IN_PROGRESS });
          world.api.closeActive();
          return await real.handle(req, url, timing, body);
        }
        return await real.handle(req, url, timing);
      }
      if (!starting) {
        const response = await (await demoWorld(false)).handle(req, url, timing);
        if (req.method === "POST" && url.pathname === "/api/session/answer" && response.ok) deps.boards?.forget();
        return response;
      }
      const body = await readJson(req);
      // Not a fresh demo either (Apple's reviewer is always in one): the test call opens no call.
      if (body.conversationId === TEST_RING.conversationId) return send(409, { error: TEST_CALL_ANSWERED });
      const given = typeof body.conversationId === "string" && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : null;
      const staged = stagedCallback(body);
      if (staged && (real.busy() || world?.api.busy())) return send(409, { error: CALL_IN_PROGRESS });
      const carriesOn = !!given && !!world?.api.knows(given);
      if (!carriesOn) {
        // A new conversation: whatever one the phone kept is another world's (or an older demo's).
        delete body.conversationId;
        if (!staged && body.mode !== "reading") body.mode = "new";
      }
      // A fresh demo, unless this one has a watch open or a call to make: then a new conversation in it.
      const target = await demoWorld(!staged && !carriesOn && !(world && awaited(world.deps)));
      if (staged && real.busy()) return send(409, { error: CALL_IN_PROGRESS });
      real.closeActive();
      return await target.handle(req, url, timing, body);
    } catch (e) {
      if (e instanceof DeviceRevoked && timing.device) {
        // The credential can also expire after the session starts, just before the phone gets its answer.
        closeDevice(timing.device.id);
        return send(401, { error: "Sign in again to make a call." });
      }
      deps.log(`http ${req.method} ${url.pathname}: ${describe(e)}`);
      deps.analytics?.exception("server", e, { route: url.pathname.replace(/\/[\w-]{8,}(?=\/|$)/g, "/:id"), ...(wantsDemo(cfg, h) ? { mode: "demo" } : {}) });
      return send(500, { error: "Something went wrong. Try again." });
    }
  }
  return {
    handle,
    /** Outbound session creations attempted since this brain opened, including failed attempts and its demo worlds. */
    get createAttempts() { return creates.count; },
    /** After a restart: takes the real brain's live session back (`Api.reattach`). The reaper hangs up the rest. */
    reattach: () => real.reattach(),
    busy: () => real.busy() || !!world?.api.busy(),
    canEvict: () => real.canEvict() && (!world || world.api.canEvict()),
    /** This brain's live session, real or demo, for the registry's heartbeat. */
    heartbeat: () => real.heartbeat() ?? world?.api.heartbeat() ?? null,
    /** Ends session `id`, in whichever world it's live; "not_current" when it isn't (`Api.closeSession`). */
    closeSession: (id: string, reason?: "stopped_before_start") => (real.closeSession(id, reason) === "ended" ? "ended" : (world?.api.closeSession(id, reason) ?? "not_current")),
    /** Ends this brain's live call, real or demo: one of the same person's is starting elsewhere (the cloud's demo object). */
    closeActive: () => {
      real.closeActive();
      world?.api.closeActive();
    },
    forgetComputer: real.forgetComputer,
    closeDevice,
    close: async () => {
      await Promise.all([real.close(), world?.api.close()]);
      await world?.deps.close();
    },
  };
}

/** The brain on Lattice: `createBrain`'s requests over `node:http`, plus the desk page. */
export function startServer(cfg: Config, deps: ServerDeps, demo?: DemoWorlds) {
  const brain = createBrain(cfg, deps, demo);
  const server = createServer(async (req, res) => {
    try {
      if (reboundWithoutCode(req, cfg.accessCode)) {
        res.writeHead(403, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "open the brain as localhost, or set DRIVER_ACCESS_CODE" }));
      }
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        // The desk page, next to the sources (Lattice only: the cloud serves no page).
        return res.end(readFileSync(fileURLToPath(new URL("../web/index.html", import.meta.url).href)));
      }
      const response = await brain.handle(toRequest(req));
      const headers = Object.fromEntries(response.headers);
      let payload = Buffer.from(await response.arrayBuffer());
      const contentType = headers["content-type"] ?? "";
      const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
      if (acceptsGzip && response.status === 200 && !headers["content-encoding"] && payload.length > 1024 && /^(application\/json|text\/)/i.test(contentType)) {
        payload = gzipSync(payload);
        headers["content-encoding"] = "gzip";
        headers["content-length"] = String(payload.length);
        headers["vary"] = headers["vary"] ? `${headers["vary"]}, accept-encoding` : "accept-encoding";
      }
      res.writeHead(response.status, headers);
      res.end(payload);
    } catch (e) {
      deps.log(`http ${req.method} ${req.url}: ${describe(e)}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Something went wrong. Try again.", code: "server" }));
    }
  });
  const connectors = attachConnectors(server, deps.connectors ?? []);
  server.listen(cfg.port, cfg.host, () => deps.log(`driver brain on http://${cfg.host}:${cfg.port}`));
  return {
    close: async () => {
      await brain.close();
      connectors.close();
      server.close();
    },
  };
}

/** A `node:http` request as a fetch `Request`; its body streams through, so `readJson`'s limit still holds. */
function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    duplex: "half",
  } as RequestInit);
}
