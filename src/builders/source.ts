// What the builder adapter (adapter.ts) needs from one app builder, reached through its own MCP server: Lovable's
// (lovable.ts) and v0's (v0.ts). Each is about how that builder lists, reads, sends, answers and starts; the adapter
// keeps everything else the same for both (polling, settle and snooze, keys that never send twice, the policy).
import type { ItemStatus, PastReply } from "../contract.ts";

/** A builder's own thread: a Lovable project (one chat each), a v0 chat. */
export type Thread = {
  id: string;
  /** Its name, or null when the builder hasn't named it yet. */
  title: string | null;
  /** The place it belongs to (a Lovable workspace; v0 has one). */
  place: string;
  createdAt: string;
  /** When the builder says it last changed; Lovable's moves only with an edit, so a chat-only turn doesn't move it. */
  updatedAt: string;
};

/** A question the thread waits on. `input`: 10 & 2 can answer it (a plan to go ahead with, a question); `approval`: never. */
export type Ask = {
  id: string;
  kind: "input" | "approval";
  /** Said as is: "Lovable has a plan ready…", "v0 asks: …". */
  question: string;
  /** The one question's options, when it asks one with two or more. */
  choices: string[] | null;
  plan?: boolean;
  /** A builder's questions with their options, for matching the words said to them. */
  questions?: { id: string; question: string; options: string[]; multiSelect: boolean }[];
};

/** A thread as last read: how its latest turn stands, its replies (newest first), and its first ask. */
export type Reading = {
  status: ItemStatus;
  replies: PastReply[];
  /** While a turn runs, its latest note. */
  progress: string | null;
  ask: Ask | null;
  first: { text: string; at: string; complete: boolean } | null;
  /** When the turn still going took the user's words. */
  runningSince?: string;
};

export type Place = { id: string; name: string };

export interface Builder {
  readonly agent: "lovable" | "v0";
  /** Its own name, as said ("Lovable"). */
  readonly name: string;
  places(): Promise<Place[]>;
  threads(places: Place[]): Promise<Thread[]>;
  read(thread: Thread): Promise<Reading>;
  send(thread: Thread, message: string): Promise<void>;
  /** Answers `ask` (an `input` one) with the words said, mapped to its options where they name one. */
  answer(thread: Thread, reading: Reading, ask: Ask, words: string): Promise<void>;
  /** New work in a place; resolves with the new thread's id. */
  start(place: string, message: string, opts: { plan: boolean; title?: string }): Promise<string>;
  /** Why a follow-up can't go to the thread as last read, in words the brain may say; null when it can. */
  followUpRefusal(reading: Reading): string | null;
}

/** A reply's words as said: no markup, at most this many characters. */
export const REPLY_CHARS = 20_000;
export const cut = (s: string, n = REPLY_CHARS) => (s.length > n ? `${s.slice(0, n)}…` : s);
