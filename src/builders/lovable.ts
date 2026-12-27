// Lovable through its MCP server (mcp.lovable.dev; measured on 1.27.3, 29 November 2026, docs/launch/vibe-tools.md).
// A project is one thread: its chat is the project's `main` thread. A turn is a user message and the agent's response
// to it; `get_message` on the user's message says how that response stands: still going (no response yet), finished,
// stopped, failed, or paused (`awaiting_input`). A pause on `plan--show` is a plan to go ahead with, which 10 & 2 can
// answer; any other pause is a tool's approval, answered only in Lovable. Lovable's question tool isn't offered to a
// turn started over MCP (measured: it asks in its reply instead), so its questions are read out as replies.
import type { ItemStatus, PastReply } from "../contract.ts";
import { goAhead } from "../util.ts";
import type { McpClient } from "./mcp.ts";
import { cut, type Ask, type Builder, type Place, type Reading, type Thread } from "./source.ts";

export const LOVABLE = { endpoint: "https://mcp.lovable.dev", scope: "offline projects:read projects:write workspaces:read workspaces:write" };
const PLACES_MS = 10 * 60_000;

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", amp: "&", lt: "<", gt: ">" };
const unescape = (s: string) => s.replace(/\\(["\\])/g, "$1").replace(/&(quot|apos|amp|lt|gt);/g, (_, e: string) => ENTITIES[e]!);

/**
 * A reply's words without Lovable's markup: its tool calls, its action buttons and any other `lov-` tag. Lovable says
 * some replies through its own messaging tool (`user_messaging--message_user`, measured): that call's message is kept,
 * where it was said.
 */
export function replyText(content: string): string {
  return content
    // An attribute's quoted value may hold a ">" (a command's `2>/dev/null`), and escapes its own quotes.
    .replace(/<lov-tool-use\b((?:"(?:\\.|[^"\\])*"|[^>"])*)>[\s\S]*?<\/lov-tool-use>/g, (_, attrs: string) => {
      if (!/\bname="user_messaging--message_user"/.test(attrs)) return "";
      const data = /\bdata="((?:\\.|[^"\\])*)"/.exec(attrs)?.[1];
      try { const said = JSON.parse(unescape(data ?? "")).message; return typeof said === "string" ? `\n\n${said}\n\n` : ""; } catch { return ""; }
    })
    .replace(/<(lov-[\w-]+)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?lov-[\w-]+\b[^>]*\/?>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type Row = { message_id: string; role: string; content?: string; status?: string; created_at: string };

export class LovableSource implements Builder {
  readonly agent = "lovable" as const;
  readonly name = "Lovable";
  private readonly mcp: McpClient;
  private cached: { places: Place[]; at: number } | null = null;
  constructor(mcp: McpClient) { this.mcp = mcp; }

  async places(): Promise<Place[]> {
    if (this.cached && Date.now() - this.cached.at < PLACES_MS) return this.cached.places;
    const me = await this.mcp.call("get_me", {});
    let list: any[] = Array.isArray(me?.workspaces) ? me.workspaces : [];
    if (me?.has_more) {
      list = [];
      for (let cursor: string | undefined, n = 0; n < 10; n++) {
        const page = await this.mcp.call("list_workspaces", { limit: 100, ...(cursor ? { cursor } : {}) });
        list.push(...(page?.workspaces ?? page?.data ?? []));
        cursor = page?.next_cursor ?? page?.pagination?.next_cursor ?? undefined;
        if (!cursor) break;
      }
    }
    const places = list.filter((w) => typeof w?.id === "string").map((w) => ({ id: w.id, name: typeof w.name === "string" && w.name ? w.name : "Lovable" }));
    this.cached = { places, at: Date.now() };
    return places;
  }

  async threads(places: Place[]): Promise<Thread[]> {
    const out: Thread[] = [];
    for (const p of places) {
      const page = await this.mcp.call("list_projects", { workspace_id: p.id, limit: 100 });
      for (const r of page?.data ?? page?.projects ?? []) {
        if (typeof r?.id !== "string") continue;
        const created = r.created_at ?? new Date(0).toISOString();
        out.push({ id: r.id, title: typeof r.name === "string" && r.name ? r.name : null, place: p.id, createdAt: created, updatedAt: r.last_edited_at ?? created });
      }
    }
    return out;
  }

  async read(t: Thread): Promise<Reading> {
    const page = await this.mcp.call("list_messages", { project_id: t.id, limit: 30 });
    const rows: Row[] = (page?.data ?? page?.messages ?? []).filter((r: any) => typeof r?.message_id === "string");
    const latest = rows.find((r) => r.role === "user");
    const replies = repliesOf(rows);
    const oldest = rows.filter((r) => r.role === "user").at(-1);
    const first = oldest ? { text: oldest.content ?? "", at: oldest.created_at, complete: !(page?.pagination?.has_more ?? page?.has_more) } : null;
    if (!latest) return { status: "idle", replies, progress: null, ask: null, first };
    const m = await this.mcp.call("get_message", { project_id: t.id, message_id: latest.message_id });
    const r = m?.response;
    if (!r) return { status: "running", replies, progress: null, ask: null, first, runningSince: latest.created_at };
    const awaiting = r.awaiting_input ?? m.awaiting_input;
    if (r.status === "awaiting_input") return { status: "waiting", replies, progress: null, ask: await this.ask(t, page?.thread_id, latest.message_id, r, awaiting), first };
    return { status: statusOf(r.status, r.completion_reason), replies, progress: null, ask: null, first, ...(r.status === "in_progress" || r.status === "running" ? { runningSince: latest.created_at } : {}) };
  }

  /** What a paused turn waits on: its plan (answerable here), or a tool's approval or a credit check-in (in Lovable). */
  private async ask(t: Thread, threadId: string | undefined, userMessage: string, r: any, awaiting: any): Promise<Ask> {
    const id = typeof awaiting?.event_id === "string" ? awaiting.event_id : `${userMessage}:pause`;
    if (awaiting?.tool_id === "plan--show") {
      let plan = "";
      try {
        const path = typeof awaiting.params?.path === "string" ? awaiting.params.path : ".lovable/plan.md";
        const file = await this.mcp.call("read_file", { project_id: t.id, path, ...(r.commit_sha ? { ref: r.commit_sha } : {}) });
        plan = typeof file === "string" ? file : typeof file?.content === "string" ? file.content : "";
      } catch { /* said without its words */ }
      return { id: encodeAsk(id, threadId, userMessage), kind: "input", plan: true, choices: null,
        question: plan.trim() ? `Lovable has a plan ready and asks whether to go ahead with it: ${plan.trim().slice(0, 3000)}` : "Lovable has a plan ready and asks whether to go ahead with it." };
    }
    const tool = typeof awaiting?.tool_id === "string" ? awaiting.tool_id.replace(/--/g, " ").replace(/[_-]+/g, " ") : null;
    const notice = typeof awaiting?.user_notice === "string" ? awaiting.user_notice.trim().slice(0, 300) : "";
    return { id: encodeAsk(id, threadId, userMessage), kind: "approval", choices: null,
      question: awaiting ? `Lovable wants your approval${tool ? ` to run ${tool}` : ""}${notice ? `: ${notice}` : ""}. It's answered in Lovable.` : "Lovable is waiting for you in its editor (a credit check-in)." };
  }

  async send(t: Thread, message: string): Promise<void> {
    await this.mcp.call("send_message", { project_id: t.id, message, wait: false });
  }

  async answer(t: Thread, _reading: Reading, ask: Ask, words: string): Promise<void> {
    const { event, thread, message } = decodeAsk(ask.id);
    const yes = goAhead(words);
    await this.mcp.call("respond_to_approval", { project_id: t.id, message_id: message, event_id: event, decision: yes ? "approved" : "rejected",
      ...(thread ? { thread_id: thread } : {}), ...(yes ? {} : { user_input: words }), wait: false });
  }

  async start(place: string, message: string): Promise<string> {
    const r = await this.mcp.call("create_project", { workspace_id: place, initial_message: message, wait: false });
    const id = r?.projectId ?? r?.id;
    if (typeof id !== "string") throw new Error(typeof r?.error?.message === "string" ? r.error.message : "no project was made");
    return id;
  }

  followUpRefusal(r: Reading): string | null {
    if (r.ask?.kind === "approval") return "Lovable is waiting for an approval that's answered in Lovable. Answer it there, then ask again.";
    return null;
  }
}

function statusOf(status: string | undefined, reason: string | undefined): ItemStatus {
  if (status === "in_progress" || status === "running" || status === "queued") return "running";
  if (status === "stopped" || reason === "stopped") return "cancelled";
  if (status === "error" || reason === "error" || reason === "policy_violation" || reason === "max_iterations") return "failed";
  return "completed";
}

/** Each reply with the words that asked for it: rows newest first in, replies newest first out. */
function repliesOf(rows: Row[]): PastReply[] {
  const out: PastReply[] = [];
  let prompt: Row | null = null;
  for (const r of [...rows].reverse()) {
    if (r.role === "user") { prompt = r; continue; }
    const text = replyText(r.content ?? "");
    if (r.role !== "assistant" || !text) continue;
    out.push({ runId: prompt?.message_id ?? null, messageId: r.message_id, at: r.created_at, text: cut(text), prompt: typeof prompt?.content === "string" ? cut(prompt.content) : null });
  }
  return out.reverse();
}

/** A pause's id as the brain carries it: the event, with what answering it needs (Lovable's thread and user message). */
const encodeAsk = (event: string, thread: string | undefined, message: string) => `${event}|${thread ?? ""}|${message}`;
function decodeAsk(id: string): { event: string; thread: string | null; message: string } {
  const [event = "", thread = "", message = ""] = id.split("|");
  return { event, thread: thread || null, message };
}
