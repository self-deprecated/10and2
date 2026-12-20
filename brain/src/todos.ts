// User tasks and notes ("To do" in the app): captured by voice mid-drive or at the phone, stored in the brain's SQLite
// so they work even when every computer is offline. Combines one account-scoped collection of tasks (checkable) and
// notes (lasting references) with immutable spoken quotes, thread/call provenance, 7-day soft-delete, revision checks,
// and per-change Undo snapshots.
import { randomBytes } from "node:crypto";

export const TODO_PREFIX = "T-";
export const TODO_CHANGE_PREFIX = "TC-";
export const TODO_TITLE_MAX = 500;
export const TODO_NOTE_MAX = 2000;
export const TODO_QUOTE_MAX = 600;
export const TODO_PROJECT_MAX = 100;
/** How long soft-deleted items stay in the Deleted fold and can be put back (7 days). */
export const TODO_DELETED_KEPT_MS = 7 * 86_400_000;
/** How many items the voice reads aloud at once before asking "Want the rest?". */
export const TODO_VOICE_PAGE = 3;
/** How many open items ride in each call's backend instructions as data. */
export const TODO_PROMPT_MAX = 20;

export type TodoKind = "task" | "note";
export type TodoDoneVia = "tap" | "voice" | "sent";
export type TodoChangeAction = "add" | "change" | "done" | "reopen" | "remove" | "restore" | "sent";

export type TodoItem = {
  id: string;
  revision: number;
  kind: TodoKind;
  title: string;
  note: string | null;
  done: boolean;
  doneAt: number | null;
  doneVia: TodoDoneVia | null;
  sentTo: string | null;
  deletedAt: number | null;
  threadId: string | null;
  threadName: string | null;
  project: string | null;
  callId: string | null;
  callAt: number | null;
  quote: string | null;
  createdAt: number;
  updatedAt: number;
};

export type TodoChange = {
  id: string;
  todoId: string;
  conversationId: string | null;
  action: TodoChangeAction;
  title: string;
  kind: TodoKind;
  threadId: string | null;
  threadName: string | null;
  before: TodoItem | null;
  after: TodoItem | null;
  at: number;
};

export type TodoCallEvent = {
  id: string;
  action: TodoChangeAction;
  title: string;
  kind: TodoKind;
};

export const newTodoId = () => `${TODO_PREFIX}${randomBytes(5).toString("hex")}`;
export const newTodoChangeId = () => `${TODO_CHANGE_PREFIX}${randomBytes(5).toString("hex")}`;

/** One clean trimmed line for a title (newlines collapsed, bounded). */
export function cleanTodoTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, TODO_TITLE_MAX);
}

/** Optional multi-line note body (line breaks preserved, trimmed, bounded). */
export function cleanTodoNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\r\n/g, "\n").trim().slice(0, TODO_NOTE_MAX);
  return trimmed ? trimmed : null;
}

/** Immutable original spoken excerpt captured from the user's turn. */
export function cleanTodoQuote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\s+/g, " ").trim().slice(0, TODO_QUOTE_MAX);
  return trimmed ? trimmed : null;
}

/** Canonical project name (whitespace collapsed, trailing ", on <machine>" stripped, "No project" -> null, bounded). */
export function cleanTodoProject(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\s+/g, " ").trim().replace(/,\s*on\s+[^,]+$/i, "").trim().slice(0, TODO_PROJECT_MAX);
  if (!trimmed || trimmed.toLowerCase() === "no project") return null;
  return trimmed;
}

/** Derive a clean project name from a thread (preferring `project` over `group`, ignoring T3's "No project" bucket). */
export function projectFromThread(item: { project?: string | null; group?: string | null }): string | null {
  return cleanTodoProject(item.project ?? item.group ?? null);
}

/** Deduplicated, case-insensitively sorted list of canonical project names (excluding empty and "No project"). */
export function todoProjects(sources: (string | null | undefined)[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of sources) {
    const cleaned = cleanTodoProject(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) seen.set(key, cleaned);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function parseTodoKind(raw: unknown): TodoKind {
  return raw === "note" ? "note" : "task";
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const GENERIC_TODO_REFS = new Set(["that", "it", "this", "that one", "this one"]);
/** Whether `raw` is a generic deictic reference ("that", "that one.", "this one") using `matchTodo`'s normalization. */
export const isGenericTodoRef = (raw: string) => GENERIC_TODO_REFS.has(norm(raw));
/** Normalized words helper shared by todo matching and undo guards. */
export const normTodoRef = norm;
const STOP = new Set(["the", "a", "an", "my", "one", "item", "task", "note", "todo", "to", "do", "list", "that", "this", "it", "for", "about", "on", "of", "in"]);
const tokens = (s: string) => norm(s).split(" ").filter((w) => w.length >= 2 && !STOP.has(w));

/** Parse a spoken ordinal ("first", "second", "third", "the 2nd one", "last") into a 0-based index, or null. */
export function parseOrdinal(raw: string, length: number): number | null {
  if (length <= 0) return null;
  const s = norm(raw);
  if (/^(the )?(first|1st|one|1)( one)?$/.test(s)) return 0;
  if (/^(the )?(second|2nd|two|2)( one)?$/.test(s)) return length >= 2 ? 1 : null;
  if (/^(the )?(third|3rd|three|3)( one)?$/.test(s)) return length >= 3 ? 2 : null;
  if (/^(the )?(fourth|4th|four|4)( one)?$/.test(s)) return length >= 4 ? 3 : null;
  if (/^(the )?(fifth|5th|five|5)( one)?$/.test(s)) return length >= 5 ? 4 : null;
  if (/^(the )?(last|latest|newest)( one)?$/.test(s)) return length - 1;
  return null;
}

export type TodoMatchResult =
  | { match: TodoItem }
  | { ambiguous: TodoItem[] }
  | { none: true };

/**
 * Match a user's reference (`T-...`, ordinal against last spoken list, "that"/"it" against last touched item, or
 * keywords across title, note, threadName, and immutable spoken quote). Never guesses when two items match equally.
 */
export function matchTodo(
  items: TodoItem[],
  query: string,
  opts?: { lastSpokenIds?: string[]; lastTouchedId?: string | null },
): TodoMatchResult {
  const q = query.trim();
  if (!q) return { none: true };

  // 1. Exact id (T-...)
  const byId = items.find((it) => it.id.toLowerCase() === q.toLowerCase());
  if (byId) return { match: byId };

  // 2. "that" / "it" / "the last one" when one item was just touched or spoken
  const n = norm(q);
  if (["that", "it", "this", "that one", "this one"].includes(n)) {
    if (opts?.lastTouchedId) {
      const hit = items.find((it) => it.id === opts.lastTouchedId);
      if (hit) return { match: hit };
    }
    if (opts?.lastSpokenIds?.length === 1) {
      const hit = items.find((it) => it.id === opts.lastSpokenIds![0]);
      if (hit) return { match: hit };
    }
    if (items.length === 1) return { match: items[0] };
    return items.length > 1 ? { ambiguous: items.slice(0, 4) } : { none: true };
  }

  // 3. Ordinal against the list last read aloud
  if (opts?.lastSpokenIds?.length) {
    const idx = parseOrdinal(q, opts.lastSpokenIds.length);
    if (idx !== null) {
      const id = opts.lastSpokenIds[idx];
      const hit = items.find((it) => it.id === id);
      if (hit) return { match: hit };
    }
  }

  // 4. Exact normalized title match
  const exact = items.filter((it) => norm(it.title) === n);
  if (exact.length === 1) return { match: exact[0] };
  if (exact.length > 1) return { ambiguous: exact };

  // 5. Substring match across title, note, threadName, and quote
  const hay = (it: TodoItem) => norm([it.title, it.note ?? "", it.threadName ?? "", it.project ?? "", it.quote ?? ""].join(" "));
  const sub = items.filter((it) => n.length >= 2 && hay(it).includes(n));
  if (sub.length === 1) return { match: sub[0] };
  if (sub.length > 1) return { ambiguous: sub };

  // 6. Token overlap (every meaningful query word present)
  const qToks = tokens(q);
  if (!qToks.length) return { none: true };
  const allTok = items.filter((it) => {
    const h = hay(it);
    return qToks.every((w) => h.includes(w));
  });
  if (allTok.length === 1) return { match: allTok[0] };
  if (allTok.length > 1) return { ambiguous: allTok };

  // 7. Partial token overlap (>= 1 token) ranked by count — only returns a match if strictly unique top score
  const scored = items
    .map((it) => {
      const h = hay(it);
      const hits = qToks.filter((w) => h.includes(w)).length;
      return { it, hits };
    })
    .filter((s) => s.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  if (!scored.length) return { none: true };
  const top = scored.filter((s) => s.hits === scored[0].hits).map((s) => s.it);
  return top.length === 1 ? { match: top[0] } : { ambiguous: top };
}

/** Filter items matching a free-text query across title, note, threadName, project, or immutable quote. */
export function filterTodosByQuery(items: TodoItem[], query: string): TodoItem[] {
  const q = norm(query);
  if (!q) return items;
  const qToks = tokens(query);
  return items.filter((it) => {
    const h = norm([it.title, it.note ?? "", it.threadName ?? "", it.project ?? "", it.quote ?? ""].join(" "));
    if (h.includes(q)) return true;
    return qToks.length > 0 && qToks.every((w) => h.includes(w));
  });
}

/** Short spoken wording that preserves distinguishing details (numbers, negations, identifiers). */
export function spokenTodoLabel(item: Pick<TodoItem, "title" | "note">): string {
  const t = item.title.trim();
  const n = item.note?.trim();
  if (n && t.length < 70 && !t.toLowerCase().includes(n.toLowerCase().slice(0, 24))) {
    const combined = `${t} — ${n}`;
    return combined.length <= 160 ? combined : `${combined.slice(0, 157).replace(/\s+\S*$/, "")}…`;
  }
  return t.length <= 160 ? t : `${t.slice(0, 157).replace(/\s+\S*$/, "")}…`;
}

/** Proactive resurfacing line when a thread comes up in a call (`details` / `rundown`). */
export function threadTodoClause(items: TodoItem[], threadId: string): string | null {
  const mine = items.filter((it) => !it.deletedAt && !it.done && it.threadId === threadId);
  if (!mine.length) return null;
  if (mine.length === 1) return `One thing on your list is about this: ${spokenTodoLabel(mine[0])}.`;
  if (mine.length === 2) return `Two things on your list are about this: ${spokenTodoLabel(mine[0])}; and ${spokenTodoLabel(mine[1])}.`;
  return `${mine.length} things on your list are about this, including ${spokenTodoLabel(mine[0])}.`;
}
