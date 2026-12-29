import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { maskedEmail, proof, randomHex } from "../src/util.ts";
import { NODE, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";

import { installHooks } from "../src/claude/hooks.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const timeout = 5000 * SLOW;
test("token prints 32 fresh random bytes and their SHA-256 without requiring configuration", () => {
  const run = () => spawnSync(NODE, [main, "token"], { encoding: "utf8", timeout });
  const a = run(); const b = run();
  assert.equal(a.status, 0, a.stderr);
  const token = /^TENANDTWO_TOKEN=(.+)$/m.exec(a.stdout)![1];
  const hash = /^tokenSha256=(.+)$/m.exec(a.stdout)![1];
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.equal(hash, createHash("sha256").update(token).digest("hex"));
  assert.notEqual(a.stdout, b.stdout);
});

test("hooks install, report and uninstall in the Claude Code settings they're pointed at, keeping the user's own", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-hooks-"));
  t.after(() => removeDir(dir));
  const own = { hooks: { Stop: [{ hooks: [{ type: "command", command: "my-own-hook" }] }] }, theme: "dark" };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(own));
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  const run = (...args: string[]) => spawnSync(NODE, [main, "hooks", ...args], { env, encoding: "utf8", timeout });
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /are installed/);
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(settings.theme, "dark");
  assert.ok(JSON.stringify(settings.hooks.Stop).includes("my-own-hook"));
  assert.ok(JSON.stringify(settings.hooks.Stop).includes("10and2 hook"));
  // The one PermissionRequest hook is limited to Claude's own questions, and waits rather than running in the background.
  assert.deepEqual(settings.hooks.PermissionRequest.map((e: any) => [e.matcher, e.hooks[0].async, e.hooks[0].timeout]), [["AskUserQuestion|ExitPlanMode", undefined, 21600]]);
  assert.equal(run("uninstall").status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), own);
  assert.match(run("status").stdout, /aren't installed/);
  assert.equal(run("bogus").status, 1);
});

test("the hook command is silent and succeeds when no connector is listening", () => {
  const dir = mkdtempSync(join(tmpdir(), "connector-hook-"));
  // As src/main.ts's own shebang starts it (the launchers do the same): on Node 22, node:sqlite's experimental notice
  // would otherwise be the output.
  const r = spawnSync(NODE, ["--disable-warning=ExperimentalWarning", main, "hook"], {
    // Its own state folder too: on Windows the pipe's name is read from there, and this computer's connector may be running.
    env: { ...process.env, XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir }, input: JSON.stringify({ session_id: "00000000-0000-4000-8000-000000000000", hook_event_name: "Stop" }), encoding: "utf8", timeout,
  });
  removeDir(dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, "");
});

test("the hook command is silent and succeeds when a connector is listening, and its event arrives", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-hook-"));
  t.after(() => removeDir(dir));
  // The adapter's end, as claude/adapter.ts listens: a socket file, or on Windows a pipe named in hooks.pipe that first
  // proves itself to the hook.
  const secret = randomHex();
  const path = WINDOWS ? `\\\\.\\pipe\\10and2-hooktest-${randomHex()}` : join(dir, "10and2", "hooks.sock");
  if (WINDOWS) { mkdirSync(join(dir, "10and2", "claude"), { recursive: true }); writeFileSync(join(dir, "10and2", "claude", "hooks.pipe"), `${path}\n${secret}`); }
  else mkdirSync(join(dir, "10and2"));
  const got: string[] = [];
  const server = createServer((c) => {
    let text = "";
    c.on("data", (b) => {
      text += b;
      if (WINDOWS && text.includes("\n") && !got.length && text.startsWith("{\"nonce\"")) {
        const [line, rest = ""] = [text.slice(0, text.indexOf("\n")), text.slice(text.indexOf("\n") + 1)];
        c.write(proof(secret, JSON.parse(line).nonce) + "\n");
        text = rest;
      }
    });
    c.on("end", () => { got.push(text.trim()); c.end(); });
  });
  await new Promise<void>((r) => server.listen(path, r));
  t.after(() => server.close());
  const child = spawn(NODE, ["--disable-warning=ExperimentalWarning", main, "hook"], { env: { ...process.env, XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (b) => { out += b; }); child.stderr.on("data", (b) => { out += b; });
  child.stdin.end(JSON.stringify({ session_id: "00000000-0000-4000-8000-000000000000", hook_event_name: "Stop" }));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0, out);
  assert.equal(out, "");
  assert.match(got.join(""), /"hook_event_name":"Stop"/);
});

test("no command prints the usage instead of starting a connector", () => {
  const r = spawnSync(NODE, [main], { encoding: "utf8", timeout });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /10and2 setup/);
  const wrong = spawnSync(NODE, [main, "nonsense"], { encoding: "utf8", timeout });
  assert.equal(wrong.status, 64);
  assert.match(wrong.stderr, /There's no "nonsense" command\. .*10and2 help.* lists them/);
});

test("a login service started before the keyring opens waits for the credential instead of giving up", { skip: WINDOWS && "Windows has no keyring to wait for" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-wait-"));
  const config = join(dir, "config", "10and2");
  mkdirSync(config, { recursive: true });
  // Port 9 refuses at once; the link only has to start, not succeed.
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: [], t3: false, claude: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: join(dir, "claude"), TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_TOKEN: "" };
  const child = spawn(NODE, [main, "run", "--wait-for-credential=0.1"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // Stopped, and waited for, before its folder goes: Windows won't remove a file a running process holds.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) await new Promise((r) => { child.once("exit", r); child.kill("SIGKILL"); });
    removeDir(dir);
  });
  let out = "";
  const seen = (re: RegExp) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`never saw ${re} in:\n${out}`)), timeout);
    const check = () => { if (re.test(out)) { clearTimeout(timer); resolve(); } };
    child.stdout.on("data", (d) => { out += d; check(); });
    child.stderr.on("data", (d) => { out += d; check(); });
    check();
  });
  await seen(/no credential readable/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(child.exitCode, null, "still waiting, not exited");
  writeFileSync(join(config, "credentials.json"), JSON.stringify({ "http://127.0.0.1:9": "dc1.x.y.z" }), { mode: 0o600 });
  await seen(/linking to http:\/\/127\.0\.0\.1:9/);
  assert.doesNotMatch(readFileSync(join(dir, "state", "10and2", "status.json"), "utf8"), /waiting for the credential/, "no longer waiting");

  // Run by hand (no flag), an unpaired machine is told so and the connector exits.
  rmSync(join(config, "credentials.json"));
  const once = spawnSync(NODE, [main, "run"], { env, encoding: "utf8", timeout });
  assert.equal(once.status, 78);
  assert.match(once.stdout + once.stderr, /isn't paired/);
});

test("on Windows the login service doesn't wait for a key it can't read: it stops as unpaired, and says what to do", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-nowait-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: [], t3: false, claude: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), CLAUDE_CONFIG_DIR: join(dir, "claude"), TENANDTWO_TOKEN: "" };
  // As Windows' supervisor runs it (service.ts CONNECTOR), on a Windows of the test's own: no key in credentials.json.
  const win32 = `--import=data:text/javascript,Object.defineProperty(process, "platform", { value: "win32" })`;
  const r = spawnSync(NODE, [win32, main, "run", "--wait-for-credential=0.1"], { env, encoding: "utf8", timeout });
  assert.equal(r.status, 78, `stopped, not restarted: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /isn't paired with http:\/\/127\.0\.0\.1:9\. Run `10and2 setup`/);
  assert.doesNotMatch(r.stdout + r.stderr, /keyring|checking every/);
  assert.equal(JSON.parse(readFileSync(join(dir, "state", "10and2", "status.json"), "utf8")).error, "not paired");
});

test("on Windows a key that's there but can't be read is tried again before the connector stops as unpaired", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-retry-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: [], t3: false, claude: true }));
  // PowerShell is found by its absolute path under SystemRoot. Give the child an empty
  // Windows folder after Node starts, so the simulated failure never runs the host's PowerShell.
  writeFileSync(join(config, "credentials.json"), JSON.stringify({ "http://127.0.0.1:9": "dpapi:AAAA" }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), CLAUDE_CONFIG_DIR: join(dir, "claude"), TENANDTWO_TOKEN: "" };
  const win32 = `--import=data:text/javascript,Object.defineProperty(process, "platform", { value: "win32" }); process.env.SystemRoot = process.env.USERPROFILE`;
  const started = Date.now();
  const r = spawnSync(NODE, [win32, main, "run", "--wait-for-credential"], { env, encoding: "utf8", timeout: timeout + 10_000 });
  assert.equal(r.status, 78, `${r.stdout}${r.stderr}`);
  assert.ok(Date.now() - started >= 6000, "tried twice more, 3 s apart");
  assert.match(r.stdout, /isn't paired/);
});

test("the running connector names its own socket and settings in the gate's entries, where they're installed (stage 4's fix4 review)", { skip: WINDOWS && "the gate's entry names no socket on Windows: its pipe is new at each start" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-gate-"));
  const config = join(dir, "config", "10and2"), claude = join(dir, "claude");
  mkdirSync(config, { recursive: true }); mkdirSync(claude, { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: ["follow_up"], t3: false, claude: true, guard: ["terraform apply*"] }));
  writeFileSync(join(config, "credentials.json"), JSON.stringify({ "http://127.0.0.1:9": "dc1.x.y.z" }), { mode: 0o600 });
  // Installed by a setup whose environment had no XDG_RUNTIME_DIR: another socket than the service's.
  await installHooks(claude, "10and2", true, join(config, "connector.json"), join(dir, "setup-shell", "hooks.sock"));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: claude, TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_TOKEN: "" };
  const child = spawn(process.execPath, [main, "run"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // Stopped, and waited for, before its folder goes: Windows won't remove a file a running process holds.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) await new Promise((r) => { child.once("exit", r); child.kill("SIGKILL"); });
    removeDir(dir);
  });
  let out = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`never linked:\n${out}`)), 10_000);
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; if (/linking to/.test(out)) { clearTimeout(timer); resolve(); } });
  });
  assert.match(out, /the hook that holds commands on your list now names this connector's socket and settings/);
  const bash = JSON.parse(readFileSync(join(claude, "settings.json"), "utf8")).hooks.PreToolUse.find((e: any) => e.matcher === "Bash").hooks[0].command as string;
  assert.ok(bash.includes(` --socket '${join(dir, "10and2", "hooks.sock")}' `), bash);
});

test("status says what this computer may do for later, and lists what it holds, on its own clock", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-held-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2"), state = join(dir, "state", "10and2");
  mkdirSync(config, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: ["follow_up", "start_work"], t3: false, claude: true, rules: "start" }));
  const at = new Date(Date.now() + 3 * 60_000);
  writeFileSync(join(state, "status.json"), JSON.stringify({ pid: process.pid, linked: true, since: new Date().toISOString(), schedules: [
    { at: at.toISOString(), said: "Send “carry on” to API" }, { at: null, said: "Sending “rebase” to API when Schema finishes" },
  ] }));
  // A computer of its own with Claude Code on it, which `agents` below needs: a CI runner has no coding agent.
  mkdirSync(join(dir, "claude", "projects"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...isolated(dir), TZ: "UTC" };
  const r = spawnSync(process.execPath, [main, "status"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  const hm = `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}`;
  assert.match(r.stdout, /For later +send messages and start threads/);
  assert.ok(r.stdout.includes(`Holding 2 for later: ${hm}${at.getUTCDate() === new Date().getUTCDate() ? "" : " tomorrow"} Send “carry on” to API; Sending “rebase” to API when Schema finishes`), r.stdout);
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: ["follow_up"], t3: false, claude: true, rules: "start", documents: "all" }));
  writeFileSync(join(state, "status.json"), JSON.stringify({ pid: process.pid, linked: true, since: new Date().toISOString(), schedules: [] }));
  const narrowed = spawnSync(process.execPath, [main, "status"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.match(narrowed.stdout, /For later +send messages\n/, "starting threads later needs new work allowed too");
  assert.match(narrowed.stdout, /Documents +project and plan folders\n/);
  assert.doesNotMatch(narrowed.stdout, /Holding/);

  const changed = spawnSync(process.execPath, [main, "agents", "--yes", "--documents=project"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(JSON.parse(readFileSync(join(config, "connector.json"), "utf8")).documents, "project");
  const after = spawnSync(process.execPath, [main, "status"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.match(after.stdout, /Documents +project folders\n/);

  const featOn = spawnSync(process.execPath, [main, "features", "documents", "on"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.equal(featOn.status, 0, featOn.stderr);
  assert.equal(JSON.parse(readFileSync(join(config, "connector.json"), "utf8")).documents, "all");
  const featList = spawnSync(process.execPath, [main, "features", "list"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.equal(featList.status, 0, featList.stderr);
  assert.match(featList.stdout, /documents +on \(project and plan folders\)/);
  const featOff = spawnSync(process.execPath, [main, "features", "documents", "off"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.equal(featOff.status, 0, featOff.stderr);
  assert.equal(JSON.parse(readFileSync(join(config, "connector.json"), "utf8")).documents, "off");
  const badFeat = spawnSync(process.execPath, [main, "features", "nope", "on"], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.notEqual(badFeat.status, 0);
  assert.match(badFeat.stderr, /Unknown feature "nope"/);
});

test("features lists agent calls in a terminal too, and calls off never enables other messages", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-calls-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2"), path = join(config, "connector.json");
  mkdirSync(config, { recursive: true });
  const before = { brain: "ws://127.0.0.1:9/connector", projects: [], pollSeconds: 9, documents: "project" };
  writeFileSync(path, JSON.stringify(before));
  const env = { ...isolated(dir), NO_COLOR: "1" };
  const run = (...args: string[]) => spawnSync(NODE, [main, ...args], { env, encoding: "utf8", timeout });
  const calls = (...args: string[]) => run("features", "calls", ...args);
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  const tty = join(dir, "terminal.mjs");
  writeFileSync(tty, 'for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", {value:true});');
  const result = spawnSync(NODE, ["--import", pathToFileURL(tty).href, main, "features"], { env, encoding: "utf8", timeout });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(stripVTControlCharacters(result.stdout), run("features", "list").stdout);
  assert.match(result.stdout, /calls +on +Agent calls.*ask --call.*done --call/);
  assert.match(result.stdout, /Settings → Calls → Ring Me Back/);
  assert.match(run("help").stdout, /10and2 features calls/);
  assert.match(calls().stdout, /reach +call/);
  assert.doesNotMatch(calls("on").stdout, /restarted|next starts/);
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(before), "reading the default doesn't save or restart");
  assert.match(calls("off").stdout, /Agent calls off locally/);
  assert.deepEqual(saved(), { ...before, reach: "ask" });
  assert.match(run("status").stdout, /Agent calls +off locally/);
  for (const reach of ["ask", "notify", "off"]) {
    assert.equal(run("features", "reach", reach).status, 0);
    assert.match(calls("off").stdout, /calls +off/);
    assert.deepEqual(saved(), { ...before, reach });
  }
  assert.notEqual(calls("yes").status, 0);
  assert.equal(saved().reach, "off");
  assert.match(calls("on").stdout, /Agent calls on locally/);
  assert.deepEqual(saved(), { ...before, reach: "call" });
});

test("features and status distinguish a running limit or failed socket from saved call settings", { skip: WINDOWS }, (t) => {
  const run = connectedComputer(t, { pid: process.pid, reach: "ask", cliReady: true, orgReachLimited: true });
  assert.match(run("features").stdout, /calls +off[\s\S]*organization's policy[\s\S]*reach +call/);
  assert.match(run("status").stdout, /Agent calls +off locally/);
  const failed = connectedComputer(t, { pid: process.pid, reach: "call", cliReady: false });
  assert.match(failed("features", "calls").stdout, /calls +unavailable/);
});

test("features poll shows, saves and resets this computer's interval without touching other choices", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-poll-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2"), path = join(config, "connector.json");
  mkdirSync(config, { recursive: true });
  const before = { brain: "ws://127.0.0.1:9/connector", projects: [], agents: { t3: { answer: false } }, reach: "ask", guard: ["terraform apply*"] };
  writeFileSync(path, JSON.stringify(before));
  const env = isolated(dir);
  const run = (...args: string[]) => spawnSync(NODE, [main, ...args], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  const poll = (...args: string[]) => run("features", "poll", ...args);
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  assert.match(poll().stdout, /every 30 seconds \(default\)/);
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(before), "showing the default leaves the file alone");
  const result = poll("5");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /every 5 seconds/);
  assert.match(result.stdout, /next starts/);
  assert.deepEqual(saved(), { ...before, pollSeconds: 5 });
  assert.match(run("features", "list").stdout, /poll +every 5 seconds/);
  assert.match(run("status").stdout, /Local checks +every 5 seconds/);
  assert.doesNotMatch(poll("5").stdout, /saved|restarted|next starts/, "an unchanged interval does not restart the connector");
  for (const input of ["0", "1.5", "5s", "1e2", "2147484"]) {
    const invalid = poll(input);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /whole number of seconds/);
  }
  assert.deepEqual(saved(), { ...before, pollSeconds: 5 });
  assert.equal(run("features", "reach", "notify").status, 0);
  assert.equal(saved().pollSeconds, 5);
  assert.equal(poll("default").status, 0);
  assert.deepEqual(saved(), { ...before, reach: "notify" });
  assert.match(poll().stdout, /every 30 seconds \(default\)/);
  writeFileSync(path, JSON.stringify({ ...before, pollSeconds: -1 }));
  assert.equal(poll("default").status, 0, "can fix an invalid hand-edited interval");
  assert.deepEqual(saved(), before);
});

test("features settled shows, sets and resets how far back settled threads go", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-settled-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2"), path = join(config, "connector.json");
  mkdirSync(config, { recursive: true });
  const before = { brain: "ws://127.0.0.1:9/connector", pollSeconds: 5 };
  writeFileSync(path, JSON.stringify(before));
  const run = (...args: string[]) => spawnSync(NODE, [main, ...args], { env: isolated(dir), encoding: "utf8", timeout: 10_000 * SLOW });
  const settled = (...args: string[]) => run("features", "settled", ...args);
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  assert.match(settled().stdout, /open threads, and settled ones active in the last 14 days \(default\)/);
  assert.equal(settled("30").status, 0);
  assert.deepEqual(saved(), { ...before, settledDays: 30 });
  assert.match(run("features", "list").stdout, /settled +active in the last 30 days/);
  assert.match(run("status").stdout, /Settled +threads active in the last 30 days/);
  for (const input of ["0", "1.5", "2w", "3651"]) {
    const invalid = settled(input);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /whole number of days/);
  }
  assert.equal(settled("all").status, 0);
  assert.deepEqual(saved(), { ...before, settledDays: "all" });
  assert.match(settled().stdout, /however old/);
  assert.equal(settled("default").status, 0);
  assert.deepEqual(saved(), before);
});

test("features poll restarts the running service once per change and reports an unconfirmed restart", { skip: WINDOWS && "fake launchctl or systemctl on PATH" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-poll-service-"));
  t.after(() => removeDir(dir));
  const mac = process.platform === "darwin";
  const bin = join(dir, "bin"), config = join(dir, "config", "10and2");
  const service = mac ? join(dir, "Library", "LaunchAgents") : join(dir, "config", "systemd", "user");
  for (const folder of [bin, config, service]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(service, mac ? "com.selfdeprecated.10and2.plist" : "10and2.service"), "");
  const path = join(config, "connector.json");
  writeFileSync(path, JSON.stringify({ brain: "ws://127.0.0.1:9/connector" }));
  writeFileSync(join(bin, mac ? "launchctl" : "systemctl"), `#!/bin/sh
case "$*" in
  print*) echo 'state = running' ;;
  *is-active*) echo active ;;
  kickstart*|*restart*) echo restart >> "$HOME/calls"; test ! -f "$HOME/refuse" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...isolated(dir), PATH: bin, TENANDTWO_NO_SERVICE: "0" };
  const poll = (value: string) => spawnSync(NODE, [main, "features", "poll", value], { env, encoding: "utf8", timeout });
  assert.match(poll("5").stdout, /restarted/);
  assert.equal(poll("5").status, 0);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "restart\n");
  writeFileSync(join(dir, "refuse"), "");
  const reset = poll("default");
  assert.match(reset.stdout + reset.stderr, /didn't confirm a restart.*10and2 autostart on/);
  assert.doesNotMatch(reset.stdout, /restarted/);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).pollSeconds, undefined);
});

/** A computer of the test's own: nothing of this one's agents, settings or login services is read or changed. */
function isolated(dir: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(XDG_|CLAUDE_|CODEX_|PI_|T3|OPENCODE|GEMINI_|COPILOT_|CURSOR_|TENANDTWO_|FORCE_COLOR$)/i.test(k)) delete env[k];
  return { ...env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: join(dir, "claude"),
    PI_CODING_AGENT_DIR: join(dir, "pi"), COPILOT_HOME: join(dir, "copilot"), PATH: join(dir, "nothing"), TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_NO_SERVICE: "1", TENANDTWO_COMMAND: "10and2", TENANDTWO_TOKEN: "" };
}
/** A computer set up with a brain at port 9, its key on disk, and `status` as the connector last wrote it. */
function connectedComputer(t: { after: (f: () => void) => void }, status: object) {
  const dir = mkdtempSync(join(tmpdir(), "connector-state-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2"), state = join(dir, "state", "10and2");
  mkdirSync(config, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", t3: false, claude: true }));
  writeFileSync(join(config, "credentials.json"), JSON.stringify({ "http://127.0.0.1:9": "a-token" }), { mode: 0o600 });
  writeFileSync(join(state, "status.json"), JSON.stringify(status));
  const env = isolated(dir);
  return (...args: string[]) => spawnSync(process.execPath, [main, ...args], { env, encoding: "utf8", timeout: 10_000 * SLOW });
}

test("a computer 10 & 2 disconnected says so in status and setup, and how to connect it again, not 'already connected'", (t) => {
  // Stopped for good (exit 78), as the connector leaves it when its key is refused.
  const run = connectedComputer(t, { pid: 2 ** 22 + 17, linked: false, fatal: true, error: "this computer was disconnected (revoked on the website, or set up again elsewhere)" });
  const status = run("status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout + status.stderr, /Disconnected from your brain at 127\.0\.0\.1:9: this computer was disconnected \(revoked on the website/);
  assert.match(status.stdout, /To connect it again: 10and2 revoke, then 10and2 setup\./);
  const setup = run("setup", "--yes", "--no-autostart");
  assert.equal(setup.status, 1);
  assert.doesNotMatch(setup.stdout + setup.stderr, /already connected/);
  assert.match(setup.stdout + setup.stderr, /This computer was disconnected from your brain at 127\.0\.0\.1:9/);
  assert.match(setup.stdout, /To connect it again: 10and2 revoke, then 10and2 setup\./);
});

test("status says when the running connector is an older version than the one installed, and when T3 Code stopped on its own", { skip: WINDOWS && "Windows tells a running connector by its ledger's lock" }, (t) => {
  const run = connectedComputer(t, { pid: process.pid, version: "0.0.1", linked: true, since: new Date().toISOString(), t3Error: "T3 Code refused 10 & 2's session (revoked there?)" });
  const status = run("status");
  assert.equal(status.status, 0, status.stderr);
  const out = status.stdout + status.stderr;
  assert.match(out, /It's running 0\.0\.1, and \d+\.\d+\.\d+ is installed: stop it and 10and2 run again for/);
  assert.match(out, /T3 Code refused 10 & 2's session \(revoked there\?\)\. The other agents stay connected/);
  const current = connectedComputer(t, { pid: process.pid, version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, linked: true, since: new Date().toISOString() });
  assert.doesNotMatch(current("status").stdout, /It's running/);
});

test("status distinguishes the active polling interval from a change waiting for restart", { skip: WINDOWS && "Windows tells a running connector by its ledger's lock" }, (t) => {
  const run = connectedComputer(t, { pid: process.pid, pollSeconds: 5, linked: true, since: new Date().toISOString() });
  const status = run("status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Local checks +every 5 seconds for missed updates/);
  assert.match(status.stdout, /After restart, checks will run every 30 seconds/);
  assert.match(run("features", "poll").stdout, /every 30 seconds \(default\)/);
});

test("uninstall removes 10and2's Copilot extension too, and turns off the setting it turned on", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-uninstall-copilot-"));
  t.after(() => removeDir(dir));
  const env = isolated(dir);
  const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.equal(run("copilot", "install").status, 0);
  const extension = join(dir, "copilot", "extensions", "10and2", "extension.mjs");
  assert.ok(existsSync(extension));
  const r = run("uninstall", "--yes");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Removed its Copilot extension[\s\S]*Deleted its settings and files/);
  assert.equal(existsSync(extension), false);
  assert.notEqual(JSON.parse(readFileSync(join(dir, "copilot", "settings.json"), "utf8")).enabledFeatureFlags?.EXTENSIONS, true);
  assert.doesNotMatch(run("uninstall", "--yes").stdout, /Removed/, "nothing left to remove");
});

test("10and2 cursor adds its hook beside the user's own, and uninstall takes only that away", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-cursor-hook-"));
  t.after(() => removeDir(dir));
  const cursor = join(dir, "cursor-data"), hooks = join(cursor, "hooks.json"), own = { version: 1, hooks: { stop: [{ command: "./mine.sh" }] } };
  mkdirSync(cursor); writeFileSync(hooks, JSON.stringify(own));
  const env = { ...isolated(dir), CURSOR_DATA_DIR: cursor };
  const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  assert.match(run("cursor", "status").stdout, /isn't installed/);
  assert.match(run("cursor", "install").stdout, /hook is installed/);
  assert.equal(JSON.parse(readFileSync(hooks, "utf8")).hooks.stop.length, 2);
  assert.match(run("uninstall", "--yes").stdout, /Removed its Cursor hook/);
  assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")), own);
  assert.equal(existsSync(join(cursor, "10and2")), false);
  assert.notEqual(run("cursor", "nonsense").status, 0);
});

test("uninstall signs out of Lovable and v0 and deletes their OAuth tokens; setup error names Lovable and v0", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connector-uninstall-builders-"));
  t.after(() => removeDir(dir));
  const config = join(dir, "config", "10and2");
  mkdirSync(config, { recursive: true });
  const credsPath = join(config, "credentials.json");
  writeFileSync(credsPath, JSON.stringify({
    "oauth-lovable": Buffer.from(JSON.stringify({ access: "a", clientId: "c", tokenEndpoint: "https://mcp.lovable.dev/token" })).toString("base64url"),
  }), { mode: 0o600 });
  const env = isolated(dir);
  const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { env, encoding: "utf8", timeout: 10_000 * SLOW });
  const r = run("uninstall", "--yes");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Signed out of Lovable and v0/);
  assert.equal(existsSync(credsPath), false);

  // With no local coding agent and no builder tokens, setup names Lovable and v0 and how to sign in.
  const noAgents = run("setup", "--yes", "--no-autostart");
  assert.notEqual(noAgents.status, 0);
  assert.match(noAgents.stdout + noAgents.stderr, /10and2 lovable login.*10and2 v0 login/);
});

test("status shows an email mostly hidden: two characters (one of a two-character name), three stars, the whole domain", () => {
  assert.equal(maskedEmail("jordan.ohare@gmail.com"), "jo***@gmail.com");
  assert.equal(maskedEmail("abc@x.io"), "ab***@x.io");
  assert.equal(maskedEmail("jo@example.test"), "j***@example.test");
  assert.equal(maskedEmail("j@example.test"), "j***@example.test");
  assert.equal(maskedEmail("odd\"@\"name@host.dk"), "od***@host.dk", "the domain is after the last @");
  assert.equal(maskedEmail("no-at-sign"), "no***");
  // Counted in characters, never half of one.
  assert.equal(maskedEmail("a😀@x.io"), "a***@x.io");
  assert.equal(maskedEmail("😀😀😀@x.io"), "😀😀***@x.io");
});
