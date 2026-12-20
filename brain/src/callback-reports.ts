// Report reads shared by a ring, its Answer and a pending briefing refresh in the same brain.
// Only a ring asks to keep a completed read. A new snapshot, expiry or failure requires a fresh read.
import type { Adapter, Report, WorkItem } from "./adapter.ts";
import type { Seen } from "./store.ts";

export function watermark(item?: WorkItem): Seen {
  return { runAt: item?.lastRunAt ? Date.parse(item.lastRunAt) : 0, question: item?.questionId ?? null };
}

const MAX_REPORTS = 32;
const REPORT_TTL_MS = 90_000;

export class CallbackReports {
  private readonly entries = new Map<string, { promise: Promise<Report>; expires: number; keep: boolean; done: boolean }>();

  private readonly adapter: Adapter;
  private readonly now: () => number;

  constructor(adapter: Adapter, now = Date.now) {
    this.adapter = adapter;
    this.now = now;
  }

  read(item: WorkItem, use: "briefing" | "answer"): Promise<Report>;
  read(item: WorkItem, use: "ring"): Promise<Report> | undefined;
  read(item: WorkItem, use: "briefing" | "ring" | "answer"): Promise<Report> | undefined {
    const seen = watermark(item);
    // updatedAt and status also distinguish progress and questions from older connectors without run or question IDs.
    const key = JSON.stringify([item.id, seen.runAt, seen.question, item.updatedAt, item.status, item.pendingQuestion]);
    const now = this.now();
    const prev = this.entries.get(key);
    if (prev && prev.expires > now && (!prev.done || use !== "briefing")) {
      if (use === "ring") prev.keep = true;
      return prev.promise;
    }
    this.entries.delete(key);
    if (this.entries.size >= MAX_REPORTS) {
      // Keep outstanding reads joinable even when several waits become ready together. Only speculate within the cap.
      const oldest = [...this.entries].find(([, e]) => e.done || e.expires <= now);
      if (oldest) this.entries.delete(oldest[0]);
      else return use === "ring" ? undefined : this.adapter.report(item.id);
    }
    const promise = this.adapter.report(item.id);
    const keep = use === "ring" || (!!prev?.keep && prev.expires > now);
    const entry = { promise, expires: now + REPORT_TTL_MS, keep, done: false };
    this.entries.set(key, entry);
    const forget = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    promise.then((report) => {
      entry.done = true;
      if (!report || !entry.keep) forget();
    }, forget);
    return promise;
  }
}
