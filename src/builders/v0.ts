// v0 through its MCP server (v0.app/api/mcp; measured on 0.1.0, 29 November 2026, docs/launch/vibe-tools.md). A chat
// is a thread. Its latest assistant message says how the latest turn stands: `finishReason` null while it runs, "stop"
// when it's done, "tool-calls" when it stopped to ask: a question (`ask_user_questions`, with its options) or a plan
// (`exit_plan_mode`), both answered here with `messages.resolve`, or a permission (`suggestedPermissions`), answered
// only in v0. Nothing v0 is sent is deduplicated, so a send that may have reached it is never sent again.
import type { ItemStatus, PastReply } from "../contract.ts";
import { goAhead } from "../util.ts";
import type { McpClient } from "./mcp.ts";
import { cut, type Ask, type Builder, type Place, type Reading, type Thread } from "./source.ts";

export const V0 = { endpoint: "https://v0.app/api/mcp", scope: "mcp" };
const PLACE: Place = { id: "v0", name: "v0" };

type Message = { id: string; role: string; content?: string; createdAt: string; finishReason?: string | null; parts?: unknown[] };
type Question = { id: string; question: string; options: string[]; multiSelect: boolean };

/** v0's tools answer `{ success, data, message }`. */
const data = (r: any) => (r && typeof r === "object" && "data" in r ? r.data : r);

export class V0Source implements Builder {
  readonly agent = "v0" as const;
  readonly name = "v0";
  private readonly mcp: McpClient;
  constructor(mcp: McpClient) { this.mcp = mcp; }

  async places(): Promise<Place[]> { return [PLACE]; }

  async threads(): Promise<Thread[]> {
    const r = data(await this.mcp.call("chats.list", { limit: 50, orderBy: "updatedAt", orderDirection: "desc" }));
    return (r?.chats ?? []).filter((c: any) => typeof c?.id === "string").map((c: any): Thread => ({
      id: c.id, title: typeof c.title === "string" && c.title ? c.title : null, place: PLACE.id, createdAt: c.createdAt, updatedAt: c.updatedAt ?? c.createdAt,
    }));
  }

  async read(t: Thread): Promise<Reading> {
    const r = data(await this.mcp.call("messages.list", { chatId: t.id, limit: 30 }));
    const messages: Message[] = (r?.messages ?? []).filter((m: any) => typeof m?.id === "string");
    const replies = repliesOf(messages);
    const oldest = messages.filter((m) => m.role === "user").at(-1);
    const first = oldest ? { text: oldest.content ?? "", at: oldest.createdAt, complete: !r?.cursor } : null;
    // The newest message is the latest turn's answer; the user's words with none after them yet are a turn starting.
    const last = messages[0];
    if (!last) return { status: "idle", replies, progress: null, ask: null, first };
    if (last.role !== "assistant") return { status: "running", replies, progress: null, ask: null, first, runningSince: last.createdAt };
    if (last.finishReason === null || last.finishReason === undefined) return { status: "running", replies, progress: null, ask: null, first, runningSince: last.createdAt };
    const ask = last.finishReason === "tool-calls" ? askOf(last) : null;
    return { status: ask ? "waiting" : statusOf(last.finishReason), replies, progress: null, ask, first };
  }

  async send(t: Thread, message: string): Promise<void> {
    await this.mcp.call("messages.sendAsync", { chatId: t.id, message });
  }

  async answer(t: Thread, _reading: Reading, ask: Ask, words: string): Promise<void> {
    const task = ask.plan
      ? { type: "plan-exit-response", status: goAhead(words) ? "approved" : "request-changes", content: words }
      : { type: "answered-questions", answers: (ask.questions ?? []).map((q) => answerTo(q, words)) };
    await this.mcp.call("messages.resolveAsync", { chatId: t.id, task });
  }

  async start(_place: string, message: string, opts: { title?: string }): Promise<string> {
    const r = data(await this.mcp.call("chats.createAsync", { message, privacy: "private", ...(opts.title ? { title: opts.title } : {}) }));
    if (typeof r?.chatId !== "string") throw new Error("no chat was made");
    return r.chatId;
  }

  followUpRefusal(r: Reading): string | null {
    if (r.ask?.kind === "approval") return "v0 is waiting for you to allow something, which is answered in v0. Answer it there, then ask again.";
    if (r.status === "running") return "v0 is still working on the last message. Ask again when it's done.";
    return null;
  }
}

function statusOf(reason: string): ItemStatus {
  if (/abort|cancel|stop-?requested|interrupted/i.test(reason)) return "cancelled";
  if (/error|fail|content-filter|length/i.test(reason)) return "failed";
  return "completed";
}

/** What a turn that stopped to ask waits on, from its last agent action or tool call; null when it asks nothing. */
function askOf(m: Message): Ask | null {
  const parts = (m.parts ?? []).filter((p): p is Record<string, any> => !!p && typeof p === "object");
  for (const p of [...parts].reverse()) {
    if (p.type === "agent-action" && p.name === "ask_user_questions") {
      const questions: Question[] = (p.data?.questions ?? []).filter((q: any) => typeof q?.id === "string" && typeof q?.question === "string").map((q: any) => ({
        id: q.id, question: q.question, multiSelect: !!q.multiSelect,
        options: (q.options ?? []).map((o: any) => o?.label).filter((l: unknown): l is string => typeof l === "string" && !!l),
      }));
      if (!questions.length) continue;
      const said = questions.map((q) => `${q.question}${q.options.length ? ` (${q.options.join(", ")})` : ""}`).join(" Then: ");
      return { id: m.id, kind: "input", question: `v0 asks: ${said}`, questions,
        choices: questions.length === 1 && !questions[0]!.multiSelect && questions[0]!.options.length >= 2 ? [...questions[0]!.options] : null };
    }
    if (p.type === "agent-action" && p.name === "exit_plan_mode") {
      const plan = String(p.data?.summary || p.data?.plan || "").trim();
      return { id: m.id, kind: "input", plan: true, choices: null,
        question: plan ? `v0 has a plan ready and asks whether to go ahead with it: ${plan.slice(0, 3000)}` : "v0 has a plan ready and asks whether to go ahead with it." };
    }
    if (p.type === "tool-call" && Array.isArray(p.suggestedPermissions) && p.suggestedPermissions.length)
      return { id: m.id, kind: "approval", choices: null, question: "v0 wants your permission to run a tool. It's answered in v0." };
    if (p.type === "agent-action")
      return { id: m.id, kind: "approval", choices: null, question: "v0 is waiting for you to set something up in v0." };
  }
  return null;
}

/** The words said, as an answer to one of v0's questions: the options they name, else the words themselves. */
export function answerTo(q: Question, words: string): { questionId: string; questionText: string; selectedLabels: string[]; customText?: string } {
  const plain = (s: string) => ` ${s.toLowerCase().replace(/\(recommended\)/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const said = plain(words);
  const exact = q.options.find((o) => o === words.trim()) ?? q.options.find((o) => plain(o) === said);
  const named = exact ? [exact] : q.options.filter((o) => plain(o).trim() && said.includes(plain(o)));
  const picked = q.multiSelect ? named : named.length === 1 ? named : [];
  return { questionId: q.id, questionText: q.question, selectedLabels: picked, ...(picked.length ? {} : { customText: words }) };
}

/** Each reply with the words that asked for it: messages newest first in, replies newest first out. */
function repliesOf(messages: Message[]): PastReply[] {
  const out: PastReply[] = [];
  let prompt: Message | null = null;
  for (const m of [...messages].reverse()) {
    if (m.role === "user") { prompt = m; continue; }
    const text = (m.content ?? "").trim();
    if (m.role !== "assistant" || !text || m.finishReason === null || m.finishReason === undefined) continue;
    out.push({ runId: prompt?.id ?? null, messageId: m.id, at: m.createdAt, text: cut(text), prompt: typeof prompt?.content === "string" ? cut(prompt.content) : null });
  }
  return out.reverse();
}
