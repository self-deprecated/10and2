// What a session's kept rows save, and that they never change what's read: OpenCode's rows (opencode/db.ts `messages`)
// brought up to date from what an earlier read kept are always what reading all of them gives.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messages, nothingKept, view, withDb } from "../src/opencode/db.ts";
import type { Kept } from "../src/opencode/db.ts";
import { FakeDb } from "./fixtures/opencode/db.ts";
import { removeDir } from "./fixtures/platform.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "driver-opencode-rows-")), f = new FakeDb(join(root, "opencode.db"));
  f.db.exec("PRAGMA synchronous=OFF"); // Thousands of small writes, each waiting for the disk otherwise.
  // Whatever else a test opens in the folder is closed first: Windows won't delete a file that's open.
  const opened: { close(): void }[] = [f];
  t.after(() => { for (const o of opened) o.close(); removeDir(root); });
  return { root, f, opened };
}
/** A database whose reads count the rows of messages and parts they return. */
function counting(db: DatabaseSync) {
  const count = { rows: 0 };
  const counted = { prepare: (sql: string) => {
    const s = db.prepare(sql);
    return { get: (...a: any[]) => s.get(...a), all: (...a: any[]) => { const rows = s.all(...a); count.rows += rows.length; return rows; } };
  } } as unknown as DatabaseSync;
  return { db: counted, count };
}
/** Reads with `kept`, checks it against a full read, and says how many rows it took. */
function same(db: DatabaseSync, id: string, kept: Kept, why: string, now?: number): number {
  const c = counting(db), read = messages(c.db, id, kept, now), full = messages(db, id);
  assert.deepEqual(read, full, why);
  assert.deepEqual(view(read.messages, read.parts), view(full.messages, full.parts), why);
  return c.count.rows;
}
const text = (s: string) => JSON.stringify({ type: "text", text: s });

test("a change to a long session reads the rows written since, not all of them", (t) => {
  const { f } = setup(t), id = f.session({ directory: "/x" }), at = Date.now() - 100_000;
  for (let i = 0; i < 200; i++) f.assistant(id, f.user(id, `Ask ${i}`, { at: at + i * 10 }), { text: `Reply ${i}`, at: at + i * 10 + 5 });
  const kept = nothingKept();
  assert.equal(same(f.db, id, kept, "first"), 200 * 6, "all of it at first");
  const u = f.user(id, "One more", { at: at + 50_000 });
  // The new message and its part, and the newest already read, whose millisecond a later write could share.
  assert.ok(same(f.db, id, kept, "a new message") < 10);
  f.assistant(id, u, { text: "Done", at: at + 50_000 });
  assert.ok(same(f.db, id, kept, "written in the same millisecond") < 10);
  const part = f.db.prepare("SELECT id FROM part WHERE session_id = ? ORDER BY id LIMIT 1 OFFSET 3").get(id) as { id: string };
  f.db.prepare("UPDATE part SET data = ?, time_updated = ? WHERE id = ?").run(text("Edited"), at + 60_000, part.id);
  assert.ok(same(f.db, id, kept, "an old part edited") < 10);
});

test("a clock set back, a row deleted as another is added, and another database in its place are all noticed", (t) => {
  const { root, f, opened } = setup(t), id = f.session({ directory: "/x" }), at = Date.now();
  const u = f.user(id, "Ask", { at }), a = f.assistant(id, u, { text: "Reply", at: at + 10 });
  const kept = nothingKept(); same(f.db, id, kept, "first");
  const reply = f.db.prepare("SELECT id FROM part WHERE message_id = ? AND json_extract(data,'$.type') = 'text'").get(a.id) as { id: string };
  f.db.prepare("UPDATE part SET data = ?, time_updated = ? WHERE id = ?").run(text("Edited an hour ago"), at - 3_600_000, reply.id);
  same(f.db, id, kept, "an edit dated before the newest row", at - 3_600_000);
  f.db.prepare("UPDATE part SET data = ? WHERE id = ?").run(text("Edited again"), reply.id);
  same(f.db, id, kept, "edited again in that same millisecond, still behind the newest row");
  f.db.prepare("DELETE FROM part WHERE id = ?").run(reply.id);
  f.db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run("prt_0", a.id, id, at, at - 7_200_000, text("Another"));
  same(f.db, id, kept, "one deleted, one added, both dated before the newest");

  const other = new FakeDb(join(root, "other.db")); opened.push(other);
  other.session({ id, directory: "/x" }); other.assistant(id, other.user(id, "Ask", { at: at - 500 }), { text: "Restored", at: at - 400 });
  withDb(other.path, (db) => same(db, id, kept, "an older copy put back"));
  other.db.prepare("DELETE FROM session WHERE id = ?").run(id);
  withDb(other.path, (db) => { same(db, id, kept, "the session deleted"); assert.equal(messages(db, id, kept).messages.length, 0); });
});

test("a read while OpenCode is mid-write, or has the database locked, loses nothing the next one needs", (t) => {
  const { f, opened } = setup(t), id = f.session({ directory: "/x" }), kept = nothingKept();
  const u = f.user(id, "Ask"), a = f.assistant(id, u, { text: "Reply" });
  const reader = new DatabaseSync(f.path, { readOnly: true }); 
  same(reader, id, kept, "first");
  f.db.exec("BEGIN IMMEDIATE");
  f.assistant(id, u, { text: "Not committed yet" });
  same(reader, id, kept, "mid-write");
  assert.equal(messages(reader, id, kept).messages.length, 2);
  f.db.exec("COMMIT");
  same(reader, id, kept, "committed");
  assert.equal(messages(reader, id, kept).messages.length, 3);

  reader.close(); f.db.exec("PRAGMA journal_mode=DELETE"); // Without a write-ahead log a writer shuts readers out.
  const shut = new DatabaseSync(f.path, { readOnly: true }); opened.push(shut);
  f.db.exec("BEGIN EXCLUSIVE");
  f.db.prepare("DELETE FROM message WHERE id = ?").run(a.id);
  f.user(id, "Asked while locked");
  assert.throws(() => messages(shut, id, kept), /locked/);
  f.db.exec("COMMIT");
  same(shut, id, kept, "unlocked");
});

/** The same sequence for a seed, every run (mulberry32). */
const random = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

test("over random inserts, edits, deletes, reverts, prunes and clock steps, what's kept reads as all of it does", (t) => {
  for (const seed of [1, 2, 3, 4]) {
    const { f } = setup(t), rnd = random(seed), id = f.session({ directory: "/x" }), kept = nothingKept();
    const pick = (table: string) => { const ids = f.db.prepare(`SELECT id FROM ${table} WHERE session_id = ? ORDER BY id`).all(id) as { id: string }[]; return ids[Math.floor(rnd() * ids.length)]?.id ?? null; };
    let clock = Date.now(), last = f.user(id, "Start", { at: clock });
    f.assistant(id, last, { text: "Started", at: clock });
    for (let i = 0; i < 400; i++) {
      // Most writes share a millisecond with the one before or follow it closely; now and then the clock steps back.
      const step = rnd(); clock += step < 0.5 ? 0 : step < 0.97 ? Math.ceil(rnd() * 40) : -Math.ceil(rnd() * 5000);
      // Several writes can land between two reads.
      for (let n = Math.ceil(rnd() * 3); n > 0; n--) {
        const r = rnd(), part = pick("part"), message = pick("message");
        if (r < 0.3) f.db.prepare("UPDATE part SET data = ?, time_updated = ? WHERE id = ?").run(text(`Edit ${i}.${n}`), clock, part);
        else if (r < 0.45) last = f.user(id, `Ask ${i}.${n}`, { at: clock, ...(rnd() < 0.2 ? { synthetic: "Added by OpenCode" } : {}) });
        else if (r < 0.65) f.assistant(id, last, { text: `Reply ${i}.${n}`, at: clock, completed: rnd() < 0.8, summary: rnd() < 0.1, ...(rnd() < 0.2 ? { question: [{ question: "Which?", options: [] }] } : {}) });
        else if (r < 0.75) f.db.prepare("UPDATE message SET data = json_set(data, '$.finish', ?), time_updated = ? WHERE id = ?").run(rnd() < 0.5 ? "stop" : "tool-calls", clock, message);
        else if (r < 0.82) f.db.prepare("DELETE FROM part WHERE id = ?").run(part);
        else if (r < 0.87) f.db.prepare("DELETE FROM message WHERE id = ?").run(message);
        // An id that sorts before the others, as an import's can.
        else if (r < 0.92 && message) f.db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(`prt_0${i}.${n}`, message, id, clock, clock, text(`Early ${i}.${n}`));
        // Compaction prunes many tool parts at once.
        else if (r < 0.95) f.db.prepare("UPDATE part SET data = json_set(data, '$.state.time.compacted', ?), time_updated = ? WHERE session_id = ? AND id > ?").run(clock, clock, id, part);
        // A revert removes a message and all after it.
        else if (rnd() < 0.3) f.db.prepare("DELETE FROM message WHERE session_id = ? AND id >= ?").run(id, message);
      }
      same(f.db, id, kept, `seed ${seed}, step ${i}`, clock);
    }
  }
});
