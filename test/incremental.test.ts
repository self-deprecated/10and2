// The same inputs as the login service, with a synthetic shell and no connection to T3.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.ts";
import { Local } from "../src/local.ts";
import { parsePolicy, visible } from "../src/policy.ts";
import { ProjectIcons } from "../src/icon.ts";
import { T3Adapter, type ShellThread, newThreadModel } from "../src/t3/adapter.ts";
import { ANSWERED } from "../src/util.ts";
import { Sent, type View } from "../src/view.ts";
import { FakeAdapter, item } from "./fakes.ts";
import { removeDir } from "./fixtures/platform.ts";

const time = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
const thread = (id: string, over: Partial<ShellThread> = {}): ShellThread =>
  ({ id, projectId: "p", title: id, status: "completed", updatedAt: time(0), ...over });
const projects = [{ id: "p", title: "Work" }, { id: "q", title: "Home" }];
const policyFor = (over: object = {}) => parsePolicy(JSON.stringify({ brain: "ws://127.0.0.1:9/connector",
  projects: "*", actions: ["follow_up", "start_work"], ...over }));
const view = (local: Local): Promise<View> => local.view();
// A directory junction exercises Windows link resolution without requiring Developer Mode.
const linkDir = (target: string, link: string) => symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
const favicon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function fixture(t: TestContext, threads: ShellThread[], policy = policyFor()) {
  let now = Date.parse(time(0));
  const adapter = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, policy, now: () => now });
  const shell = (event: object) => (adapter as any).onShell(event);
  const local = new Local([{ prefix: "", adapter }], policy);
  shell({ kind: "snapshot", snapshot: { threads, projects } });
  t.after(() => local.close());
  return { adapter, local, shell, update: (thread: ShellThread) => shell({ kind: "thread.updated", thread }),
    clock: (seconds: number) => { now = Date.parse(time(seconds)); } };
}

test("one folder check per root and view, including icons, places and refusals, even with no events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-view-"));
  t.after(() => removeDir(dir));
  const shared = join(dir, "shared");
  mkdirSync(shared);
  let checks = 0;
  const policy = { ...policyFor({ steer: false }), get projects() { checks++; return "*" as const; } };
  const adapter = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, policy,
    visible: (root, check = visible) => check(policy, root) });
  const local = new Local([{ prefix: "", adapter }], policy);
  t.after(() => local.close());
  (adapter as any).onShell({ kind: "snapshot", snapshot: {
    projects: projects.map((p) => ({ ...p, workspaceRoot: shared })),
    threads: [thread("one", { status: "running" }), thread("two", { projectId: "q" })],
  } });
  checks = 0;
  const first = await local.view();
  assert.equal(checks, 1);
  assert.equal(first.places.length, 2);
  assert.deepEqual(Object.keys(first.refusals), ["one"]);
  const sent = new Sent();
  sent.read(first, null);
  const idle = await local.view();
  assert.equal(checks, 2);
  assert.equal(idle.items, first.items);
  assert.ok(Object.isFrozen(idle.items));
  sent.touch(["two"]);
  assert.equal(sent.changed(idle).any, true);
  assert.deepEqual(sent.read(idle, sent.rev).items.map((i) => i.id), ["two"]);
  (await local.list()).reverse();
  assert.deepEqual((await local.view()).items.map((i) => i.id), ["one", "two"]);
  removeDir(shared);
  assert.equal((await local.view()).items.length, 2, "a deleted checkout still has history");
  const target = join(dir, "target");
  mkdirSync(target);
  linkDir(target, shared);
  assert.equal((await local.view()).items.length, 2);
  removeDir(target);
  const gone = await local.view();
  assert.deepEqual([gone.items, gone.places, gone.refusals], [[], [], {}]);
  assert.equal(visible(policy, join(shared, "nested")), false);
  mkdirSync(target);
  assert.equal((await local.view()).items.length, 2);
});

test("a trusted worktree and a separate adapter's policy can't grant icon access to other rows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-view-"));
  t.after(() => removeDir(dir));
  const work = join(dir, "work");
  mkdirSync(work);
  const policy = policyFor({ projects: [work] });
  const other = policyFor();
  const adapter = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, policy: other,
    visible: (root, check = visible) => check(other, root) });
  (adapter as any).onShell({ kind: "snapshot", snapshot: {
    projects: [{ ...projects[0], workspaceRoot: dir }], threads: [thread("one")],
  } });
  const trusted = Object.assign(new FakeAdapter([item("two")]), {
    docContext: () => ({ agent: "t3" as const, cwd: dir, projectRoot: dir, worktreeTrusted: true }),
  });
  const plain = Object.assign(new FakeAdapter([item("three")]), { iconRoot: () => dir });
  const local = new Local([{ prefix: "trusted", adapter: trusted }, { prefix: "", adapter }, { prefix: "plain", adapter: plain }], policy);
  t.after(() => local.close());
  (local as any).projectIcons = { forRoot: () => ({ key: "trusted", dataUri: "data:image/png;base64,AA==" }) };
  for (let n = 0; n < 2; n++) {
    const snapshot = await local.view();
    assert.deepEqual(snapshot.items.map((i) => [i.id, i.icon]), [["trusted:two", "trusted"], ["one", undefined], ["plain:three", undefined]]);
  }
});

test("T3's own picture for a project goes once, again only when it's changed, and never when it's only repeated", async (t) => {
  const { local, shell } = fixture(t, [thread("one"), thread("two"), thread("home", { projectId: "q" })]);
  const at = (over: object) => ({ kind: "project.updated", project: { ...projects[0], workspaceRoot: "/no/such/work", ...over } });
  shell(at({ projectIcon: { kind: "emoji", emoji: "🏁" } }));
  const sent = new Sent();
  const first = sent.read(await view(local), null);
  const [key] = Object.keys(first.icons ?? {});
  assert.deepEqual(first.icons, { [key!]: "text:🏁" });
  assert.deepEqual(first.items.map((i) => i.icon), [key, key, undefined]);
  // T3 repeats every project in a refresh, and threads change all the time: neither sends a picture again.
  shell(at({ projectIcon: { kind: "emoji", emoji: "🏁" } }));
  assert.equal(sent.changed(await view(local)).any, false);
  shell({ kind: "thread.updated", thread: thread("one", { updatedAt: time(5) }) });
  const moved = sent.read(await view(local), sent.rev);
  assert.deepEqual([moved.items.map((i) => i.id), moved.icons], [["one"], undefined]);
  // Another choice changes that project's rows only, and goes once.
  shell(at({ projectIcon: { kind: "monogram", text: "Wk", color: "sky" } }));
  const next = await view(local);
  assert.equal(sent.changed(next).any, true);
  const read = sent.read(next, sent.rev);
  assert.deepEqual([read.items.map((i) => i.id), Object.values(read.icons ?? {})], [["one", "two"], ["text:Wk"]]);
  // A symbol can't be sent; with no picture in the repository there's none.
  shell(at({ projectIcon: { kind: "lucide", name: "rocket", color: "sky" } }));
  const none = sent.read(await view(local), sent.rev);
  assert.deepEqual([none.items.map((i) => i.icon), none.icons], [[undefined, undefined], undefined]);
});

test("idle and sparse reads share immutable rows, including when a second adapter makes fresh copies", async (t) => {
  const threads = Array.from({ length: 300 }, (_, i) => thread(String(i)));
  const { adapter, update, shell } = fixture(t, threads);
  const other = new FakeAdapter([item("other")]);
  const local = new Local([{ prefix: "", adapter }, { prefix: "other", adapter: other }], policyFor());
  let visits = 0;
  adapter.personWrites = () => { visits++; return []; };
  const sent = new Sent();
  const first = sent.read(await view(local), null);
  const index = adapter.indexedList();
  assert.equal(visits, 300);
  const idle = await view(local);
  assert.equal(adapter.indexedList().items, index.items);
  assert.equal(visits, 300, "no attribution pass on an idle check");
  assert.equal(idle.items[0], first.items[0]);
  assert.ok(Object.isFrozen(idle.items[0]) && Object.isFrozen(idle.items[0].typed));
  assert.equal(sent.changed(idle).any, false);
  idle.items.reverse();
  update({ ...threads[20]!, lastVisitedAt: time(3) });
  other.items[0]!.title = "Now";
  const next = await view(local);
  assert.equal(visits, 301, "only the visited thread needs decorating");
  assert.equal(first.items[20]?.visitedAt, null);
  assert.equal(next.items[20]?.visitedAt, time(3));
  assert.equal(next.items[0], first.items[0]);
  assert.equal(sent.changed(next).any, true);
  assert.deepEqual(sent.read(next, sent.rev).items.map((i) => i.id), ["20", "other:other"]);
  shell({ kind: "snapshot", snapshot: { projects, threads: threads.map((th, i) => i === 20 ? { ...th, lastVisitedAt: time(3) } : { ...th }) } });
  assert.deepEqual(sent.read(await view(local), sent.rev).items, [], "equivalent reconnect");
});

test("sparse replacements never hide a touch on another row or skip changes for a link one view behind", async (t) => {
  const { local, update } = fixture(t, [thread("a"), thread("b"), thread("c")]);
  const fast = new Sent(), slow = new Sent();
  const first = await local.view();
  for (const link of [fast, slow]) link.read(first, null);
  update(thread("a", { title: "Revised" }));
  const next = await local.view();
  fast.touch(["c"]); // Only the reply on c changed.
  assert.deepEqual(fast.read(next, fast.rev).items.map((i) => i.id), ["a", "c"]);
  update(thread("b", { pendingRuntimeRequest: { id: "ask", kind: "user_input" } }));
  const last = await local.view();
  const delta = (link: Sent) => link.read(last, link.rev).items.map((i) => i.id);
  assert.equal(fast.changed(last).urgent, true);
  assert.equal(slow.changed(last).urgent, true);
  assert.deepEqual(delta(fast), ["b"]);
  assert.deepEqual(delta(slow), ["a", "b"]);
  assert.deepEqual(delta(fast), []);
  assert.equal(first.items[0]?.title, "a");
});

test("changed positions refer only to the exact prior list and stay in shell order", (t) => {
  const { adapter, update } = fixture(t, [thread("a"), thread("b"), thread("c")]);
  const before = adapter.indexedList();
  for (const id of ["c", "a", "c"]) update(thread(id, { title: "Revised" }));
  const next = adapter.indexedList(undefined, before.items);
  assert.deepEqual(next.replacements, [0, 2]);
  assert.equal(next.items[1], before.items[1]);
  update(thread("b", { title: "Later" }));
  const behind = adapter.indexedList(undefined, before.items);
  assert.equal(behind.replacements, undefined);
  update(thread("b", { archivedAt: time(1) }));
  update(thread("new"));
  const moved = adapter.indexedList(undefined, behind.items);
  assert.equal(moved.replacements, undefined);
  assert.deepEqual(moved.items.map((row) => row.id), ["a", "c", "new"]);
});

test("a question check between two views can't hide the first of two replacements", async (t) => {
  const { local, adapter, update } = fixture(t, [thread("a"), thread("b"), thread("c")]);
  const sent = new Sent();
  sent.read(await local.view(), null);
  update(thread("a", { pendingRuntimeRequest: { id: "ask", kind: "user_input" } }));
  assert.equal(adapter.currentItem("a")?.questionId, "ask");
  update(thread("b", { title: "Later" }));
  const next = await local.view();
  assert.equal(sent.changed(next).urgent, true);
  assert.deepEqual(sent.read(next, sent.rev).items.map((i) => i.id), ["a", "b"]);
});

test("bursts preserve shell order, questions and snooze deadlines on both sides of the scan cutoffs", async (t) => {
  const rows = Array.from({ length: 600 }, (_, k) => thread(String(k)));
  const { local, adapter, update, clock } = fixture(t, rows);
  const fast = new Sent(), slow = new Sent();
  const first = await local.view();
  for (const link of [fast, slow]) link.read(first, null);
  for (const count of [32, 33, 128, 129, 513]) {
    const changed = rows.slice(0, count);
    for (const row of changed.toReversed()) update({
      ...row, title: `Batch ${count}`, snoozedUntil: row.id === "0" ? time(5) : null,
      pendingRuntimeRequest: row.id === "1" ? { id: String(count), kind: "user_input" } : null,
    });
    const next = await local.view();
    assert.equal(next.nextSnooze, Date.parse(time(5)));
    assert.equal(next.items.at(-1), first.items.at(-1));
    assert.equal(adapter.currentItem("1")?.questionId, String(count));
    assert.equal(fast.changed(next).urgent, true);
    const delta = fast.read(next, fast.rev);
    assert.deepEqual(delta.items.map((i) => i.id), changed.map((i) => i.id));
    assert.ok(delta.items.every((i) => i.title === `Batch ${count}`));
  }
  assert.equal(first.items[0]?.title, "0");
  clock(5);
  update(thread("3", { archivedAt: time(5) }));
  update(thread("new"));
  const final = await local.view();
  assert.equal(final.nextSnooze, Infinity);
  const delta = fast.read(final, fast.rev);
  assert.deepEqual(delta.removed, ["3"]);
  assert.deepEqual(delta.items.map((i) => [i.id, i.snoozedUntil]), [["0", null], ["new", null]]);
  slow.touch(["599"]);
  const catchUp = slow.read(final, slow.rev);
  assert.deepEqual(catchUp.removed, ["3"]);
  assert.deepEqual(catchUp.items, final.items.filter((i) => Number(i.id) < 513 || i.id === "599" || i.id === "new"));
});

test("competing first writes claim in list order and a later ledger change reaches an untouched row", async (t) => {
  const { adapter, update } = fixture(t, [thread("a"), thread("b")]);
  const send = { key: "start", item: null, at: Date.parse(time(0)), digest: "same" };
  const claims: string[] = [];
  let version = 0;
  const local = new Local([{ prefix: "", adapter }], policyFor(), () => version ? [] : [send],
    (_, found) => claims.push(found.item), () => version);
  await local.view();
  adapter.personWrites = () => [{ digest: "same", at: time(1), desk: true, first: true }];
  for (const id of ["b", "a"]) update(thread(id, { updatedAt: time(1) }));
  const typed = async () => (await local.view()).items.map((i) => i.typed?.at);
  assert.deepEqual(await typed(), [null, time(1)]);
  assert.deepEqual(claims, ["a"]);
  assert.deepEqual(await typed(), [null, time(1)]);
  version++;
  update(thread("b", { title: "Only b changed" }));
  assert.deepEqual(await typed(), [time(1), time(1)]);
});

test("a single archive or restore keeps reply touches, urgent questions and each link's own delta", async (t) => {
  const { local, update } = fixture(t, [thread("a"), thread("b"), thread("c")]);
  const fast = new Sent(), slow = new Sent(), reply = new Sent();
  const first = await local.view();
  for (const link of [fast, slow, reply]) link.read(first, null);
  update(thread("b", { archivedAt: time(1) }));
  const hidden = await local.view();
  assert.equal(hidden.items[1], first.items[2]);
  fast.touch(["b"]);
  const minus = fast.read(hidden, fast.rev);
  assert.deepEqual(minus.removed, ["b"]);
  assert.deepEqual(minus.items, []);
  reply.touch(["c"]);
  const withReply = reply.read(hidden, reply.rev);
  assert.deepEqual(withReply.removed, ["b"]);
  assert.deepEqual(withReply.items.map((i) => i.id), ["c"]);
  update(thread("b", { pendingRuntimeRequest: { id: "ask", kind: "user_input" } }));
  const back = await local.view();
  assert.equal(back.items[2], first.items[2]);
  assert.equal(fast.changed(back).urgent, true);
  fast.touch(["c"]); // A reply outside the inserted row must still be sent.
  assert.deepEqual(fast.read(back, fast.rev).items.map((i) => i.id), ["b", "c"]);
  assert.deepEqual(slow.read(back, slow.rev).items.map((i) => i.id), ["b"]);
  assert.equal(first.items[1]?.pendingQuestion, false);
  update(thread("b", { archivedAt: time(2) }));
  update(thread("c", { title: "Revised" }));
  const both = fast.read(await local.view(), fast.rev);
  assert.deepEqual(both.removed, ["b"]);
  assert.deepEqual(both.items.map((i) => i.title), ["Revised"]);
});

test("archiving the only item using an icon makes a later restore send its bytes again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-icon-"));
  t.after(() => removeDir(dir));
  writeFileSync(join(dir, "favicon.png"), favicon);
  const { local, shell, update } = fixture(t, [thread("a"), thread("b", { projectId: "q" })]);
  shell({ kind: "project.updated", project: { ...projects[0], workspaceRoot: dir } });
  const sent = new Sent();
  const first = sent.read(await local.view(), null);
  assert.ok(first.items[0]?.icon && first.icons?.[first.items[0].icon]);
  update(thread("a", { archivedAt: time(1) }));
  const hidden = await local.view();
  assert.equal(hidden.items[0], first.items[1]);
  const minus = sent.read(hidden, sent.rev);
  assert.deepEqual(minus.removed, ["a"]);
  assert.equal(minus.icons, undefined);
  update(thread("a"));
  const back = await local.view();
  assert.equal(back.items[1], first.items[1]);
  assert.deepEqual(sent.read(back, sent.rev).icons, first.icons);
  assert.equal(sent.read(back, sent.rev).icons, undefined);
});

test("a new row claims its first message and retries a claim the ledger didn't keep", async (t) => {
  const { adapter, update } = fixture(t, [thread("a")]);
  adapter.personWrites = (id) => id === "b" ? [{ at: time(1), digest: "start", desk: true, first: true }] : [];
  let claims = 0, queries = 0;
  const found = { item: "b", at: time(1) };
  const local = new Local([{ prefix: "", adapter }], policyFor(), () => {
    queries++;
    return [{ key: "key", item: null, at: Date.parse(time(0)), digest: "start", found: claims < 2 ? null : found }];
  }, (key, write) => {
    assert.equal(key, "key");
    assert.deepEqual(write, found);
    claims++;
  }, () => 0);
  const first = await local.view();
  update(thread("b", { createdAt: time(0) }));
  for (const expected of [1, 2, 2, 2]) {
    const snapshot = await local.view();
    assert.equal(snapshot.items[0], first.items[0]);
    assert.equal(snapshot.items[1]?.typed?.desk, null);
    assert.equal(claims, expected);
  }
  assert.equal(queries, 3, "once the claim sticks, an unchanged version can reuse it");
});

test("ledger changes follow a written row across an insertion and a removal", async (t) => {
  const { adapter, update } = fixture(t, [thread("a"), thread("b"), thread("c")]);
  adapter.personWrites = (id) => id === "c" ? [{ at: time(1), digest: "sent", desk: true }] : [];
  let version = 0;
  const local = new Local([{ prefix: "", adapter }], policyFor(), () => version === 1
    ? [{ key: "key", item: "c", at: Date.parse(time(1)), digest: "sent", found: { item: "c", at: time(1) } }] : [],
    undefined, () => version);
  const first = await local.view();
  assert.equal(first.items[2]?.typed?.desk, time(1));
  update(thread("b", { archivedAt: time(2) }));
  assert.equal((await local.view()).items[1], first.items[2]);
  version++;
  assert.equal((await local.view()).items[1]?.typed?.desk, null);
  update(thread("b"));
  assert.equal((await local.view()).items[2]?.typed?.desk, null);
  version++;
  assert.equal((await local.view()).items[2]?.typed?.desk, time(1));
});

test("visits, moves and a change of parent wake a quiet link, timestamp churn alone does not", (t) => {
  const row = thread("a");
  const { adapter, update } = fixture(t, [row, thread("b")]);
  const changes: string[][] = [];
  adapter.watch((ids) => changes.push(ids));
  update({ ...row, updatedAt: time(1) });
  assert.deepEqual(changes, []);
  const visited = { ...row, lastVisitedAt: time(1) };
  update(visited);
  const moved = { ...visited, projectId: "q" };
  update(moved);
  update({ ...moved, lineage: { relationshipToParent: "subagent", parentThreadId: "b" } });
  assert.deepEqual(changes, [["a"], ["a"], ["a"]]);
});

test("the nearest snooze follows rescheduling, expiry and cancellation on a warm list", async (t) => {
  const { local, update, clock } = fixture(t, [thread("a", { snoozedUntil: time(8) }), thread("b", { snoozedUntil: time(5) })]);
  assert.equal((await local.view()).nextSnooze, Date.parse(time(5)));
  update(thread("b", { snoozedUntil: time(12) }));
  assert.equal((await local.view()).nextSnooze, Date.parse(time(8)));
  clock(8);
  assert.equal((await local.view()).nextSnooze, Date.parse(time(12)));
  update(thread("b"));
  assert.equal((await local.view()).nextSnooze, Infinity);
});

test("clock expiry, gate hold and release, and replacing a pending question all invalidate a warm list", async (t) => {
  const snoozed = thread("s", { snoozedUntil: time(2) });
  const { adapter, local, update, clock } = fixture(t, [snoozed, thread("q")]);
  const sent = new Sent();
  const first = sent.read(await view(local), null);
  clock(2);
  assert.equal(sent.changed(await view(local)).any, true);
  const wake = sent.read(await view(local), sent.rev);
  assert.deepEqual(wake.items.map((i) => [i.id, i.snoozedUntil]), [["s", null]]);
  clock(1);
  assert.equal((await local.list())[0]?.snoozedUntil, time(2), "clock went back");
  const socket = Object.assign(new EventEmitter(), { setTimeout() {}, end() {} });
  const gate = (adapter as any).gates.hold("s", socket, "run test", "run *", "s");
  const held = await view(local);
  assert.equal(sent.changed(held).urgent, true);
  assert.equal(held.items[0]?.questionId, gate.id);
  assert.equal(held.items[0]?.snoozedUntil, null);
  assert.equal(first.items[0]?.gate, undefined);
  socket.emit("close");
  assert.equal((await local.list())[0]?.snoozedUntil, time(2));
  assert.equal(held.items[0]?.gate?.command, "run test");
  const ask = (id: string) => update(thread("q", { pendingRuntimeRequest: { id, kind: "user_input" } }));
  ask("one");
  sent.read(await view(local), sent.rev);
  const questions: string[] = [];
  local.watch((ids, urgent) => { if (urgent) questions.push(...ids); });
  ask("two");
  assert.deepEqual(questions, ["q"], "a replacement question also bypasses the notification delay");
  assert.deepEqual(sent.changed(await view(local)), { any: true, urgent: true });
  const answer = { kind: "follow_up" as const, itemId: "q", message: "Green", questionId: "one" };
  assert.equal(await local.check(answer), ANSWERED);
  assert.equal(await local.check({ ...answer, questionId: "two" }), null);
  update(thread("q", { pendingRuntimeRequest: { id: "two", kind: "permission" } }));
  assert.equal((await local.list())[1]?.questionKind, "approval");
});

test("project activity and refusals follow timestamp-only updates, moves, removals and archived threads", async (t) => {
  const a = thread("a", { updatedAt: time(10), status: "running" });
  const b = thread("b", { pendingRuntimeRequest: { kind: "user_input", id: "q1" } });
  const { local, update, shell } = fixture(t, [a, b], policyFor({ steer: false, answer: false }));
  const sent = new Sent();
  sent.read(await view(local), null);
  assert.deepEqual(Object.keys(local.refusals()).sort(), ["a", "b"]);
  update({ ...b, updatedAt: time(2) });
  assert.equal(sent.changed(await view(local)).any, false);
  // The project's latest activity moved, but by too little to wake the brain for.
  update({ ...b, updatedAt: time(20) });
  assert.equal(sent.changed(await view(local)).any, false);
  update({ ...b, updatedAt: time(610) });
  assert.equal(sent.changed(await view(local)).any, true);
  assert.deepEqual(sent.read(await view(local), sent.rev).items.map((i) => i.updatedAt), [time(610)]);
  const active = () => local.places().map((p) => p.activeAt);
  update({ ...b, updatedAt: time(1) });
  assert.deepEqual(active(), [time(10), null]);
  update({ ...a, projectId: "q" });
  assert.deepEqual(active(), [time(1), time(10)]);
  update({ ...a, projectId: "q", archivedAt: time(11) });
  assert.deepEqual(active(), [time(1), null]);
  assert.deepEqual(Object.keys(local.refusals()), ["b"]);
  shell({ kind: "thread.removed", threadId: "b" });
  assert.deepEqual(active(), [null, null]);
  assert.deepEqual(local.refusals(), {});
  assert.deepEqual(sent.read(await view(local), sent.rev).removed, ["a", "b"]);
});

test("shared catalogs follow project switches, provider labels and defaults, preserving previous snapshots", async (t) => {
  const model = (instanceId: string) => ({ instanceId, model: "m" });
  const a = thread("a", { modelSelection: model("codex") });
  const b = thread("b", { projectId: "q", modelSelection: model("codex") });
  const { adapter, local, update } = fixture(t, [a, b]);
  const configure = (overrides = {}, label = "A") => {
    (adapter as any).config = {
      settings: { projectSettingsFolded: true, projectSettingsOverrides: overrides },
      providers: ["claudeAgent", "codex"].map((instanceId) => ({
        instanceId, driver: instanceId, status: "ready", models: [{ slug: "m", name: "Model" }],
        displayName: instanceId === "codex" ? label : "Second",
      })),
    };
    (adapter as any).recatalog();
  };
  const sent = new Sent();
  configure();
  const start = await local.view();
  const models = start.places[0]!.models!;
  assert.equal(models, start.places[1]!.models);
  assert.ok(Object.isFrozen(start.places[0]) && Object.isFrozen(models) && models.every(Object.isFrozen));
  const first = sent.read(start, null);
  configure();
  const same = await local.view();
  assert.equal(same.places[0], start.places[0]);
  assert.equal(sent.changed(same).any, false);
  assert.equal(sent.read(same, sent.rev).places[0], first.places[0]);
  configure({ q: { providerInstances: { codex: { enabled: false } } } });
  const narrow = await local.view();
  assert.equal(sent.changed(narrow).any, true);
  assert.equal(narrow.places[0], start.places[0]);
  assert.deepEqual(narrow.places[1]!.models!.map((m) => m.id), ["claudeAgent:m"]);
  const second = sent.read(narrow, sent.rev);
  assert.equal(Object.keys(second.catalogs).length, 2);
  configure({}, "Renamed");
  assert.equal(sent.changed(await local.view()).any, true);
  const renamed = sent.read(await local.view(), sent.rev);
  assert.notEqual(renamed.places[0]!.catalog, first.places[0]!.catalog);
  update({ ...a, modelSelection: model("claudeAgent") });
  const changed = await local.view();
  assert.equal(sent.changed(changed).any, true);
  assert.deepEqual(changed.places.map((p) => p.models![0]!.id), ["claudeAgent:m", "codex:m"]);
  assert.equal(models[0]?.id, "codex:m");
  assert.notEqual(models[0]?.provider, changed.places[1]!.models![0]!.provider);
  const secondProject = changed.places[1];
  const visited: string[] = [];
  const select = adapter.modelFor.bind(adapter);
  adapter.modelFor = (id, settings) => { visited.push(id); return select(id, settings); };
  update(a);
  const switched = await local.view();
  assert.deepEqual(visited, ["p"], "the other project's threads aren't scanned for a known catalog");
  assert.equal(switched.places[1], secondProject);
  assert.equal(switched.places[0]!.models, secondProject!.models);
});

test("a moved thread retains its tie-break position for a project's most recent model", async (t) => {
  const a = thread("a", { modelSelection: { instanceId: "a" } });
  const b = thread("b", { projectId: "q", modelSelection: { instanceId: "b" } });
  const { adapter, update } = fixture(t, [a, b]);
  const moved = { ...a, projectId: "q" };
  update(moved);
  assert.deepEqual(adapter.modelFor("q"), newThreadModel("q", undefined, [moved, b], null));
});

test("project-only snapshots, missing parents and reparenting update group names, lineage and legacy activity", async (t) => {
  const child = thread("child", { status: "running", lineage: { relationshipToParent: "subagent", parentThreadId: "later" } });
  const { adapter, shell, update } = fixture(t, [child, thread("other")]);
  assert.equal((await adapter.list())[0]?.parentId, null);
  update(thread("later"));
  assert.deepEqual((await adapter.list()).map((i) => [i.parentId, i.status]), [["later", "running"], [null, "completed"], [null, "running"]]);
  update({ ...child, lineage: { ...child.lineage!, parentThreadId: "other" } });
  assert.deepEqual((await adapter.list()).map((i) => i.status), ["running", "running", "completed"]);
  shell({ kind: "thread.removed", threadId: "other" });
  assert.equal((await adapter.list())[0]?.parentId, null);
  shell({ kind: "snapshot", snapshot: { projects: [{ id: "p", title: "Renamed" }], threads: [] } });
  assert.deepEqual((await adapter.list()).map((i) => i.group), ["Renamed", "Renamed"]);
  shell({ kind: "project.removed", projectId: "p" });
  assert.deepEqual(await adapter.list(), []);
});

test("a changed real path can hide a cached parent, its icon and its place without any shell event", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-view-"));
  t.after(() => removeDir(dir));
  const work = join(dir, "work"), outside = join(dir, "outside"), link = join(dir, "link"), project = join(work, "parent");
  mkdirSync(project, { recursive: true });
  mkdirSync(outside);
  linkDir(project, link);
  const policy = policyFor({ projects: [work] });
  const adapter = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, policy, visible: (root, check = visible) => check(policy, root) });
  const local = new Local([{ prefix: "", adapter }], policy);
  let now = 0;
  (local as any).projectIcons = new ProjectIcons(() => now);
  t.after(() => local.close());
  (adapter as any).onShell({ kind: "snapshot", snapshot: {
    projects: [{ ...projects[0], workspaceRoot: link }, { ...projects[1], workspaceRoot: work }],
    threads: [thread("parent"), thread("child", { projectId: "q", lineage: { relationshipToParent: "subagent", parentThreadId: "parent" } })],
  } });
  const sent = new Sent();
  assert.equal(sent.read(await view(local), null).icons, undefined);
  writeFileSync(join(project, "favicon.png"), favicon);
  now += 6 * 60_000;
  const firstIcon = sent.read(await view(local), sent.rev);
  assert.deepEqual(firstIcon.items.map((i) => i.id), ["parent"], "expiry alone refreshes the icon");
  assert.ok(firstIcon.items[0]?.icon && firstIcon.icons?.[firstIcon.items[0].icon]);
  unlinkSync(join(project, "favicon.png"));
  now += 6 * 60_000;
  (adapter as any).onShell({ kind: "thread.updated", thread: thread("child", {
    title: "New title", projectId: "q", lineage: { relationshipToParent: "subagent", parentThreadId: "parent" },
  }) });
  const missing = sent.read(await view(local), sent.rev);
  assert.deepEqual(missing.items.map((i) => i.id), ["parent", "child"], "icon expiry outside the changed positions");
  assert.equal(missing.items[0]?.icon, undefined);
  writeFileSync(join(project, "favicon.png"), favicon);
  now += 6 * 60_000;
  const icon = sent.read(await view(local), sent.rev);
  assert.deepEqual(icon.icons, firstIcon.icons);
  assert.deepEqual((await view(local)).icons, icon.icons, "still available for a new link");
  unlinkSync(link);
  linkDir(outside, link);
  const hidden = await view(local);
  assert.deepEqual(hidden.items.map((i) => [i.id, i.parentId]), [["child", null]]);
  assert.deepEqual(hidden.places.map((p) => p.id), ["q"]);
  assert.deepEqual(hidden.icons, {});
  assert.deepEqual(sent.read(hidden, sent.rev).removed, ["parent"]);
  unlinkSync(link);
  linkDir(project, link);
  const again = sent.read(await view(local), sent.rev);
  assert.deepEqual(again.icons, icon.icons, "the last reference had gone");
  assert.equal(again.items[1]?.parentId, "parent");
});

test("late message projections, claims and rejected sends change attribution on otherwise identical rows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-attribution-"));
  const ledger = new Ledger(dir);
  t.after(async () => { await ledger.close(); removeDir(dir); });
  const { adapter, update } = fixture(t, [thread("a")]);
  let queries = 0;
  const local = new Local([{ prefix: "", adapter }], policyFor(), () => { queries++; return ledger.sends(); },
    (key, found) => ledger.claim(key, found), () => ledger.sendsVersion);
  const at = new Date().toISOString();
  const projection = Promise.withResolvers<object>();
  (adapter as any).client = { request: () => projection.promise, close() {} };
  update(thread("a", { latestUserAuthoredMessageAt: at }));
  const before = await local.list();
  assert.equal(before[0]?.typed?.desk, null);
  assert.equal(queries, 0);
  projection.resolve({ messages: [{ id: "m", role: "user", createdBy: "user", creationSource: "web", text: "go", createdAt: at }] });
  await (adapter as any).reads;
  assert.equal((await local.list())[0]?.typed?.desk, at);
  assert.equal(before[0]?.typed?.desk, null);
  assert.equal(queries, 1);
  await local.list();
  assert.equal(queries, 1, "an unchanged ledger needs no SQLite query");
  const receipt = await ledger.execute({ kind: "follow_up", itemId: "a", message: "go" }, "key", {
    retrySafe: false, execute: async () => {
      assert.equal((await local.list())[0]?.typed?.desk, null);
      assert.deepEqual(ledger.sends()[0]?.found, { item: "a", at });
      await local.list();
      return { ok: false, error: "refused" };
    },
  });
  assert.deepEqual(receipt, { ok: false, error: "refused" });
  assert.equal((await local.list())[0]?.typed?.desk, at, "the ledger dropped the rejected send");
});

test("a running report reuses command analysis but rechecks rules, exits, edits and repeated commands", async (t) => {
  const policy = policyFor({ checks: {} });
  const { adapter } = fixture(t, [thread("a", { status: "running" })], policy);
  const command = { id: "c", runId: "r", ordinal: 1, type: "command_execution", input: "virtual verify", status: "completed", exitCode: 0 };
  const turnItems = [{ ...command, id: "old", runId: "earlier", ordinal: 0 }, command];
  (adapter as any).client = { close() {}, async request(tag: string) {
    assert.equal(tag, "orchestration.getThreadProjection");
    return { runs: [{ id: "r", ordinal: 1, status: "running" }], messages: [], turnItems: structuredClone(turnItems) };
  } };
  const read = async () => (await adapter.report("a")).running;
  const parsed = () => (adapter as any).runsRead.get("a\nr").parsed;
  assert.equal(await read(), undefined);
  assert.equal(parsed().get(command.input), null);
  Object.assign(policy.checks!, { "virtual verify": "build" });
  assert.equal((await read())?.build?.ok, true);
  const prior = parsed().get(command.input);
  command.status = "failed";
  command.exitCode = 1;
  assert.equal((await read())?.build?.ok, false);
  assert.equal(parsed().get(command.input), prior);
  command.input = "npm test";
  assert.equal((await read())?.tests?.ok, false);
  assert.equal(parsed().has("virtual verify"), false, "an overwritten line is no longer retained");
  command.status = "completed";
  command.exitCode = 0;
  turnItems.push({ ...command, type: "file_change", id: "edit", ordinal: 2 });
  assert.equal((await read())?.tests?.stale, true);
  turnItems.push({ ...command, id: "again", status: "failed", exitCode: 1, ordinal: 3 });
  assert.deepEqual((await read())?.tests, { ok: false, runs: 2, failed: 1, edited: true, label: "npm test" });
  assert.equal(parsed().size, 1, "one parse for two executions, with separate results");
});

test("a reconnect after a busy thread became idle and resumed has no refusal changes", async (t) => {
  const a = thread("a", { status: "running" }), b = thread("b", { status: "running" });
  const { local, update, shell } = fixture(t, [a, b], policyFor({ steer: false }));
  update(thread("a"));
  update(a);
  const sent = new Sent();
  sent.read(await view(local), null);
  shell({ kind: "snapshot", snapshot: { projects, threads: [a, b] } });
  assert.equal(sent.changed(await view(local)).any, false);
});

test("an identical project refresh never touches every thread, but a rename and visibility change are delivered", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-refresh-"));
  t.after(() => removeDir(dir));
  let shown = true;
  const adapter = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, visible: () => shown });
  const local = new Local([{ prefix: "", adapter }], policyFor());
  t.after(() => local.close());
  const project = { ...projects[0], workspaceRoot: dir };
  const threads = [thread("one"), thread("two"), thread("old", { archivedAt: time(1) })];
  const shell = (event: object) => (adapter as any).onShell(event);
  shell({ kind: "snapshot", snapshot: { projects: [project], threads } });
  const sent = new Sent();
  local.watch((ids) => sent.touch(ids));
  const first = sent.read(await view(local), null);
  const initial = adapter.indexedList();
  shell({ kind: "project.updated", project: { ...project } });
  shell({ kind: "snapshot", snapshot: { projects: [{ ...project }], threads: [] } });
  shell({ kind: "thread.updated", thread: { ...threads[2], updatedAt: time(3) } });
  assert.equal(adapter.indexedList().items, initial.items, "even an update to an archived row leaves the list alone");
  // Announcing an archived thread can still wake the link, but no visible item was touched.
  assert.deepEqual(sent.read(await view(local), sent.rev).items, []);
  shell({ kind: "thread.updated", thread: { ...threads[0], worktreePath: join(dir, "new") } });
  const moved = await view(local);
  assert.equal(moved.items[1], first.items[1], "the project's icon root hasn't changed");
  assert.deepEqual(sent.read(moved, sent.rev).items, []);
  shell({ kind: "project.updated", project: { ...project, title: "Now" } });
  assert.deepEqual(sent.read(await view(local), sent.rev).items.map((i) => i.group), ["Now", "Now"]);
  shown = false;
  shell({ kind: "project.updated", project: { ...project, title: "Now" } });
  assert.deepEqual(sent.read(await view(local), sent.rev).removed, ["one", "two"]);
});

test("an empty shell timestamp is no activity even before a rescan", (t) => {
  const { local } = fixture(t, [thread("blank", { updatedAt: "" })]);
  assert.equal(local.places()[0].activeAt, null);
});

test("a sequence of sparse edits and batches agrees with a fresh shell, including order and every applied delta", async (t) => {
  const policy = policyFor({ steer: false, answer: false });
  const rows = new Map(Array.from({ length: 60 }, (_, k) => [String(k), thread(String(k), { updatedAt: time(k) })]));
  const { adapter, local, shell, update, clock } = fixture(t, [...rows.values()], policy);
  const sent = new Sent();
  local.watch((ids) => sent.touch(ids));
  const mirror = new Map((await local.list()).map((i) => [i.id, i]));
  sent.read(await view(local), null);
  const put = (row: ShellThread) => { rows.set(row.id, row); update(row); };
  const drop = (id: string) => { rows.delete(id); shell({ kind: "thread.removed", threadId: id }); };
  let seed = 41;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  for (let step = 1; step <= 120; step++) {
    clock(step);
    const count = step % 15 === 0 ? 70 : 1 + pick(4);
    for (let k = 0; k < count; k++) {
      const id = String(pick(75));
      const row = rows.get(id) ?? thread(id);
      switch (pick(10)) {
        case 0: drop(id); break;
        case 1: drop(id); put(row); break; // Same id, now at the end.
        case 2: put({ ...row, archivedAt: row.archivedAt ? null : time(step) }); break;
        case 3: put({ ...row, projectId: row.projectId === "p" ? "q" : "p" }); break;
        case 4: put({ ...row, lineage: { relationshipToParent: "subagent", parentThreadId: String(pick(75)) } }); break;
        case 5: put({ ...row, status: row.status === "running" ? "completed" : "running" }); break;
        case 6: put({ ...row, snoozedUntil: time(step + 3) }); break;
        case 7: put({ ...row, pendingRuntimeRequest: row.pendingRuntimeRequest ? null : { kind: "user_input", id: String(step) } }); break;
        case 8: put({ ...row, lastVisitedAt: time(step) }); break;
        default: put({ ...row, updatedAt: time(pick(120)) });
      }
    }
    const fresh = new T3Adapter({ cli: ["t3"], label: "test", log: () => {}, policy, now: () => Date.parse(time(step)) });
    (fresh as any).onShell({ kind: "snapshot", snapshot: { projects, threads: [...rows.values()] } });
    const expected = new Local([{ prefix: "", adapter: fresh }], policy);
    const current = await view(local);
    assert.deepEqual(current, await view(expected), "fresh view at step " + step);
    const delta = sent.read(current, sent.rev);
    for (const id of delta.removed) mirror.delete(id);
    for (const item of delta.items) mirror.set(item.id, item);
    assert.deepEqual(mirror, new Map(current.items.map((i) => [i.id, i])), "applied delta at step " + step);
    assert.equal(adapter.currentItem(current.items[0].id), adapter.indexedList().items[0]);
    await expected.close();
  }
});
