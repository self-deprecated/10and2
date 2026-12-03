// Signing in to an app builder's MCP server (Lovable's, v0's) as this computer's own OAuth client, as an MCP client
// does (MCP authorization, 2025-06-18): the server's protected-resource metadata names its authorization server
// (RFC 9728, RFC 8414); 10 & 2 registers itself there (RFC 7591), with no secret, a callback on 127.0.0.1 and PKCE
// (RFC 7636), and the browser does the rest. A local client like this one needs no setup on the builder's side
// (Lovable registers one on every plan; a hosted one would need Business or Enterprise there). Measured against both on
// 29 November 2026 (docs/launch/vibe-tools.md). The tokens are kept in this computer's secret store (credential.ts),
// never printed or logged.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Credentials } from "../credential.ts";

/** What a sign-in leaves: who to refresh with, and the tokens. Kept whole, so a refresh needs nothing else. */
export type Tokens = {
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource: string;
  access: string;
  refresh: string | null;
  /** ms since the epoch, or null when the server didn't say. */
  expiresAt: number | null;
};

const b64u = (b: Buffer) => b.toString("base64url");
const TIMEOUT_MS = 20_000;

/**
 * A request carrying the sign-in's secrets (a code and verifier, a token, a registration) goes to the address
 * that was checked or not at all: a redirect could send it on to plain http or another server, so it's an error.
 */
export const SECRET_REQUEST = { redirect: "error" } as const satisfies RequestInit;

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { throw new Error(`${new URL(url).host} answered ${res.status} without JSON`); }
  return { status: res.status, body };
}

const loopback = (u: URL) => u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");

/**
 * Whether `address` is one a sign-in may fetch, post tokens to or open in the browser: https, or this computer when the
 * MCP endpoint is on it too (the tests' stand-in). Anything else (file:, a scheme an app registered, plain http) would
 * hand the tokens over in the clear or have the system open something that isn't a web page.
 */
function web(address: unknown, endpoint: string): boolean {
  try {
    const u = new URL(String(address));
    return u.protocol === "https:" || (loopback(u) && loopback(new URL(endpoint)));
  } catch { return false; }
}

/** The authorization server for an MCP endpoint: from the endpoint's 401 (or the well-known place), then its metadata. */
export async function discover(endpoint: string): Promise<{ resource: string; meta: any }> {
  const probe = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await probe.body?.cancel();
  const named = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "")?.[1];
  const noServer = new Error(`${new URL(endpoint).host} names no authorization server`);
  if (named !== undefined && !web(named, endpoint)) throw noServer;
  const { body: resource } = await getJson(named ?? new URL("/.well-known/oauth-protected-resource", endpoint).href);
  const issuer = typeof resource?.authorization_servers?.[0] === "string" && web(resource.authorization_servers[0], endpoint) ? new URL(resource.authorization_servers[0]) : null;
  if (!issuer) throw noServer;
  const path = issuer.pathname === "/" ? "" : issuer.pathname.replace(/\/$/, "");
  const { body: meta } = await getJson(new URL(`/.well-known/oauth-authorization-server${path}`, issuer).href);
  if (![meta?.authorization_endpoint, meta?.token_endpoint, meta?.registration_endpoint].every((u) => typeof u === "string" && web(u, endpoint)))
    throw new Error(`${issuer.host} doesn't let a program like 10 & 2 register itself to sign in`);
  // Revocation is optional: an address off the web is dropped rather than sent the tokens later.
  if (meta.revocation_endpoint !== undefined && !web(meta.revocation_endpoint, endpoint)) delete meta.revocation_endpoint;
  return { resource: typeof resource.resource === "string" ? resource.resource : endpoint, meta };
}

function tokensFrom(body: any, base: Omit<Tokens, "access" | "refresh" | "expiresAt">, previous?: Tokens): Tokens {
  if (typeof body?.access_token !== "string" || !body.access_token) throw new Error(body?.error_description || body?.error || "no access token");
  return {
    ...base, access: body.access_token,
    // A server that doesn't rotate refresh tokens leaves the last one good.
    refresh: typeof body.refresh_token === "string" ? body.refresh_token : previous?.refresh ?? null,
    expiresAt: Number.isFinite(body.expires_in) ? Date.now() + body.expires_in * 1000 : null,
  };
}

export type LoginOptions = {
  endpoint: string;
  scope: string;
  /** How the address is shown to the person: opened in the browser and printed. */
  open: (url: string) => void;
  /** How long to wait for the browser (10 minutes). */
  timeoutMs?: number;
};

/** A sign-in through the browser. Resolves once the server has handed over tokens; rejects on a refusal or a timeout. */
export async function login(opts: LoginOptions): Promise<Tokens> {
  const { resource, meta } = await discover(opts.endpoint);
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const state = b64u(randomBytes(16));
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  try {
    const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    const { body: client } = await getJson(meta.registration_endpoint, {
      ...SECRET_REQUEST, method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "10 & 2", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: opts.scope }),
    });
    if (typeof client?.client_id !== "string") throw new Error(`${new URL(meta.registration_endpoint).host} didn't register 10 & 2 (${client?.error_description ?? client?.error ?? "no client id"})`);
    const url = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, scope: opts.scope, state, code_challenge: challenge, code_challenge_method: "S256", resource }))
      url.searchParams.set(k, v);
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The sign-in wasn't finished in the browser in time.")), opts.timeoutMs ?? 600_000);
      server.on("request", (req, res) => {
        const got = new URL(req.url ?? "/", redirect);
        if (got.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const value = got.searchParams.get("code");
        const fine = got.searchParams.get("state") === state && !!value;
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(fine ? "Signed in to 10 & 2. You can close this tab." : "The sign-in didn't finish. You can close this tab.");
        clearTimeout(timer);
        if (fine) resolve(value!);
        else reject(new Error(got.searchParams.get("error") === "access_denied" ? "The sign-in was declined in the browser." : "The sign-in didn't finish."));
      });
      opts.open(url.href);
    });
    const { body } = await getJson(meta.token_endpoint, {
      ...SECRET_REQUEST, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource }),
    });
    return tokensFrom(body, { clientId: client.client_id, tokenEndpoint: meta.token_endpoint, ...(typeof meta.revocation_endpoint === "string" ? { revocationEndpoint: meta.revocation_endpoint } : {}), resource });
  } finally {
    server.close();
  }
}

/**
 * New tokens for old ones; throws `SignedOut` when the server won't, so the person signs in again. `endpoint` is the
 * configured MCP server, not the tokens' `resource`, which that server named.
 */
export async function refresh(t: Tokens, endpoint: string): Promise<Tokens> {
  // Tokens kept before the address checks existed may name any address: one off the web is a new sign-in, which checks.
  if (!t.refresh || !web(t.tokenEndpoint, endpoint)) throw new SignedOut();
  const { status, body } = await getJson(t.tokenEndpoint, {
    ...SECRET_REQUEST, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh, client_id: t.clientId, resource: t.resource }),
  });
  if (status === 400 || status === 401) throw new SignedOut();
  return tokensFrom(body, t, t);
}

/** Tells the server at the configured `endpoint` the tokens are no longer wanted; whatever it answers, they're forgotten here. */
export async function revoke(t: Tokens, endpoint: string): Promise<void> {
  if (!t.revocationEndpoint || !web(t.revocationEndpoint, endpoint)) return;
  for (const [token, hint] of [[t.refresh, "refresh_token"], [t.access, "access_token"]] as const) {
    if (!token) continue;
    try {
      const res = await fetch(t.revocationEndpoint, { ...SECRET_REQUEST, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, token_type_hint: hint, client_id: t.clientId }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      await res.body?.cancel();
    } catch { /* forgotten here anyway */ }
  }
}

/** The person has to sign in again: the server refused the refresh token, or there's none. */
export class SignedOut extends Error {
  constructor() { super("signed out"); }
}

/** Where a builder's tokens are kept: the secret store, under the builder's own name, as base64url JSON (one token, no spaces). */
export class TokenStore {
  private readonly credentials: Credentials;
  private readonly account: string;
  constructor(agent: string, credentials = new Credentials()) {
    this.credentials = credentials;
    this.account = `oauth-${agent}`;
  }
  async load(): Promise<Tokens | null> {
    const got = await this.credentials.load(this.account);
    if (!got) return null;
    try {
      const t = JSON.parse(Buffer.from(got.secret, "base64url").toString("utf8"));
      return typeof t?.access === "string" && typeof t?.clientId === "string" && typeof t?.tokenEndpoint === "string" ? t : null;
    } catch { return null; }
  }
  async save(t: Tokens): Promise<void> { await this.credentials.save(this.account, Buffer.from(JSON.stringify(t)).toString("base64url")); }
  async delete(): Promise<void> { await this.credentials.delete(this.account); }
}
