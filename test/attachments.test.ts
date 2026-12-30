// Files sent with a message (docs/launch/attachments.md): kept here by the hash of their bytes, a stretch at a time, and
// over a real link from the brain to the coding app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { attachConnectors, RemoteAdapter } from "../brain/src/connectors.ts";
import { Machines } from "../brain/src/machines.ts";
import type { Action, Attachment } from "../src/contract.ts";
import { Attachments } from "../src/attachments.ts";
import { Ledger } from "../src/ledger.ts";
import { Link } from "../src/link.ts";
import { Local } from "../src/local.ts";
import { parsePolicy } from "../src/policy.ts";
import { actionOf, tools } from "../src/protocol.ts";
import { parseSchedule } from "../src/schedules.ts";
import { FakeAdapter, item } from "./fakes.ts";
import { removeDir } from "./fixtures/platform.ts";

const idOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const folder = () => mkdtempSync(join(tmpdir(), "attachments-"));
const fresh = (t: { after(f: () => void): void }) => {
  const dir = folder(); t.after(() => removeDir(dir));
  const root = join(dir, "attachments"), kept = new Attachments("device", root);
  return { root, kept, dir: join(root, createHash("sha256").update("device").digest("hex").slice(0, 32)) };
};

test("a file is kept by its hash, a stretch at a time, whatever's lost or sent twice", async (t) => {
  const { dir, kept } = fresh(t);
  const bytes = randomBytes(3000), id = idOf(bytes), of = (from: number, to: number) => bytes.subarray(from, to);
  assert.equal(kept.put(id, 3000, 0, of(0, 1000)), 1000);
  assert.equal(kept.put(id, 3000, 2000, of(2000, 3000)), 1000, "a stretch missing before it: go on from there");
  assert.equal(await kept.read(id), null, "not whole yet");
  assert.equal(kept.put(id, 3000, 1000, of(1000, 2000)), 2000);
  assert.equal(kept.put(id, 3000, 1000, of(1000, 2000)), 2000, "the same stretch again");
  assert.equal(kept.put(id, 3000, 2000, of(2000, 3000)), 3000);
  assert.deepEqual(Buffer.from((await kept.read(id))!), bytes);
  assert.equal(kept.put(id, 3000, 0, of(0, 1000)), 3000, "all here already");
  if (process.platform !== "win32") assert.deepEqual([statSync(dir).mode & 0o777, statSync(join(dir, id)).mode & 0o777], [0o700, 0o600]);
  assert.equal(kept.missing([{ id, name: "a", type: "a/b", size: 3000 }]), undefined);
  assert.equal(kept.missing([{ id, name: "a", type: "a/b", size: 2999 }])?.name, "a");
});

test("a file that isn't what its id says, is too long, or names a path is never kept", async (t) => {
  const { dir, kept } = fresh(t);
  const bytes = randomBytes(10), id = idOf(bytes);
  assert.throws(() => kept.put(id, 10, 0, randomBytes(10)), /didn't arrive as it was sent/);
  assert.throws(() => kept.put(id, 10, 0, randomBytes(11)), /longer than it said/);
  for (const bad of ["../connector.db", id.toUpperCase(), id.slice(1), ""]) {
    assert.throws(() => kept.put(bad, 10, 0, bytes), /can't be taken/);
    assert.equal(await kept.read(bad), null);
  }
  for (const size of [0, -1, 1.5, (10 << 20) + 1]) assert.throws(() => kept.put(id, size, 0, bytes), /can't be taken/);
  assert.throws(() => kept.put(id, 10, 0, new Uint8Array()), /empty/);
  assert.deepEqual(readdirSync(dir), []);
});

test("a file goes after a day, half sent or whole", async (t) => {
  const { root, dir, kept } = fresh(t);
  const [old, half, fresh2] = [randomBytes(5), randomBytes(5), randomBytes(5)];
  kept.put(idOf(old), 5, 0, old);
  kept.put(idOf(half), 5, 0, half.subarray(0, 2));
  kept.put(idOf(fresh2), 5, 0, fresh2);
  const yesterday = new Date(Date.now() - 25 * 3_600_000);
  utimesSync(join(dir, idOf(old)), yesterday, yesterday);
  utimesSync(join(dir, `${idOf(half)}.part`), yesterday, yesterday);
  assert.equal(await kept.read(idOf(old)), null, "gone for a message before it's swept");
  kept.sweep();
  assert.deepEqual(readdirSync(dir), [idOf(fresh2)]);
  // Wanted again, it's kept another day.
  utimesSync(join(dir, idOf(fresh2)), new Date(Date.now() - 23 * 3_600_000), new Date(Date.now() - 23 * 3_600_000));
  kept.put(idOf(fresh2), 5, 0, fresh2);
  assert.ok(Date.now() - statSync(join(dir, idOf(fresh2))).mtimeMs < 60_000);
  // Another account's connection has none of it, and leaves none.
  const other = new Attachments("another", root);
  assert.equal(await other.read(idOf(fresh2)), null);
  assert.equal(await kept.read(idOf(fresh2)), null);
});

test("what's kept is bounded: 200 MB with those still arriving counted whole, and 100 files", (t) => {
  const { dir, kept } = fresh(t);
  const start = (n: number) => { const b = Buffer.from(`part ${n}`); kept.put(idOf(b), 1000, 0, b.subarray(0, 1)); };
  for (let n = 0; n < 30; n++) start(n);
  assert.equal(readdirSync(dir).length, 20, "20 of 10 MB each could still arrive");
  kept.forget();
  assert.throws(() => readdirSync(dir));
  for (let n = 0; n < 120; n++) { const b = Buffer.from(`whole ${n}`); kept.put(idOf(b), b.length, 0, b); }
  assert.equal(readdirSync(dir).length, 100);
});

test("an action names files only as they're allowed, and one without any is as it was", () => {
  const file: Attachment = { id: "a".repeat(64), name: "Screenshot.png", type: "image/png", size: 3 };
  const reply = { kind: "follow_up", itemId: "a", message: "Look." };
  assert.deepEqual(actionOf(reply), reply);
  assert.deepEqual(actionOf({ ...reply, attachments: [file] }), { ...reply, attachments: [file] });
  const profile = { name: "Build", workspace: "root", runtimeMode: "auto", interactionMode: "default" };
  assert.deepEqual((actionOf({ kind: "start_work", placeId: "p", message: "Look.", profile, attachments: [file] }) as any).attachments, [file]);
  const six = Array.from({ length: 6 }, (_, n) => ({ ...file, id: String(n).repeat(64) }));
  for (const bad of [[], six, [file, file], [{ ...file, path: "/etc/passwd" }], [{ ...file, name: "../x" }], [{ ...file, name: "a\\b" }], [{ ...file, id: "x" }], [{ ...file, size: 0 }], [{ ...file, type: "png" }], "a"]) {
    assert.throws(() => actionOf({ ...reply, attachments: bad }), /files can't be sent/);
  }
  assert.throws(() => actionOf({ kind: "settle", itemId: "a", attachments: [file] }));
  // Kept a day, and a schedule may be due later.
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const later = { v: 1, id: "R-1", action: { ...reply, attachments: [file] }, when: { at }, until: at };
  assert.equal(parseSchedule(later).refusal?.why, "Files can't be set up for later.");
  assert.deepEqual([tools(["follow_up"]), tools([], false, false, false, false, false, true)].map((l) => l.some((x) => x.name === "put_attachment")), [false, true]);
});

async function linked(t: { after(f: () => Promise<void> | void): void }, opts: { actions?: string[]; attaches?: boolean; store?: boolean } = {}) {
  const dir = folder(), token = "device", takes = opts.attaches !== false;
  const fake = new FakeAdapter([item("a")]) as FakeAdapter & { attaches?: boolean; prepare?: (a: Action, key: string) => Promise<string | null> };
  fake.attaches = takes;
  const remote = new RemoteAdapter("quartz", { timeoutMs: 2000 });
  const server = createServer((_q, r) => r.writeHead(404).end());
  const endpoint = attachConnectors(server, [{ name: "quartz", tokenSha256: idOf(Buffer.from(token)), adapter: remote }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/connector`;
  const policy = parsePolicy(JSON.stringify({ brain: url, projects: "*", actions: opts.actions ?? fake.actions, maxRuntimeMode: "full-access" }));
  const ledger = new Ledger(dir), attachments = new Attachments("device", join(dir, "attachments"));
  const link = new Link({ url, token, adapter: new Local([{ prefix: "", adapter: fake, retrySafe: true }], policy), ledger, ...(opts.store === false ? {} : { attachments }), log: () => {}, onFatal: () => {} });
  link.start();
  t.after(async () => {
    link.close(); endpoint.close(); await remote.close();
    await new Promise<void>((r) => server.close(() => r()));
    // Its database closed first: Windows won't delete one that's open.
    await ledger.close(); removeDir(dir);
  });
  await remote.list();
  const machines = new Machines([{ name: "quartz", adapter: remote }], () => {});
  return { fake, remote, machines, attachments, ledger };
}

test("over the link: a file larger than a stretch arrives whole, and the message that names it goes with it", async (t) => {
  const { machines, fake, attachments } = await linked(t);
  const bytes = randomBytes(1_300_000), id = idOf(bytes);
  const file = { id, name: "Screenshot.png", type: "image/png", size: bytes.length };
  const reply = { kind: "follow_up" as const, itemId: "quartz|a", message: "Look.", attachments: [file] };
  assert.equal(machines.attachmentRefusal("quartz|a"), null);

  // Named before it's here: nothing sent, and known, so the same key can still go.
  const early = await machines.execute(reply, "k1");
  assert.ok(!early.ok && !early.unknown && /no longer has “Screenshot\.png”/.test(early.error));
  await machines.putAttachment("quartz|a", id, bytes);
  await machines.putAttachment("quartz|a", id, bytes);
  assert.deepEqual(Buffer.from((await attachments.read(id))!), bytes);
  assert.deepEqual(await machines.execute(reply, "k1"), { ok: true });
  assert.deepEqual(fake.executed, [{ action: { ...reply, itemId: "a" }, key: "k1" }]);

  // The coding app won't take it: nothing recorded as a send, so nothing unsure.
  fake.prepare = async () => "T3 Code couldn't take that file. Nothing was sent.";
  assert.deepEqual(await machines.execute(reply, "k2"), { ok: false, error: "T3 Code couldn't take that file. Nothing was sent." });
  delete fake.prepare;
  assert.deepEqual(await machines.execute(reply, "k2"), { ok: true });
});

test("a computer that can't take files says why: an older 10and2, another coding app, a policy without sending", async (t) => {
  const older = await linked(t, { store: false }), other = await linked(t, { attaches: false }), listening = await linked(t, { actions: [] });
  assert.equal(older.machines.attachmentRefusal("quartz|a"), "Update 10 & 2 on Quartz to send files there.");
  await assert.rejects(older.machines.putAttachment("quartz|a", idOf(Buffer.from("x")), Buffer.from("x")), /Update 10 & 2 on Quartz/);
  assert.equal(other.machines.attachmentRefusal("quartz|a"), "fake can't take files from 10 & 2 yet.");
  await assert.rejects(listening.machines.putAttachment("quartz|a", idOf(Buffer.from("x")), Buffer.from("x")), /isn't allowed to send messages/);
  await older.remote.close();
  assert.equal(older.machines.attachmentRefusal("quartz|a"), "Quartz isn't connected right now, so files can't be sent there.");
});
