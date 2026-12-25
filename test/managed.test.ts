import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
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
import { connectorJob, runEntry, Service, systemdUnit } from "../src/service.ts";
import { Schedules } from "../src/schedules.ts";
import { callSignalsIpc, Signals } from "../src/signals.ts";
import { FakeAdapter, item } from "./fakes.ts";
import { harness, until } from "./fixtures/claude/helpers.ts";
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
  write(managedConfig);
  const unavailable = run(["setup", "--yes", "--no-autostart"]);
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.out, /requires the OS credential store/);
  assert.doesNotMatch(unavailable.out, /ABCD-EFGH|Saving its key/);
  write({ ...managedConfig, requireKeychain: false });
  const paired = run(["setup", "--yes", "--no-autostart"]);
  assert.equal(paired.status, 0, paired.out);
  assert.doesNotMatch(paired.out, /10and2 check/);
  assert.equal(JSON.parse(readFileSync(defaultPolicyPath(env), "utf8")).brain, "wss://work.example.test/connector");
  for (const cmd of ["status", "whoami"]) assert.match(run([cmd]).out, /Managed by Example/);
  assert.doesNotMatch(run(["status"]).out, /every project|send messages|follow up/);
  const offline = run(["status", "--verbose"]);
  assert.match(offline.out, /device abcdefghijklmnop of user_a/);
  assert.match(offline.out, /Link wss:\/\/work.example.test\/connector/);
  assert.doesNotMatch(offline.out, /every project|send messages|follow up|10and2 check/);
  for (const args of [["run", "--service-name=10and2"], ["login-service", "connector", "--service-name=10and2"]]) {
    const r = run(args);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /different 10 & 2 installation/);
    assert.ok(!existsSync(join(stateDirectory(env), "status.json")));
  }
  writeFileSync(defaultPolicyPath(env), JSON.stringify({ brain: "wss://10and2.selfdep.com/connector" }));
  for (const cmd of ["run", "whoami", "status", "revoke"]) assert.match(run([cmd]).out, /Only https:\/\/work.example.test is allowed/);
});

test("a system-wide managed installation retires a legacy personal service while a per-job config preserves it", { skip: process.platform !== "linux" }, async (t) => {
  const { dir, env } = fixture(t);
  const folder = join(env.XDG_CONFIG_HOME, "systemd", "user");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, "systemctl"), "", { mode: 0o755 });
  const l = { program: ["/opt/10and2"], path: dir };
  const file = join(folder, "10and2.service");
  writeFileSync(file, systemdUnit(l).replace(" --service-name=10and2", ""));
  const calls: string[] = [];
  const service = (config?: string, refuse = false) => new Service({
    platform: "linux", home: dir, job: connectorJob(env),
    env: { ...env, TENANDTWO_NO_SERVICE: undefined, TENANDTWO_MANAGED_CONFIG: config, PATH: dir, TENANDTWO_SYSTEMD_DIR: dir, DISPLAY: ":0" },
    runner: async (name, args) => {
      if (refuse && args.includes("disable")) return null;
      calls.push(name + " " + args.join(" "));
      return args.includes("is-active") ? "active" : "";
    },
  });
  const scoped = service(env.TENANDTWO_MANAGED_CONFIG);
  assert.ok(!await scoped.needsMigration());
  assert.ok((await scoped.install(l)).running);
  assert.ok(existsSync(file));
  assert.ok(!calls.some((c) => c.includes("disable")));
  assert.ok((await service().state()).running);
  assert.ok(await service().needsMigration(), "a running connector can still need migration");
  await assert.rejects(service(undefined, true).install(l), /Couldn't stop the personal connector/);
  assert.ok(existsSync(file));
  const system = await service().install(l);
  assert.match(system.note ?? "", /personal connector no longer starts/);
  assert.ok(!existsSync(file));
  assert.ok(calls.includes("systemctl --user disable --now 10and2.service"));
  assert.match(readFileSync(system.where, "utf8"), /--service-name=10and2-business/);
  assert.ok(!await service().needsMigration());
  assert.ok((await service().install(l)).running);
  assert.equal(calls.filter((c) => c.includes("disable")).length, 1);
});

test("a paired laptop retries the login service without another approval and reports a failed install", { skip: process.platform !== "linux" }, async (t) => {
  const { dir, env, write } = fixture(t);
  write({ ...managedConfig, requireKeychain: false });
  const e = { ...env, TENANDTWO_NO_SERVICE: undefined, TENANDTWO_CREDENTIAL_STORE: "file", PATH: dir, DISPLAY: ":0", TENANDTWO_SYSTEMD_DIR: dir };
  const creds = new Credentials({ env: e });
  await creds.save(origin, "dc1.dXNlcl9h.abcdefghijklmnop.secret");
  writeFileSync(defaultPolicyPath(e), JSON.stringify({ brain: "wss://work.example.test/connector", projects: "*" }));
  const run = (fail: boolean) => {
    const preload = `globalThis.fetch = async url => { if (url !== "${origin}/connector/me") console.log("unexpected request"); return Response.json({}); };`;
    const r = spawnSync(NODE, ["--import", "data:text/javascript," + encodeURIComponent(preload), join(root, "src", "main.ts"), "setup", "--yes"], {
      env: { ...e, FAIL: fail ? "1" : "" }, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(r.error);
    assert.doesNotMatch(r.stdout, /unexpected request|ABCD-EFGH/);
    return r;
  };
  mkdirSync(stateDirectory(e), { recursive: true });
  const linked = { pid: process.pid, brain: origin, linked: true, since: new Date().toISOString(), threads: 2, projects: 1 };
  writeFileSync(join(dir, "systemctl"), `#!/bin/sh
if [ "$FAIL" = 1 ]; then exit 1; fi
if [ "$2" = restart ]; then echo '${JSON.stringify(linked)}' > "$XDG_STATE_HOME/10and2-business/status.json"; fi
echo active
`, { mode: 0o755 });
  const failed = run(true);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /systemctl --user failed/);
  const owner = new Ledger(stateDirectory(e));
  let retried;
  try { retried = run(false); } finally { await owner.close(); }
  assert.equal(retried.status, 0, retried.stdout + retried.stderr);
  assert.match(retried.stdout, /Starts at login/);
  assert.match(retried.stdout, /Connected .*2 threads in 1 project/);
  assert.equal((await creds.load(origin))?.secret, "dc1.dXNlcl9h.abcdefghijklmnop.secret");
});

test("the running connector reports the effective policy and a second process cannot overwrite its status", async (t) => {
  const { dir, env, write } = fixture(t);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const brain = "http://" + address;
  write({ ...managedConfig, brain, requireKeychain: false });
  const e = { ...env, SystemRoot: process.env.SystemRoot, PATH: dir, TENANDTWO_CREDENTIAL_STORE: "file" };
  const file = join(stateDirectory(e), "status.json");
  const read = () => existsSync(file) && JSON.parse(readFileSync(file, "utf8"));
  const preload = "globalThis.fetch = async () => Response.json({});";
  const main = ["--import", "data:text/javascript," + encodeURIComponent(preload), join(root, "src", "main.ts")];
  const cli = (verb: string) => spawnSync(NODE, [...main, verb], { env: e, encoding: "utf8", timeout: 12_000 });
  await new Credentials({ env: e }).save(brain, "dc1.dXNlcl9h.abcdefghijklmnop.secret");
  writeFileSync(defaultPolicyPath(e), JSON.stringify({
    brain: "ws://" + address + "/connector", agents: { t3: false, claude: true, codex: true },
    projects: "*", actions: ["follow_up", "settle", "snooze", "archive", "start_work"], documents: "all", rules: "start",
  }));
  const strict = { agents: ["codex"], actions: ["settle"], rules: "off", reach: "off", projects: [dir], documents: "off" };
  let wire: WebSocket;
  const update = (policyCeiling: object) => wire.send(JSON.stringify({ jsonrpc: "2.0", method: "driver/policyCeiling", params: { policyCeiling } }));
  server.on("connection", (ws) => {
    wire = ws;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    update(strict);
  });
  const app = spawn(NODE, [...main, "run"], { env: e, stdio: "ignore" });
  const children = [app];
  const waitingJob = async () => {
    const job = spawn(NODE, [...main, ...connectorJob(e).args], { env: e, stdio: ["ignore", "pipe", "ignore"] });
    children.push(job);
    let output = "";
    job.stdout.on("data", (chunk) => output += chunk);
    await until(() => output.includes("waiting for the running connector to stop"), 10_000);
    assert.equal(read()?.pid, app.pid);
    assert.equal(read()?.linked, true);
    assert.equal(server.clients.size, 1);
    return job;
  };
  try {
    await until(() => read()?.linked && read()?.effective?.actions?.[0] === "settle", 15_000);
    const status = cli("status");
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.ok(status.stdout.includes("only " + dir + " in Codex"), status.stdout);
    assert.match(status.stdout, /Codex +on +settle\s*$/m);
    assert.match(status.stdout, /Claude Code +off/);
    assert.match(status.stdout, /For later +nothing/);
    assert.match(status.stdout, /Documents +off/);
    assert.match(status.stdout, /Agent calls +off/);
    assert.match(status.stdout, /under your organization's policy/);
    assert.doesNotMatch(status.stdout, /every project|send messages|follow up|snooze|archive|tidy|10and2 check/);
    const features = cli("features");
    assert.equal(features.status, 0, features.stdout + features.stderr);
    assert.match(features.stdout, /calls +off/);
    assert.match(features.stdout, /documents +off/);
    assert.match(features.stdout, /organization limits document access/);
    const second = cli("run");
    assert.equal(second.status, 78, second.stdout + second.stderr);
    assert.match(second.stdout, /already running/);
    assert.equal(read()?.pid, app.pid);
    update({ ...strict, actions: ["settle", "unsettle"], documents: "project" });
    await until(() => read()?.effective?.documents === "project", 10_000);
    const changed = cli("status");
    assert.match(changed.stdout, /settle · undo settle/);
    assert.match(changed.stdout, /Documents +project folders/);
    // A login job can start while this terminal owns the link. Stopping a waiting
    // job leaves the terminal alone. Leaving it running lets it take over at exit.
    const cancelled = await waitingJob();
    const gone = once(cancelled, "exit");
    cancelled.kill("SIGTERM");
    await gone;
    assert.equal(read()?.pid, app.pid);
    assert.equal(read()?.linked, true);
    const service = await waitingJob();
    const saved = JSON.parse(readFileSync(defaultPolicyPath(e), "utf8"));
    writeFileSync(defaultPolicyPath(e), JSON.stringify({ ...saved, actions: [] }));
    const closed = once(app, "exit");
    app.kill("SIGTERM");
    await closed;
    await until(() => read()?.pid === service.pid && read()?.linked && read()?.effective?.actions?.length === 0, 15_000);
    assert.equal(server.clients.size, 1);
    assert.equal(service.exitCode, null);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, "exit"); child.kill("SIGKILL"); await stopped; }
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a keyring that locks after approval revokes only the new registration and gives recovery steps if the server is down", { skip: process.platform !== "linux" }, (t) => {
  const { dir, env } = fixture(t);
  mkdirSync(join(dir, ".codex", "sessions"), { recursive: true });
  // The keyring takes and returns the preflight probe, then refuses the actual registration.
  writeFileSync(join(dir, "secret-tool"), `#!/bin/sh
case "$*" in
  store*".invalid") read -r probe; echo "$probe" > "$HOME/probe" ;;
  lookup*".invalid") read -r probe < "$HOME/probe"; echo "$probe" ;;
  clear*".invalid") echo cleared > "$HOME/probe" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const preload = `
    globalThis.fetch = async (url, init) => {
      if (url === "${origin}/connector/pair") return Response.json({ deviceCode: "d", userCode: "ABCD-EFGH", verificationUrl: "${origin}/connect", interval: 1 });
      if (url === "${origin}/connector/pair/poll") return Response.json({ status: "approved", credential: "dc1.dXNlcl9h.abcdefghijklmnop.secret" });
      if (url === "${origin}/connector/revoke" && init.method === "POST" && init.headers.authorization === "Bearer dc1.dXNlcl9h.abcdefghijklmnop.secret" && init.redirect === "error") {
        console.log("revocation requested");
        if (process.env.DOWN) throw new Error("offline");
        return Response.json({ ok: true });
      }
      throw new Error("unexpected request");
    };
  `;
  for (const down of ["", "yes"]) {
    const r = spawnSync(NODE, ["--import", "data:text/javascript," + encodeURIComponent(preload), join(root, "src", "main.ts"), "setup", "--yes", "--name=Office", "--no-autostart"], {
      env: { PATH: dir, ...env, DOWN: down }, encoding: "utf8", timeout: 20_000,
    });
    const output = r.stdout + r.stderr;
    assert.ifError(r.error);
    assert.equal(r.status, 1, output);
    assert.match(output, /revocation requested/);
    assert.match(output, /requires the OS credential store/);
    assert.doesNotMatch(output, /abcdefghijklmnop|\.secret/);
    assert.equal(output.includes("Remove Office on your account page"), !!down);
    assert.equal(readFileSync(join(dir, "probe"), "utf8").trim(), "cleared");
    assert.ok(!existsSync(join(configDirectory(env), "credentials.json")));
  }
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
    await assert.rejects(credentials.preflight(), /organization requires the OS credential store/);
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

test("a project policy change immediately reconsiders existing Claude transcripts without a write or restart", async (t) => {
  const h = harness(t, { policy: { projects: "*" }, adapter: { readCacheMs: 60_000, listenHooks: false } });
  const other = join(h.root, "other");
  mkdirSync(other);
  const a = "claude:" + h.completed().id, b = "claude:" + h.completed(undefined, other).id;
  const local = new Local([{ prefix: "claude", adapter: h.adapter }], h.policy);
  const ids = async () => (await local.view()).items.map((i) => i.id).sort();
  local.setCeiling({ projects: [h.cwd] });
  await h.adapter.start();
  assert.deepEqual(await ids(), [a]);
  local.setCeiling({ projects: [h.cwd, other] });
  assert.deepEqual(await ids(), [a, b].sort());
  assert.equal((await local.report(b)).text, "Synthetic answer.");
  local.setCeiling({ projects: [h.cwd] });
  assert.deepEqual(await ids(), [a]);
  await assert.rejects(local.report(b), /organization/);
  local.setCeiling({});
  assert.deepEqual(await ids(), [a, b].sort());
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
  await assert.rejects(local.findDocuments("codex:q", "plan"), /organization/);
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
