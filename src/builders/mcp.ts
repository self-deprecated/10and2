// A small MCP client over Streamable HTTP (revision 2025-06-18), for a builder's own server: each request a POST,
// answered with JSON or a short event stream; the session's id in a header. Signed in with the person's own tokens
// (oauth.ts), refreshed when they run out and saved again. No dependencies.
import { refresh, SECRET_REQUEST, SignedOut, type Tokens } from "./oauth.ts";

export const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 30_000;

/** A request that may have reached the server: whether it acted on it isn't known. */
export class Unknown extends Error {}
/** A tool's own error (`isError`), in its words. */
export class ToolError extends Error {}

export type McpOptions = {
  endpoint: string;
  tokens: Tokens;
  /** Called with each refreshed set, to keep it. */
  saved: (t: Tokens) => Promise<void> | void;
  version: string;
  timeoutMs?: number;
};

export class McpClient {
  private readonly opts: McpOptions;
  private tokens: Tokens;
  private session: string | null = null;
  private ready: Promise<void> | null = null;
  private refreshing: Promise<Tokens> | null = null;
  private next = 1;
  /** Set once the server refused to refresh: nothing more is asked until the person signs in again. */
  signedOut = false;

  constructor(opts: McpOptions) {
    this.opts = opts;
    this.tokens = opts.tokens;
  }

  private async fresh(force = false): Promise<string> {
    if (this.signedOut) throw new SignedOut();
    const due = this.tokens.expiresAt !== null && this.tokens.expiresAt < Date.now() + 60_000;
    if (!force && !due) return this.tokens.access;
    this.refreshing ??= refresh(this.tokens, this.opts.endpoint).then(async (t) => { this.tokens = t; await this.opts.saved(t); return t; }, (e) => {
      if (e instanceof SignedOut) this.signedOut = true;
      throw e;
    }).finally(() => { this.refreshing = null; });
    return (await this.refreshing).access;
  }

  /** One JSON-RPC message; the answer to a request, or null for a notification. `retried`: after a refresh or a new session. */
  private async post(message: Record<string, unknown>, retried = false): Promise<any> {
    const headers: Record<string, string> = {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL,
      authorization: `Bearer ${await this.fresh()}`,
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    let res: Response;
    try {
      res = await fetch(this.opts.endpoint, { ...SECRET_REQUEST, method: "POST", headers, body: JSON.stringify(message), signal: AbortSignal.timeout(this.opts.timeoutMs ?? TIMEOUT_MS) });
    } catch (e) {
      throw new Unknown((e as Error).name === "TimeoutError" ? "timed out" : "couldn't be reached");
    }
    if (res.status === 401 && !retried) { await res.body?.cancel(); await this.fresh(true); return this.post(message, true); }
    // A session the server has forgotten: a new one, once.
    if (res.status === 404 && this.session && !retried && message.method !== "initialize") {
      await res.body?.cancel();
      this.session = null; this.ready = null;
      await this.initialize();
      return this.post(message, true);
    }
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    if (!("id" in message)) { await res.body?.cancel(); return null; }
    const text = await res.text().catch(() => { throw new Unknown("its answer was cut off"); });
    if (res.status === 401) throw new SignedOut();
    if (res.status >= 500) throw new Unknown(`answered ${res.status}`);
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const found = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? fromStream(text, message.id) : parse(text);
    if (!found) throw new Unknown("its answer was cut off");
    if (found.error) throw new Error(found.error.message ?? `error ${found.error.code}`);
    return found.result;
  }

  private initialize(): Promise<void> {
    this.ready ??= (async () => {
      await this.post({ jsonrpc: "2.0", id: this.next++, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "10and2", version: this.opts.version } } });
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }

  /**
   * Calls a tool and returns what it answered: its `structuredContent`, else its one text read as JSON (or as text).
   * Throws `ToolError` for the tool's own error, `Unknown` when the request may have been acted on, `SignedOut`.
   */
  async call(name: string, args: Record<string, unknown>): Promise<any> {
    await this.initialize();
    const result = await this.post({ jsonrpc: "2.0", id: this.next++, method: "tools/call", params: { name, arguments: args } });
    const text = Array.isArray(result?.content) ? result.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text)).join("\n") : "";
    if (result?.isError) throw new ToolError(text || `${name} failed`);
    if (result?.structuredContent !== undefined) return result.structuredContent;
    try { return JSON.parse(text); } catch { return text; }
  }
}

function parse(text: string): any {
  try { return JSON.parse(text); } catch { return null; }
}

/** The answer to request `id` in an event stream's `data:` lines. */
function fromStream(text: string, id: unknown): any {
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    const m = data ? parse(data) : null;
    if (m && m.id === id) return m;
  }
  return null;
}
