// Device-code pairing (contracts §2): the connector asks to be paired, the user approves it on the website signed in
// with Clerk, and the connector collects its credential once.
export type Pairing = { deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number };
export type Deps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Tells the user where to go and what code to check; called once the pairing exists. */
  show: (p: Pairing) => void;
  /** Called once when polling has failed several times running (and again after it recovers and fails again). */
  unreachable?: () => void;
  signal?: AbortSignal;
};

/** The brain's https origin, from the policy's `wss://…/connector` (or an origin as given). */
export function originOf(brain: string): string {
  const u = new URL(brain);
  const protocol = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
  return `${protocol}//${u.host}`;
}
export const linkUrl = (origin: string) => `${origin.replace(/^http/, "ws")}/connector`;

/** How long one request may take: a connection that hangs fails like one that drops, and the poll tries again. */
const REQUEST_MS = 15_000;
/** How many polls in a row may fail before the user is told. */
const FAILURES_TOLD = 3;

async function post(f: typeof fetch, url: string, body: object, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(REQUEST_MS);
  const res = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const json: any = await res.json().catch(() => null);
  if (res.status === 404) throw new Error(`There's no 10 & 2 at ${new URL(url).host}. Check the address you gave with --brain.`);
  if (!res.ok) throw new Error(json?.error ? String(json.error) : `10 & 2 couldn't start pairing (error ${res.status}). Try again in a minute.`);
  return json;
}

const loopback = (u: URL) => u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");

function ownSite(page: string, origin: string): boolean {
  try {
    const p = new URL(page), brain = new URL(origin);
    return (p.protocol === "https:" && p.origin === brain.origin) || (loopback(p) && loopback(brain));
  } catch { return false; }
}

/** Pairs this machine; resolves with its credential, or throws when the code is denied, expires or the brain fails. */
export async function pair(origin: string, machine: { name: string; platform: string }, d: Deps): Promise<string> {
  const f = d.fetch ?? fetch;
  // Cancelling (Ctrl-C) ends the wait at once, not at the next poll.
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    d.signal?.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
  }));
  const p = await post(f, `${origin}/connector/pair`, machine, d.signal).catch((e) => {
    if (e instanceof TypeError || (e as Error)?.name === "TimeoutError") throw new Error(`Couldn't reach ${new URL(origin).host}. Check your internet connection and try again.`);
    throw e;
  }) as Pairing;
  if (typeof p?.deviceCode !== "string" || typeof p.userCode !== "string" || typeof p.verificationUrl !== "string") throw new Error("10 & 2's answer wasn't understood. Update with `npm i -g 10and2` and try again.");
  // Only open pages on the brain's own site: a compromised answer mustn't send the user elsewhere to sign in. The
  // website serves both /connect and /connector/pair, so it's the same origin, except in local development, where
  // the site and the brain are both on this computer on different ports.
  if (!ownSite(p.verificationUrl, origin)) throw new Error("The approval page isn't on 10 & 2's own https site.");
  d.show(p);
  const deadline = Date.now() + Math.max(1, p.expiresIn || 600) * 1000;
  const interval = Math.max(1, p.interval || 5) * 1000;
  let failures = 0;
  while (Date.now() < deadline) {
    await sleep(interval);
    if (d.signal?.aborted) throw new Error("Pairing was cancelled.");
    const r = await post(f, `${origin}/connector/pair/poll`, { deviceCode: p.deviceCode }, d.signal).catch((e) => ({ status: "error", error: e }));
    if (r?.status === "approved" && typeof r.credential === "string" && r.credential.trim()) return r.credential;
    if (r?.status === "denied") throw new Error("This computer was turned down on the website.");
    if (r?.status === "expired") throw new Expired();
    if (r?.status === "pending") { failures = 0; continue; }
    // A network failure or an answer that isn't one: keep polling until the code expires, saying so after a few.
    if (++failures === FAILURES_TOLD) d.unreachable?.();
  }
  throw new Expired();
}

/** The code ran out (10 minutes) before it was approved; setup offers a new one. */
export class Expired extends Error { constructor() { super("The code expired before it was approved."); } }
