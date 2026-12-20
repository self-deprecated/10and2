// Run with Node 24 from connector/. Generate the shell locally, without connecting to T3, a brain, or a model.
// Add --writes for 250 active threads, --churn for membership changes and --models for a large catalog.
// --mixed adds icons, legacy subagents, a restrictive policy and a second adapter with fresh rows.
// --allowlist restricts visibility to the test directory. --missing leaves half the checkouts deleted.
// --links uses a symlink (Windows junction) for each existing checkout.
// --scattered gives each checkout and each link target a separate parent directory.
// node --expose-gc test/bench-view.mjs --steady takes about 90 seconds with normal polls, pings and notifications.
// Add --idle-minutes=3 to compare the first minute with later minutes on the same connection.
// --link measures the full loopback exchange instead of the individual operations.
// --batch=33 measures a loopback burst of 33 distinct updates. Compare with 32, 128 and 129.
// Time the same view that Link checks and reads. Keep shell updates, redaction and encoding separate from idle work.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectIcons } from "../src/icon.ts";
import { Local } from "../src/local.ts";
import { parsePolicy, visible } from "../src/policy.ts";
import { T3Adapter } from "../src/t3/adapter.ts";
import { encodeRead, Sent } from "../src/view.ts";

const count = 11_664, n = 46;
const size = process.argv.find((arg) => arg.startsWith("--batch="));
const batch = size && Number(size.slice("--batch=".length));
if (size) {
  assert.ok(Number.isInteger(batch) && batch > 0 && batch <= count, "use --batch=1 through --batch=" + count);
  assert.ok(!process.argv.includes("--steady"), "--batch measures one immediate notification per burst");
}
const large = process.argv.includes("--models");
const mixed = process.argv.includes("--mixed");
const missing = process.argv.includes("--missing"), links = process.argv.includes("--links");
const scattered = process.argv.includes("--scattered");
const root = mkdtempSync(join(tmpdir(), "10and2-view-"));
const now = Date.now(), iso = (ms) => new Date(ms).toISOString();
const modelSelection = { instanceId: "claudeAgent", model: "m-1" };
const policy = parsePolicy(JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: process.argv.includes("--allowlist") ? [root] : "*",
  actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
  steer: !mixed, documents: "all", agents: { t3: true } }));
const projects = Array.from({ length: n }, (_, j) => {
  const parent = join(root, "workspaces", scattered ? "team-" + j : "");
  const workspaceRoot = join(parent, "project-" + j);
  if (!missing || j % 2) {
    if (links) {
      const target = join(root, "actual", scattered ? "team-" + j : "", "target-" + j);
      mkdirSync(target, { recursive: true });
      mkdirSync(parent, { recursive: true });
      symlinkSync(target, workspaceRoot, process.platform === "win32" ? "junction" : "dir");
    } else mkdirSync(workspaceRoot, { recursive: true });
  }
  if (mixed && j % 2) {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    writeFileSync(join(workspaceRoot, "favicon.png"), Buffer.from(png, "base64"));
  }
  return { id: "p-" + j, title: "Project " + j, workspaceRoot, defaultModelSelection: j % 2 ? null : modelSelection };
});
const threads = Array.from({ length: count }, (_, i) => ({
  id: "thread-" + i, projectId: "p-" + i % n, title: "Thread " + i + " working on feature implementation",
  status: i < 5 || (mixed && i === 5) ? "running" : "completed", pendingBackgroundTasks: mixed ? undefined : [], modelSelection,
  updatedAt: iso(now - i * 60_000), createdAt: iso(now - i * 120_000),
  latestRunCompletedAt: iso(now - i * 60_000), lastVisitedAt: iso(now - i * 60_000),
  latestUserAuthoredMessageAt: iso(now - 80 * 3600_000 - i * 1000),
  worktreePath: i % 2 ? null : projects[i % n].workspaceRoot,
  lineage: i && i % 5 === 0 ? { relationshipToParent: "subagent", parentThreadId: "thread-" + (i - 1) } : null,
}));
const sends = Array.from({ length: 50 }, (_, i) => ({
  key: "key-" + i, item: i % 3 ? "thread-" + i : null, digest: "sent", at: now - i * 3600_000,
  found: i % 2 ? null : { item: "thread-" + i, at: iso(now) },
}));
const t3 = new T3Adapter({ cli: ["t3"], label: "bench", log: () => {}, visible: (path, check = visible) => check(policy, path), policy });
const entries = [{ prefix: "", adapter: t3, retrySafe: true }];
if (mixed) {
  const other = Array.from({ length: 60 }, (_, i) => ({
    id: String(i), title: "Other thread", group: "Other", updatedAt: iso(now), status: "completed",
    parentId: null, snoozedUntil: null, settled: false, pendingQuestion: false,
  }));
  entries.push({ prefix: "other", adapter: {
    name: "other", actions: [], connected: () => true, watch: () => () => {}, close: async () => {},
    list: async () => other.map((i) => ({ ...i })),
  } });
}
const local = new Local(entries, policy, () => sends, undefined, () => 0);
let iconTime = now;
if (mixed) local.projectIcons = new ProjectIcons(() => iconTime);
const sent = new Sent();
const view = () => local.view();
const cpu = process.threadCpuUsage ?? process.cpuUsage;
async function time(label, fn) {
  const samples = [];
  for (let i = 0; i < 10; i++) await fn();
  const start = cpu();
  for (let i = 0; i < 100; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  const { user, system } = cpu(start);
  samples.sort((a, b) => a - b);
  console.log(label, "median", samples[49].toFixed(3), "p95", samples[94].toFixed(3), "mean CPU", ((user + system) / 100_000).toFixed(3), "ms");
}

try {
  const provider = (instanceId, size) => ({ instanceId, driver: instanceId, status: "ready",
    models: Array.from({ length: size }, (_, k) => ({ slug: "m-" + k, name: "Model " + k })) });
  t3.config = { settings: { defaultModelSelection: null, projectSettingsFolded: true },
    providers: large ? [provider("claudeAgent", 180), provider("codex", 80)] : [provider("claudeAgent", 10)] };
  t3.onShell({ kind: "snapshot", snapshot: { projects, threads } });
  // Each live write needs attribution against the send ledger. The rest were last active over 73 hours ago.
  if (process.argv.includes("--writes")) {
    for (const t of threads.slice(0, 250)) t3.wrote.set(t.id, { raw: t.latestUserAuthoredMessageAt,
      writes: [{ digest: "typed", at: t.updatedAt, desk: true }] });
  }
  if (batch || process.argv.includes("--link") || process.argv.includes("--steady")) {
    const { timeLink } = await import("./bench-link.mjs");
    await timeLink({ root, local, policy, t3, threads, count: count + (mixed ? 60 : 0), projects: n, time, batch });
  } else await timeViews();
} finally {
  await local.close();
  rmSync(root, { recursive: true, force: true });
}

async function timeViews() {
  const first = sent.read(await view(), null);
  assert.equal(first.items.length, count + (mixed ? 60 : 0));
  if (mixed) {
    assert.equal(first.connections.length, 2);
    assert.ok(first.refusals["thread-0"]);
    assert.equal(first.items.at(-1).id, "other:59");
    assert.equal(first.items[1].icon, Object.keys(first.icons)[0]);
  }
  assert.equal(first.places.length, n);
  assert.equal(first.items.filter((i) => i.typed?.desk).length, process.argv.includes("--writes") ? 250 : 0);
  const bytes = Buffer.byteLength(encodeRead(first));
  console.log(process.version, first.items.length, "items,", n, "projects,", bytes, "bytes");
  local.watch((ids) => sent.touch(ids));
  await time("idle check", async () => assert.equal(sent.changed(await view()).any, false));
  await time("idle delta", async () => assert.equal(sent.read(await view(), sent.rev).items.length, 0));
  let seq = 0;
  const change = () => {
    const thread = { ...threads[1], title: "Update " + ++seq, updatedAt: iso(now + seq) };
    t3.onShell({ kind: "thread.updated", thread });
    return thread;
  };
  await time("update + check + delta", async () => {
    const t = change();
    assert.equal(sent.changed(await view()).any, true);
    const delta = sent.read(await view(), sent.rev);
    assert.equal(delta.items.length, 1);
    assert.equal(delta.items[0].title, t.title);
    assert.equal(delta.places[1].activeAt, t.updatedAt);
    assert.equal(delta.removed.length, 0);
  });
  await time("update + redacted delta JSON", async () => {
    const t = change();
    const text = encodeRead(sent.read(await view(), sent.rev));
    assert.ok(text.includes(t.title));
  });
  if (large) {
    assert.equal(Object.values(first.catalogs)[0].length, 260);
    await time("provider switch + delta", async () => {
      const instanceId = ++seq % 2 ? "codex" : "claudeAgent";
      const thread = { ...threads[1], modelSelection: { instanceId, model: "m-1" }, updatedAt: iso(now + seq) };
      t3.onShell({ kind: "thread.updated", thread });
      const delta = sent.read(await view(), sent.rev);
      assert.equal(delta.catalogs[delta.places[1].catalog][0].id, instanceId + ":m-0");
      assert.equal(delta.catalogs[delta.places[0].catalog][0].id, "claudeAgent:m-0");
    });
  }
  if (mixed) {
    await time("all icon lookups expire + delta", async () => {
      iconTime += 5 * 60_000;
      const delta = sent.read(await view(), sent.rev);
      assert.equal(delta.icons, undefined);
      assert.equal(delta.items.length, 0);
    });
  }
  if (process.argv.includes("--churn")) {
    // Exercise changes in the middle and at the end. Each pair includes both reads and checks
    // the actual wire delta. Project refreshes on older connectors touched every thread.
    const delta = async (event) => {
      t3.onShell(event);
      return sent.read(await view(), sent.rev);
    };
    const added = { ...threads[100], id: "appended", projectId: "p-5", lineage: null };
    await time("append + remove two deltas", async () => {
      const plus = await delta({ kind: "thread.updated", thread: added });
      assert.deepEqual(plus.items.map((i) => i.id), [added.id]);
      const minus = await delta({ kind: "thread.removed", threadId: added.id });
      assert.deepEqual(minus.removed, [added.id]);
    });
    const mid = threads[4588];
    await time("archive + restore two deltas", async () => {
      const minus = await delta({ kind: "thread.updated", thread: { ...mid, archivedAt: iso(now) } });
      assert.deepEqual(minus.removed, [mid.id]);
      const plus = await delta({ kind: "thread.updated", thread: mid });
      assert.deepEqual(plus.items.map((i) => i.id), [mid.id]);
    });
    await time("worktree change", async () => {
      const moved = await delta({ kind: "thread.updated", thread: { ...mid, worktreePath: join(root, "tree-" + ++seq) } });
      assert.deepEqual(moved.items, []);
    });
    let touched;
    await time("identical project refresh + delta", async () => {
      const same = await delta({ kind: "snapshot", snapshot: { projects, threads: [] } });
      touched = same.items.length;
      assert.deepEqual(same.removed, []);
    });
    console.log("touched on refresh", touched);
  }
}
