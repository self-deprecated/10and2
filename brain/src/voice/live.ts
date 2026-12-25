// Connections to a GPT-Live-1 session, the same on Lattice (Node) and in a Durable Object: sessions are created and hung
// up over `fetch`, and the sideband is a WebSocket opened by the platform's `OpenSocket` (socket-node.ts on Node, the
// brain's Worker in the cloud). The phone's audio goes straight to OpenAI over WebRTC; the brain attaches as the sideband.
import { describe } from "../util.ts";

export interface LiveConn {
  /** Includes a provider expiry even if the socket itself still looks connected. */
  readonly closed?: boolean;
  send(ev: object): void;
  onEvent(listener: (ev: any) => void): void;
  onClose(listener: () => void): void;
  terminate(): void;
}

export type SessionConfig = Record<string, unknown>;

/** An open WebSocket, as little as the brain needs of one. */
export interface Socket {
  send(data: string): void;
  close(): void;
}

/** Opens a WebSocket with these headers; resolves once it's open, rejects if it can't open within 15 s. */
export type OpenSocket = (url: string, headers: Record<string, string>, on: { message: (data: string) => void; close: () => void }) => Promise<Socket>;

/**
 * OpenAI's API, or `OPENAI_BASE_URL` (as the OpenAI SDK reads it too): tests point it at a stand-in. The one place in
 * the cloud that names the provider's address (cloud/test/costs.test.ts).
 */
export const providerBase = () => (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");

/** Short startup backoff for explicit provider refusals. Retry-After accepts seconds or an HTTP date. */
export function voiceRetryMs(attempt: number, header?: string | null): number {
  const backoff = attempt === 0 ? 300 + Math.random() * 200 : 900 + Math.random() * 400;
  const after = !header ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Math.round(Math.min(3000, Math.max(backoff, after || 0)));
}

export const voiceDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function openAiError(res: Response, what: string): Promise<Error> {
  const body: any = await res.json().catch(() => null);
  return Object.assign(new Error(`${what} (HTTP ${res.status})${body?.error?.message ? `: ${body.error.message}` : ""}`), { status: res.status });
}

/**
 * One attempt to end a session at OpenAI. Resolves once OpenAI confirms the session is over (including "already
 * ended"), and throws otherwise: `Hangups` retries until it goes through.
 */
export async function hangup(apiKey: string, sessionId: string, baseURL = providerBase()): Promise<void> {
  const res = await fetch(`${baseURL}/live/sessions/${encodeURIComponent(sessionId)}/hangup`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  // Already ended is what a hang-up is for.
  if (res.ok || res.status === 404 || res.status === 409 || res.status === 400) return void (await res.body?.cancel());
  throw await openAiError(res, "OpenAI didn't hang up");
}

/** Who answers for a session once it exists: `created` records it, `close` hangs it up until OpenAI confirms. */
export type SessionTrack = { created: (sessionId: string) => void; close: (sessionId: string) => void };

/**
 * The brain's sideband to session `sessionId`: made with it, or again after the brain restarted mid-call (Cloudflare
 * resets a Durable Object now and then: 5 November, 11 minutes into a call). The phone's audio is unaffected either way.
 */
export async function attachSession(
  apiKey: string,
  sessionId: string,
  log: (m: string) => void,
  track: Pick<SessionTrack, "close">,
  openSocket: OpenSocket,
  baseURL = providerBase(),
): Promise<LiveConn> {
  let closed = false;
  const listeners: ((ev: any) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  const socket = await openSocket(`${baseURL.replace(/^http/, "ws")}/live/sessions/${encodeURIComponent(sessionId)}/attach`, { authorization: `Bearer ${apiKey}` }, {
    message: (data) => {
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        return log(`voice ${sessionId}: sideband sent something that isn't JSON`);
      }
      if (ev?.type === "session.closed") closed = true;
      for (const l of listeners) l(ev);
    },
    close: () => {
      closed = true;
      closeListeners.forEach((l) => l());
    },
  }).catch((e) => {
    throw new Error(`sideband attach failed: ${describe(e)}`);
  });
  return {
    get closed() { return closed; },
    send: (ev) => socket.send(JSON.stringify(ev)),
    onEvent: (l) => listeners.push(l),
    onClose: (l) => closeListeners.push(l),
    terminate: () => {
      try {
        socket.close();
      } finally {
        track.close(sessionId);
      }
    },
  };
}

export type SessionAnswer = { sessionId: string; answerSdp: string; conn: LiveConn };
export type ProviderTiming = { providerCreateMs: number; attachMs: number; payloadBytes: number };

/**
 * Tunes the Opus `a=fmtp` line in an SDP for low-bandwidth mono voice (`stereo=0;sprop-stereo=0;maxaveragebitrate=24000;usedtx=1`).
 * Applied to both the offer (guides OpenAI's downlink encoder) and answer (guides the phone's uplink encoder) while
 * preserving existing parameters such as `useinbandfec=1` and `minptime=10`.
 */
export function tuneOpusSdp(sdp: string, { maxBitrate = 24_000, dtx = true }: { maxBitrate?: number; dtx?: boolean } = {}): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  let opusPt: string | null = null;
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/\d+/i.exec(line);
    if (m) { opusPt = m[1]!; break; }
  }
  if (!opusPt) return sdp;
  const want: [string, string][] = [
    ["stereo", "0"],
    ["sprop-stereo", "0"],
    ["maxaveragebitrate", String(maxBitrate)],
    ...(dtx ? [["usedtx", "1"] as [string, string]] : []),
  ];
  const fmtpPrefix = `a=fmtp:${opusPt} `;
  let foundFmtp = false;
  const out = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    foundFmtp = true;
    const params = line.slice(fmtpPrefix.length).split(";").map((p) => p.trim()).filter(Boolean);
    const map = new Map<string, string>();
    const order: string[] = [];
    for (const p of params) {
      const eq = p.indexOf("=");
      const k = (eq >= 0 ? p.slice(0, eq) : p).trim().toLowerCase();
      const v = eq >= 0 ? p.slice(eq + 1).trim() : "";
      if (!map.has(k)) order.push(k);
      map.set(k, v);
    }
    for (const [k, v] of want) {
      if (!map.has(k)) order.push(k);
      map.set(k, v);
    }
    return `${fmtpPrefix}${order.map((k) => (map.get(k) ? `${k}=${map.get(k)}` : k)).join(";")}`;
  });
  if (!foundFmtp) {
    const idx = out.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
    if (idx >= 0) out.splice(idx + 1, 0, `${fmtpPrefix}${want.map(([k, v]) => `${k}=${v}`).join(";")}`);
  }
  return out.join(eol);
}

export async function createWebRtcSession(
  apiKey: string,
  session: SessionConfig,
  offerSdp: string,
  log: (m: string) => void,
  track: SessionTrack,
  openSocket: OpenSocket,
  baseURL = providerBase(),
  { fetch = globalThis.fetch, delay = voiceDelay }: { fetch?: typeof globalThis.fetch; delay?: typeof voiceDelay } = {},
): Promise<SessionAnswer & ProviderTiming> {
  const tunedOffer = tuneOpusSdp(offerSdp);
  const body = JSON.stringify({ session, transport: { type: "webrtc", sdp: tunedOffer } });
  const payloadBytes = Buffer.byteLength(body, "utf8");
  const createStart = performance.now();
  // An ambiguous failure can leave a billed session running. Retry only explicit refusals.
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${baseURL}/live/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (attempt === 2 || (res.status !== 429 && res.status !== 503)) break;
    const ms = voiceRetryMs(attempt, res.headers.get("retry-after"));
    await res.body?.cancel();
    log(`voice: session create refused (HTTP ${res.status}), retry ${attempt + 1}/2 in ${ms} ms`);
    await delay(ms);
  }
  if (!res.ok) throw await openAiError(res, "OpenAI refused the session");
  const created: any = await res.json();
  const sessionId = created.session.id as string;
  const answerSdp = tuneOpusSdp(created.transport.sdp as string);
  try {
    // It bills from now on: record it before anything else. If even that fails, the catch still hangs it up.
    track.created(sessionId);
    const attachStart = performance.now();
    const providerCreateMs = Math.round(attachStart - createStart);
    // Attach before the phone gets its answer, so the brain hears from the first word.
    const conn = await attachSession(apiKey, sessionId, log, track, openSocket, baseURL);
    return { sessionId, answerSdp, conn, providerCreateMs, attachMs: Math.round(performance.now() - attachStart), payloadBytes };
  } catch (e) {
    // A failed attach still leaves a created session running (reference §12, item 17).
    track.close(sessionId);
    throw e;
  }
}
