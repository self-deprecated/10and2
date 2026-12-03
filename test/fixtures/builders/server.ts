// A stand-in for an app builder's MCP server and its OAuth server, on 127.0.0.1, shaped as Lovable's and v0's answered
// on 29 November 2026 (docs/launch/vibe-tools.md): protected-resource and authorization-server metadata, dynamic
// registration, an authorize page that approves at once, tokens that expire and refresh, and MCP over Streamable HTTP
// (some answers as an event stream). Each tool is a function of its arguments; every call is recorded.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";

export type Tools = Record<string, (args: any) => unknown>;
export type Fake = {
  origin: string;
  endpoint: string;
  calls: { name: string; args: any }[];
  tools: Tools;
  /** Every access token handed out stops working (as if it expired). */
  expireAll(): void;
  /** Refreshes are refused from now on. */
  refuseRefresh(): void;
  /** The next call to this tool gets its connection dropped once it's been received. */
  dropNext(name: string): void;
  tokensIssued: number;
  close(): Promise<void>;
};

const b64u = (b: Buffer) => b.toString("base64url");
const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let s = ""; req.on("data", (d) => { s += d; }); req.on("end", () => resolve(s)); });
const json = (res: ServerResponse, status: number, v: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(v)); };

/** `meta` replaces fields of the authorization server's metadata, and `resourceMetadata` the address its 401 names: a server answering with addresses a sign-in must not follow. */
export async function fakeBuilder(tools: Tools, opts: { expiresIn?: number; sse?: boolean; meta?: Record<string, unknown>; resourceMetadata?: string } = {}): Promise<Fake> {
  const calls: Fake["calls"] = [];
  const codes = new Map<string, { challenge: string; client: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  let refusing = false;
  const drops = new Set<string>();
  let sessions = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") return json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server")
      return json(res, 200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, revocation_endpoint: `${origin}/revoke`, ...opts.meta });
    if (req.method === "POST" && url.pathname === "/register") {
      const r = JSON.parse(await body(req));
      return json(res, 201, { client_id: `client-${randomBytes(4).toString("hex")}`, redirect_uris: r.redirect_uris });
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      // Approves at once, as a person would in the browser.
      const code = b64u(randomBytes(8));
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, client: url.searchParams.get("client_id")!, redirect: url.searchParams.get("redirect_uri")! });
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code); back.searchParams.set("state", url.searchParams.get("state")!);
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const p = new URLSearchParams(await body(req));
      if (p.get("grant_type") === "authorization_code") {
        const c = codes.get(p.get("code") ?? "");
        if (!c || b64u(createHash("sha256").update(p.get("code_verifier") ?? "").digest()) !== c.challenge || c.redirect !== p.get("redirect_uri")) return json(res, 400, { error: "invalid_grant" });
        codes.delete(p.get("code")!);
      } else if (p.get("grant_type") === "refresh_token") {
        if (refusing || !refresh.delete(p.get("refresh_token") ?? "")) return json(res, 400, { error: "invalid_grant" });
      } else return json(res, 400, { error: "unsupported_grant_type" });
      const a = b64u(randomBytes(12)), r = b64u(randomBytes(12));
      access.add(a); refresh.add(r); fake.tokensIssued++;
      return json(res, 200, { access_token: a, refresh_token: r, token_type: "Bearer", expires_in: opts.expiresIn ?? 3600 });
    }
    if (req.method === "POST" && url.pathname === "/revoke") { await body(req); res.writeHead(200).end(); return; }
    if (req.method === "POST" && url.pathname === "/mcp") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const text = await body(req);
      if (!token || !access.has(token)) return json(res, 401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${opts.resourceMetadata ?? `${origin}/.well-known/oauth-protected-resource`}"` });
      const m = JSON.parse(text);
      if (m.id === undefined) { res.writeHead(202).end(); return; }
      let result: unknown;
      if (m.method === "initialize") {
        res.setHeader("mcp-session-id", `s${++sessions}`);
        result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } };
      } else if (m.method === "tools/call") {
        const { name, arguments: args } = m.params;
        calls.push({ name, args });
        if (drops.delete(name)) { req.socket.destroy(); return; }
        const tool = fake.tools[name];
        if (!tool) result = { isError: true, content: [{ type: "text", text: `no tool ${name}` }] };
        else {
          try { const out = tool(args); result = { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] }; }
          catch (e) { result = { isError: true, content: [{ type: "text", text: (e as Error).message }] }; }
        }
      } else return json(res, 200, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } });
      const answer = { jsonrpc: "2.0", id: m.id, result };
      if (opts.sse) res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
      else json(res, 200, answer);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fake: Fake = {
    origin, endpoint: `${origin}/mcp`, calls, tools, tokensIssued: 0,
    expireAll: () => access.clear(),
    refuseRefresh: () => { refusing = true; },
    dropNext: (name) => { drops.add(name); },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
  return fake;
}

/** What a browser does with an authorize address that approves at once: follows it to the callback. */
export async function approve(url: string): Promise<void> {
  const res = await fetch(url, { redirect: "manual" });
  const back = res.headers.get("location");
  if (back) await (await fetch(back)).text();
}
