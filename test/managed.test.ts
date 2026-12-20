import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Credentials } from "../src/credential.ts";
import { Ledger } from "../src/ledger.ts";
import { Local } from "../src/local.ts";
import { loadManaged } from "../src/managed.ts";
import { cliSocket, configDirectory, hookSocket, stateDirectory } from "../src/paths.ts";
import { allows, applyCeiling, defaultPolicyPath, orgGuardPath, parsePolicy, readGuard, visible } from "../src/policy.ts";
import { connectorJob, runEntry, Service } from "../src/service.ts";
import { Schedules } from "../src/schedules.ts";
import { callSignalsIpc, Signals } from "../src/signals.ts";
import { FakeAdapter, item } from "./fakes.ts";
import { ipcPath, NODE, removeDir } from "./fixtures/platform.ts";

const root = dirname(fileURLToPath(new URL("../build.mjs", import.meta.url)));
const origin = "https://work.example.test";
const managedConfig = { brain: origin, orgName: "Example" };
function fixture(t: { after(f: () => void): void }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-")));
  t.after(() => removeDir(dir));
  const file = join(dir, "managed.json");
  const write = (value: object) => writeFileSync(file, JSON.stringify(value));
  write(managedConfig);
  const env = {
    HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: join(dir, "run"), TENANDTWO_MANAGED_CONFIG: file, TENANDTWO_NO_SERVICE: "1",
  };
  return { dir, file, write, env };
}

test("only a secure managed origin is accepted, and a broken override never silently falls back", (t) => {
  const { env, write, file } = fixture(t);
  assert.deepEqual(loadManaged(env), managedConfig);
  for (const brain of ["http://example.test", "wss://example.test", "https://a:b@host", origin + "/x", origin + "?a", origin + "#fragment", "https://10and2.selfdep.com", "https://10and2-stg.selfdep.com."]) {
    write({ brain });
    assert.throws(() => loadManaged(env), /Managed configuration/);
  }
  write({ brain: "http://localhost:9000/" });
  assert.equal(loadManaged(env)?.brain, "http://localhost:9000");
  for (const field of [{ namespace: "../x" }, { namespace: "brain" }, { requireKeychain: 0 }, { orgName: 2 }]) {
    write({ ...managedConfig, ...field });
    assert.throws(() => loadManaged(env));
  }
  writeFileSync(file, "{");
  assert.throws(() => loadManaged(env), /invalid JSON/);
  assert.throws(() => loadManaged({ TENANDTWO_MANAGED_CONFIG: file + ".missing" }), /Cannot read/);
});

test("setup pairs only at the managed origin, rejects token and brain commands, and refuses edited settings", (t) => {
  const { dir, env, write } = fixture(t);
  write({ ...managedConfig, requireKeychain: false });
  mkdirSync(join(dir, ".codex", "sessions"), { recursive: true });
  const preload = `
    globalThis.fetch = async (url) => {
      if (url === "${origin}/connector/pair") return Response.json({ deviceCode: "d", userCode: "ABCD-EFGH", verificationUrl: "${origin}/connect", interval: 1 });
      if (url === "${origin}/connector/pair/poll") return Response.json({ status: "approved", credential: "dc1.dXNlcl9h.abcdefghijklmnop.secret" });
      if (url === "${origin}/connector/me") return Response.json({ email: "amy@example.test" });
      throw new Error("unexpected origin");
    };
  `;
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(NODE, ["--import", "data:text/javascript," + encodeURIComponent(preload), join(root, "src", "main.ts"), ...args], {
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, TENANDTWO_CREDENTIAL_STORE: "file", ...env, ...extra },
      encoding: "utf8", timeout: 20_000,
    });
    assert.ifError(result.error);
    return { status: result.status, out: result.stdout + result.stderr };
  };
  for (const args of [["brain", "run"], ["brain", "setup"], ["login-service", "brain"], ["setup", "--token"], ["setup", "--brain=https://elsewhere.test"], ["setup", "--brain=10and2.selfdep.com"]]) {
    const r = run(args);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /organization|Managed by/);
  }
  assert.match(run(["run"], { TENANDTWO_TOKEN: "unused" }).out, /TENANDTWO_TOKEN is disabled/);
  assert.ok(!existsSync(defaultPolicyPath(env)));
  const paired = run(["setup", "--yes", "--no-autostart"]);
  assert.equal(paired.status, 0, paired.out);
  assert.equal(JSON.parse(readFileSync(defaultPolicyPath(env), "utf8")).brain, "wss://work.example.test/connector");
  for (const cmd of ["status", "whoami"]) assert.match(run([cmd]).out, /Managed by Example/);
  writeFileSync(defaultPolicyPath(env), JSON.stringify({ brain: "wss://10and2.selfdep.com/connector" }));
  for (const cmd of ["run", "whoami", "status", "revoke"]) assert.match(run([cmd]).out, /Only https:\/\/work.example.test is allowed/);
});

test("state, sockets, services and credentials are separate, with no plaintext fallback unless explicitly allowed", async (t) => {
  const { env, write, dir } = fixture(t);
  assert.equal(configDirectory(env), join(dir, "config", "10and2-business"));
  write({ ...managedConfig, namespace: "acme" });
  assert.equal(stateDirectory(env), join(dir, "state", "10and2-acme"));
  assert.equal(configDirectory(env), join(dir, "config", "10and2-acme"));
  assert.match(hookSocket(env, "linux")!.path, /10and2-acme/);
  assert.match(cliSocket(env, "linux")!.path, /10and2-acme/);
  assert.equal(connectorJob(env).unit, "10and2-acme.service");
  assert.equal(connectorJob(env).label, "com.selfdeprecated.10and2-acme");
  const entry = runEntry(connectorJob(env), env);
  assert.equal(Buffer.from(entry.split("--managed-config=")[1], "base64url").toString(), env.TENANDTWO_MANAGED_CONFIG);
  const win = new Service({ platform: "win32", env: { ...env, TENANDTWO_NO_SERVICE: undefined }, runner: async () => null });
  assert.match((await win.state()).where, /\\10and2-acme$/);
  for (const platform of ["linux", "win32", "darwin"] as const) {
    const cmds: string[] = [];
    const credentials = new Credentials({ platform, env, runner: async (cmd, args, stdin) => { cmds.push([cmd, ...args, stdin].join(" ")); return null; } });
    await assert.rejects(credentials.save(origin, "value"), /organization requires the OS credential store/);
    if (platform !== "win32") assert.match(cmds[0], /10and2-acme-connector/);
    assert.equal(credentials.stored(origin), false);
  }
  const credentials = new Credentials({ env: { ...env, TENANDTWO_CREDENTIAL_STORE: "file" } });
  await assert.rejects(credentials.save(origin, "value"), /OS credential store/);
  write({ ...managedConfig, namespace: "acme", requireKeychain: false });
  assert.equal(await credentials.save(origin, "value"), "file");
  write({ ...managedConfig, namespace: "acme" });
  await assert.rejects(credentials.load(origin), /OS credential store/);
});

const localPolicy = () => parsePolicy(JSON.stringify({
  brain: "wss://work.example.test/connector", projects: "*", agents: { t3: true, codex: true, lovable: true, v0: true },
  actions: ["follow_up", "start_work", "settle"], maxRuntimeMode: "auto", documents: "all", rules: "start", reach: "ask", guard: ["git push*"],
}));

test("ceiling omissions leave the local settings intact and every field can only narrow", () => {
  const original = localPolicy();
  for (const c of [null, {}, { actions: undefined, documents: undefined, agents: undefined }]) {
    assert.deepEqual(applyCeiling(original, c), { policy: original, blockedByOrg: new Set() });
  }
  const { policy, blockedByOrg } = applyCeiling(original, {
    agents: ["t3", "claude"], actions: ["settle", "archive"], maxRuntimeMode: "auto-accept-edits", steer: false, answer: false,
    documents: "project", rules: "send", reach: "notify", projects: [], guard: ["git push*", "terraform apply*"],
  });
  assert.deepEqual(policy, { ...original, lovable: false, v0: false, codex: false, actions: ["settle"], deniedImplied: ["unsettle"], maxRuntimeMode: "auto-accept-edits",
    steer: false, answer: false, documents: "project", rules: "send", reach: "notify", projects: [], guard: ["git push*", "terraform apply*"] });
  assert.ok(blockedByOrg.has("actions") && blockedByOrg.has("lovable"));
  assert.deepEqual(applyCeiling(policy, {
    agents: ["t3", "v0"], actions: ["start_work", "settle"], maxRuntimeMode: "full-access", steer: true, answer: true,
    documents: "all", rules: "start", reach: "call", projects: [tmpdir()], guard: [],
  }).policy, policy);
  assert.deepEqual(original, localPolicy());
  const followOnly = applyCeiling(original, { actions: ["follow_up"] }).policy;
  assert.ok(allows(followOnly, "follow_up") && !allows(followOnly, "stop"));
  assert.ok(allows(applyCeiling(original, { actions: ["follow_up", "stop"] }).policy, "stop"));
  assert.throws(() => applyCeiling(original, { actions: "settle" as never }), /Invalid/);
  assert.throws(() => applyCeiling(original, { documents: "yes" as never }), /Invalid/);
});

test("both sets of real project roots apply, including symlinks and cached items", async (t) => {
  const { dir } = fixture(t);
  const parent = join(dir, "work"), sub = join(parent, "team"), other = join(dir, "work-other");
  for (const p of [sub, other]) mkdirSync(p, { recursive: true });
  symlinkSync(other, join(sub, "outside"), "junction");
  symlinkSync(sub, join(dir, "alias"), "junction");
  const base = { ...localPolicy(), projects: [parent] };
  const effective = applyCeiling(base, { projects: [join(dir, "alias"), other] }).policy;
  assert.ok(visible(effective, sub));
  assert.ok(!visible(effective, parent));
  assert.ok(!visible(effective, join(sub, "outside", "file")));
  assert.deepEqual(applyCeiling(base, { projects: [dir] }).policy.projects, [parent]);
  const items = [item("in", { parentId: "out" }), item("out")];
  const fake = Object.assign(new FakeAdapter(items), {
    indexedList: () => ({ items, iconRoots: new Set<string>(), nextSnooze: Infinity }),
    workFolder: () => parent,
    docContext: (id: string) => ({ agent: "codex" as const, cwd: id === "in" ? sub : parent }),
  });
  const local = new Local([{ prefix: "codex", adapter: fake }], base);
  assert.equal((await local.view()).items[0].parentId, "codex:out");
  const pending = local.view();
  local.setCeiling({ projects: [sub] });
  const narrowed = await pending;
  assert.deepEqual(narrowed.items.map((i) => [i.id, i.parentId]), [["codex:in", null]]);
  assert.deepEqual(local.places(), []);
  assert.deepEqual((await local.list()).map((i) => i.id), ["codex:in"]);
  await assert.rejects(local.report("codex:out"), /organization/);
  assert.equal((await local.execute({ kind: "settle", itemId: "codex:out" }, "k")).ok, false);
  assert.equal(fake.executed.length, 0);
  local.setCeiling({});
  assert.equal((await local.view()).items[0].parentId, "codex:out");
});

test("org refusals cover documents, disabled agents, actions, pending answers, steering and profiles", async () => {
  const fake = new FakeAdapter([item("q", { pendingQuestion: true }), item("busy", { status: "running" })]);
  const local = new Local([{ prefix: "codex", adapter: fake }], localPolicy());
  local.setCeiling({ agents: ["t3"] });
  assert.deepEqual(await local.list(), []);
  assert.equal(local.actions.length, 0);
  assert.deepEqual(local.connections(), []);
  await assert.rejects(local.replies("codex:q"), /organization/);
  assert.match((await local.check({ kind: "settle", itemId: "codex:q" }))!, /organization/);
  local.setCeiling({ documents: "off", maxRuntimeMode: "approval-required", answer: false, steer: false });
  await assert.rejects(local.readDocument("codex:q", "1234567890abcdef"), /organization/);
  const why = await local.check({ kind: "start_work", placeId: "codex:p-proj", message: "go", profile: { name: "Build", runtimeMode: "auto", workspace: "root", interactionMode: "default" } });
  assert.match(why!, /organization/);
  assert.doesNotMatch(why!, /10and2 agents|maxRuntimeMode/);
  const refusals = local.refusals(await local.list());
  for (const id of ["codex:q", "codex:busy"]) {
    assert.match(refusals[id].follow_up!, /organization/);
    assert.match((await local.check({ kind: "follow_up", itemId: id, message: "go" }))!, /organization/);
  }
  local.setCeiling({ actions: [] });
  assert.match((await local.check({ kind: "settle", itemId: "codex:q" }))!, /organization/);
  local.setCeiling({});
  assert.equal(await local.check({ kind: "settle", itemId: "codex:q" }), null);
  assert.ok(!local.actions.includes("archive"));
});

test("live restrictions cancel waiting schedules, reject new ones and stop CLI signals", async (t) => {
  const { dir } = fixture(t);
  const ledger = new Ledger(dir);
  const policy = localPolicy();
  const local = new Local([{ prefix: "", adapter: new FakeAdapter([item("q")]) }], policy);
  const schedules = new Schedules({ ledger, policy, local, device: "test", gate: () => true });
  const signals = new Signals({ dbPath: ":memory:", reach: () => local.reach, socketPath: ipcPath(dir, "cli.sock") });
  try {
    const socketPath = await signals.start();
    const now = Date.now(), at = new Date(now + 60000).toISOString();
    const send = { v: 1, id: "send", action: { kind: "follow_up", itemId: "q", message: "go" }, when: { at }, until: at,
      guard: { agreedAt: new Date(now).toISOString(), running: false, lastRunAt: null, questionId: null }, said: "Send go", zone: "UTC" };
    schedules.set(1, [send], now);
    assert.equal(schedules.view()[0].state, "waiting");
    local.setCeiling({ rules: "off", reach: "off" });
    schedules.policyChanged();
    signals.policyChanged(local);
    assert.equal(schedules.view()[0].code, "org");
    const result = schedules.set(2, [{ ...send, id: "next" }], now);
    assert.ok("held" in result && result.held[0].code === "org");
    const answer = await callSignalsIpc({ op: "submit", verb: "tell", text: "hello" }, { socketPath });
    assert.match(answer.stderr ?? "", /organization/);
    assert.deepEqual(signals.list(), []);
  } finally { signals.close(); await ledger.close(); }
});

test("the separate command hook reads both lists and fails closed on a malformed extra list", (t) => {
  const { dir } = fixture(t);
  const path = join(dir, "connector.json");
  writeFileSync(path, JSON.stringify({ guard: ["git push*"] }));
  writeFileSync(orgGuardPath(path), JSON.stringify({ guard: ["terraform apply*"] }));
  assert.deepEqual(readGuard(path), ["git push*", "terraform apply*"]);
  writeFileSync(orgGuardPath(path), "bad");
  assert.equal(readGuard(path), null);
});

test("--no-brain removes old brain assets and keeps the connector bundles and Windows folder helper", (t) => {
  const { dir } = fixture(t);
  for (const name of ["src", "node_modules"]) symlinkSync(join(root, name), join(dir, name), "junction");
  for (const name of ["build.mjs", "package.json"]) copyFileSync(join(root, name), join(dir, name));
  const dist = join(dir, "dist");
  mkdirSync(join(dist, "brain"), { recursive: true });
  writeFileSync(join(dist, "brain", "main.js"), "old");
  const build = spawnSync(NODE, ["build.mjs", "--no-brain"], { cwd: dir, encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr);
  assert.deepEqual(readdirSync(dist).sort(), ["10and2.js", "hook.js", "win32"]);
  assert.deepEqual(readFileSync(join(dist, "win32", "folder.node")), readFileSync(join(root, "src", "win32", "folder.node")));
});
