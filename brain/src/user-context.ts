// The user's own context file (CONTEXT.md / AGENTS.md): what they want both models to know on every call, in their own
// Markdown, whatever it says (their projects, what a word means to them, how they like answers). Kept on their brain
// (the store's `context_file` key), demo mode or not, beside the vocabulary.
//
// Only the user writes it, through `PUT /api/context`: no tool, and so nothing a thread's report says, can change it.
// The prompts give it inside <user_context> with no tag of their blocks (prompts.ts `userContextNote`), and it never
// overrides what the code enforces (readbacks, confirmations, tap gates). Pure: no Node or Cloudflare imports.
import type { Store } from "./store.ts";

export type UserContextFile = { v: number; text: string; savedAt: number };

/** Where the store keeps it. */
export const STORE_KEY = "context_file";
/**
 * The longest file, in UTF-16 code units (JavaScript's `length`): about 4,000 tokens, room for a substantial AGENTS.md
 * that both models' instructions carry on every call without crowding out the briefing and the threads' reports.
 */
export const CONTEXT_MAX_CHARS = 16_000;
export const NO_CONTEXT: UserContextFile = { v: 0, text: "", savedAt: 0 };
/** A save refused because the file changed since it was opened (409). */
export const CONTEXT_CHANGED = "Your context file changed somewhere else.";

/** The file as kept (nothing kept, or unreadable: none). */
export function contextOf(store: Pick<Store, "get">): UserContextFile {
  try {
    const kept = JSON.parse(store.get(STORE_KEY) ?? "null");
    return kept && typeof kept.text === "string" && Number.isInteger(kept.v) && typeof kept.savedAt === "number" ? { v: kept.v, text: kept.text, savedAt: kept.savedAt } : NO_CONTEXT;
  } catch {
    return NO_CONTEXT;
  }
}

/** Text as it's kept: line endings as `\n`, nothing blank at the end; the rest exactly as written. */
export const normalized = (text: string) => text.replace(/\r\n?/g, "\n").trimEnd();

const answer = (f: UserContextFile) => ({ ...f, maxChars: CONTEXT_MAX_CHARS });

/**
 * `GET /api/context` and `PUT /api/context {text, ifV?}`, for the brain's server and the cloud's object alike, each
 * answered `{v, text, savedAt, maxChars}`. A save bumps `v`; one that changes nothing changes nothing (a retry, too). With
 * `ifV`, the version it was opened at, a save over a file changed since is 409 with the file as it is now.
 */
export async function contextRoute(store: Store, req: Request, path: string, body: () => Promise<unknown>, now = Date.now()): Promise<{ status: number; body: unknown } | null> {
  if (req.method === "GET" && path === "/api/context") return { status: 200, body: answer(contextOf(store)) };
  if (req.method !== "PUT" || path !== "/api/context") return null;
  // The body first: read and written with nothing between, so two phones' saves at once can't both pass `ifV`.
  const b = ((await body().catch(() => null)) ?? {}) as { text?: unknown; ifV?: unknown };
  if (typeof b.text !== "string") return { status: 400, body: { error: "text must be a string", code: "bad_request" } };
  if (b.ifV !== undefined && b.ifV !== null && (!Number.isInteger(b.ifV) || (b.ifV as number) < 0)) return { status: 400, body: { error: "ifV must be the version it was opened at", code: "bad_request" } };
  const text = normalized(b.text);
  if (text.length > CONTEXT_MAX_CHARS) return { status: 400, body: { error: `at most ${CONTEXT_MAX_CHARS} characters`, code: "too_long", maxChars: CONTEXT_MAX_CHARS } };
  const current = contextOf(store);
  if (text === current.text) return { status: 200, body: answer(current) };
  if (typeof b.ifV === "number" && b.ifV !== current.v) return { status: 409, body: { error: CONTEXT_CHANGED, code: "conflict", ...answer(current) } };
  const saved = { v: current.v + 1, text, savedAt: now };
  store.set(STORE_KEY, JSON.stringify(saved));
  return { status: 200, body: answer(saved) };
}

/**
 * The file as a header carries it (the cloud's brain to its Demo object, with a demo call's start): base64 of its UTF-8,
 * so any text fits a header's characters.
 */
export function contextHeader(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** A header's file (`contextHeader`); none when there's none or it can't be read. */
export function contextFromHeader(value: string | null): string {
  if (!value) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
}
