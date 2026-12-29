// Greenfield empty-repo support (`10and2 project add|list|remove`, unborn HEAD & jj worktree fallback across
// adapters), Cursor missing-CLI warnings, and actionable `maxRuntimeMode` ceiling refusal messages.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchProfile } from "../src/contract.ts";
import { addWorktree, gitRoot, worktreeStart } from "../src/work.ts";
import { which } from "../src/command.ts";
import { cursorCliWarning, describeFound, detect } from "../src/agents.ts";
import type { Policy } from "../src/policy.ts";
import { Local } from "../src/local.ts";
import { nameCommands } from "../src/wording.ts";
import { ClaudeAdapter } from "../src/claude/adapter.ts";
import { CodexAdapter } from "../src/codex/adapter.ts";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { OpenCodeAdapter } from "../src/opencode/adapter.ts";
import { PiAdapter } from "../src/pi/adapter.ts";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { GeminiSource } from "../src/gemini/source.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import { FakeCodex } from "./fixtures/codex/fake-daemon.ts";
import { harness as claudeHarness } from "./fixtures/claude/helpers.ts";
import { NODE, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const codexProxy = [NODE, fileURLToPath(new URL("./fixtures/codex/proxy.mjs", import.meta.url))];
const timeout = 10_000 * SLOW;
const hasJj = which("jj") !== null;

const buildWorktree: LaunchProfile = { name: "Build", workspace: "worktree", runtimeMode: "full-access", interactionMode: "default" };
const buildAuto: LaunchProfile = { name: "Build", workspace: "worktree", runtimeMode: "auto", interactionMode: "default" };

/**
 * A folder for one test. `after` hooks run in the order they're added, so a test that keeps something open in the
 * folder (an adapter's database) passes `remove: false` and removes it itself once that's closed: Windows refuses to
 * remove a folder with an open file in it.
 */
function tempDir(t: TestContext, prefix: string, remove = true): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  if (remove) t.after(() => removeDir(dir));
  return dir;
}

function isolatedEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(XDG_|CLAUDE_|CODEX_|PI_|T3|OPENCODE|GEMINI_|COPILOT_|CURSOR_|TENANDTWO_|FORCE_COLOR$)/i.test(k)) delete env[k];
  return {
    ...env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: dir,
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    PI_CODING_AGENT_DIR: join(dir, "pi"),
    COPILOT_HOME: join(dir, "copilot"),
    PATH: join(dir, "empty-bin"),
    TENANDTWO_CREDENTIAL_STORE: "file",
    TENANDTWO_NO_SERVICE: "1",
    TENANDTWO_COMMAND: "10and2",
    TENANDTWO_TOKEN: "",
    ...extra,
  };
}

function fakeCommand(bin: string, name: string, out: string) {
  mkdirSync(bin, { recursive: true });
  if (!WINDOWS) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${JSON.stringify(out)}\n`, { mode: 0o755 });
    return;
  }
  writeFileSync(join(bin, `${name}.mjs`), `console.log(${JSON.stringify(out)});\n`);
  writeFileSync(join(bin, `${name}.cmd`), `@ECHO off\r\nnode "%~dp0\\${name}.mjs" %*\r\n`);
}

test("gitRoot recognizes .git, colocated jj, and non-colocated .jj repositories and their subfolders", (t) => {
  const dir = tempDir(t, "greenfield-root-");
  const gitRepo = join(dir, "git-app"), jjColoc = join(dir, "jj-coloc"), jjOnly = join(dir, "jj-only"), plain = join(dir, "plain");
  mkdirSync(join(gitRepo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", gitRepo]);
  mkdirSync(join(jjColoc, "pkg"), { recursive: true });
  mkdirSync(join(jjOnly, "sub"), { recursive: true });
  mkdirSync(plain, { recursive: true });
  if (hasJj) {
    execFileSync("jj", ["git", "init", jjColoc], { stdio: "ignore" });
    execFileSync("jj", ["git", "init", "--no-colocate", jjOnly], { stdio: "ignore" });
  } else {
    mkdirSync(join(jjColoc, ".git"));
    mkdirSync(join(jjColoc, ".jj"));
    mkdirSync(join(jjOnly, ".jj"));
  }
  assert.equal(gitRoot(gitRepo), gitRepo);
  assert.equal(gitRoot(join(gitRepo, "src")), gitRepo);
  assert.equal(gitRoot(jjColoc), jjColoc);
  assert.equal(gitRoot(join(jjColoc, "pkg")), jjColoc);
  assert.equal(gitRoot(jjOnly), jjOnly);
  assert.equal(gitRoot(join(jjOnly, "sub")), jjOnly);
  assert.equal(gitRoot(plain), null);
});

test("worktreeStart and addWorktree fall back in-place on unborn-HEAD git init, jj git init, and non-git folders, then create worktrees once a commit exists", async (t) => {
  const dir = tempDir(t, "greenfield-wt-");
  const gitEmpty = join(dir, "git-empty"), jjColoc = join(dir, "jj-coloc"), jjNoColoc = join(dir, "jj-nocoloc"), plain = join(dir, "plain");
  for (const d of [gitEmpty, jjColoc, jjNoColoc, plain]) mkdirSync(d, { recursive: true });

  // 1. Fresh `git init` with 0 commits (unborn HEAD)
  execFileSync("git", ["init", "-q", "-b", "main", gitEmpty]);
  assert.equal(await worktreeStart(gitEmpty, "HEAD"), null);
  assert.equal(await worktreeStart(gitEmpty, "main"), null);
  assert.equal(await addWorktree(gitEmpty, join(".codex", "worktrees"), "abc123", "main"), gitEmpty);
  assert.equal(existsSync(join(gitEmpty, ".codex", "worktrees")), false);

  // Once the first commit lands, worktree creation succeeds as normal.
  const git = (...args: string[]) => execFileSync("git", ["-C", gitEmpty, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  writeFileSync(join(gitEmpty, "README.md"), "hello\n");
  git("add", "."); git("commit", "-qm", "initial");
  assert.equal(await worktreeStart(gitEmpty, "main"), "main");
  const wt = await addWorktree(gitEmpty, join(".codex", "worktrees"), "abc123", "main");
  assert.equal(wt, join(gitEmpty, ".codex", "worktrees", "10and2-abc123"));
  assert.equal(existsSync(join(wt, "README.md")), true);

  // 2. Fresh `jj git init` (colocated and non-colocated) with 0 commits
  if (hasJj) {
    execFileSync("jj", ["git", "init", jjColoc], { stdio: "ignore" });
    execFileSync("jj", ["git", "init", "--no-colocate", jjNoColoc], { stdio: "ignore" });
  } else {
    execFileSync("git", ["init", "-q", jjColoc]);
    mkdirSync(join(jjColoc, ".jj"));
    mkdirSync(join(jjNoColoc, ".jj"));
  }
  assert.equal(await worktreeStart(jjColoc, "HEAD"), null);
  assert.equal(await worktreeStart(jjColoc, "main"), null);
  assert.equal(await addWorktree(jjColoc, join(".codex", "worktrees"), "jj1", "main"), jjColoc);
  assert.equal(await worktreeStart(jjNoColoc, "HEAD"), null);
  assert.equal(await addWorktree(jjNoColoc, join(".codex", "worktrees"), "jj2", "main"), jjNoColoc);

  // 3. Plain empty folder
  assert.equal(await worktreeStart(plain, "HEAD"), null);
  assert.equal(await addWorktree(plain, join(".codex", "worktrees"), "plain1", "main"), plain);
});

test("every local adapter exposes visible registeredProjects in places() immediately with zero prior sessions", async (t) => {
  const dir = tempDir(t, "greenfield-adapters-", false);
  const allowed = join(dir, "allowed"), gitEmpty = join(allowed, "fresh-git"), jjOnly = join(allowed, "fresh-jj"), hidden = join(dir, "hidden-repo");
  mkdirSync(gitEmpty, { recursive: true });
  mkdirSync(jjOnly, { recursive: true });
  mkdirSync(hidden, { recursive: true });
  execFileSync("git", ["init", "-q", gitEmpty]);
  if (hasJj) execFileSync("jj", ["git", "init", "--no-colocate", jjOnly], { stdio: "ignore" });
  else mkdirSync(join(jjOnly, ".jj"));
  execFileSync("git", ["init", "-q", hidden]);

  const policy: Policy = {
    brain: "wss://unused.invalid/connector",
    projects: [allowed],
    registeredProjects: [gitEmpty, jjOnly, hidden],
    actions: ["follow_up", "settle", "snooze", "archive", "start_work"],
    maxRuntimeMode: "full-access",
    claude: true,
    t3: false,
    codex: true,
    opencode: true,
    pi: true,
    gemini: true,
    copilot: true,
    cursor: true,
    steer: true,
    answer: true,
    limits: {},
    worktreeBase: "main",
  };

  const claude = new ClaudeAdapter({
    policy, configDir: join(dir, "claude"), db: join(dir, "claude.db"), stateDir: join(dir, "claude-state"),
    claudeCommand: [join(dir, "no-claude")], readCacheMs: 0, log: () => {},
  });
  const cursor = new CursorAdapter({
    policy, configDir: join(dir, "cursor"), dataDir: join(dir, "cursor"), db: join(dir, "cursor.db"), stateDir: join(dir, "cursor-state"),
    cursorCommand: [join(dir, "no-cursor")], readCacheMs: 0, readModels: false, openChats: () => new Set(), log: () => {},
  });
  const opencode = new OpenCodeAdapter({
    policy, dataDir: join(dir, "opencode-data"), liveDir: join(dir, "opencode-live"), db: join(dir, "opencode.db"), stateDir: join(dir, "opencode-state"),
    scanProcesses: false, readCacheMs: 0, log: () => {},
  });
  const pi = new PiAdapter({
    policy, agentDir: join(dir, "pi"), db: join(dir, "pi.db"), stateDir: join(dir, "pi-state"), readCacheMs: 0, log: () => {},
  });
  const gemini = new AcpAdapter({
    policy, source: new GeminiSource({ dir: join(dir, "gemini"), command: [join(dir, "no-gemini")] }),
    db: join(dir, "gemini.db"), stateDir: join(dir, "gemini-state"), readCacheMs: 0, log: () => {},
  });
  const copilot = new AcpAdapter({
    policy, source: new CopilotSource({ dir: join(dir, "copilot"), command: [join(dir, "no-copilot")] }),
    db: join(dir, "copilot.db"), stateDir: join(dir, "copilot-state"), readCacheMs: 0, log: () => {},
  });
  const daemon = await FakeCodex.start();
  if (WINDOWS) writeFileSync(join(daemon.home, "config.toml"), "[windows]\nsandbox = \"unelevated\"\n");
  const codex = new CodexAdapter({
    policy, codexHome: daemon.home, autoStart: false, codexCommand: codexProxy,
    db: join(dir, "codex.db"), stateDir: join(dir, "codex-state"), log: () => {},
  });

  const all = [claude, codex, cursor, opencode, pi, gemini, copilot];
  t.after(async () => {
    for (const a of all) await a.close();
    await daemon.stop().catch(() => {});
    removeDir(daemon.home);
    removeDir(dir);
  });

  await Promise.all(all.map((a) => a.start()));
  for (const a of all) {
    assert.equal(a.connected(), true, `${a.name} should be connected with registered projects`);
    const names = a.places().map((p) => p.name).sort();
    assert.deepEqual(names, ["fresh-git", "fresh-jj"], `${a.name} places should expose both visible registered folders and exclude hidden-repo`);
  }

  // Starting work in Codex with a worktree profile on the unborn-HEAD git repo runs in-place without failing.
  const codexPlace = codex.places().find((p) => p.name === "fresh-git")!;
  const res = await codex.execute({ kind: "start_work", placeId: codexPlace.id, message: "Scaffold project", profile: buildAuto }, "codex-unborn-1");
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(daemon.last("thread/start").cwd, gitEmpty);
});

test("Claude headless and background starts with worktree profile fall back in-place on unborn-HEAD git and jj repos", async (t) => {
  const dir = tempDir(t, "greenfield-claude-");
  const gitEmpty = join(dir, "empty-git"), jjOnly = join(dir, "empty-jj");
  mkdirSync(gitEmpty, { recursive: true });
  mkdirSync(jjOnly, { recursive: true });
  execFileSync("git", ["init", "-q", gitEmpty]);
  if (hasJj) execFileSync("jj", ["git", "init", "--no-colocate", jjOnly], { stdio: "ignore" });
  else mkdirSync(join(jjOnly, ".jj"));

  const oldWorktree = process.env.FAKE_CLAUDE_WORKTREE;
  const oldNoReplay = process.env.FAKE_CLAUDE_NO_REPLAY;
  const oldBg = process.env.FAKE_CLAUDE_BG;
  t.after(() => {
    if (oldWorktree === undefined) delete process.env.FAKE_CLAUDE_WORKTREE; else process.env.FAKE_CLAUDE_WORKTREE = oldWorktree;
    if (oldNoReplay === undefined) delete process.env.FAKE_CLAUDE_NO_REPLAY; else process.env.FAKE_CLAUDE_NO_REPLAY = oldNoReplay;
    if (oldBg === undefined) delete process.env.FAKE_CLAUDE_BG; else process.env.FAKE_CLAUDE_BG = oldBg;
  });

  // Headless (--worktree supported, but repo has unborn HEAD -> omits --worktree and runs in-place).
  process.env.FAKE_CLAUDE_WORKTREE = "1";
  process.env.FAKE_CLAUDE_NO_REPLAY = "1";
  delete process.env.FAKE_CLAUDE_BG;
  const h1 = claudeHarness(t, { policy: { projects: "*", registeredProjects: [gitEmpty, jjOnly], maxRuntimeMode: "full-access" } });
  await h1.adapter.start();
  const gitPlace = h1.adapter.places().find((p) => p.name === "empty-git")!;
  const jjPlace = h1.adapter.places().find((p) => p.name === "empty-jj")!;
  assert.ok(gitPlace && jjPlace);
  const r1 = await h1.adapter.execute({ kind: "start_work", placeId: gitPlace.id, message: "Init app", profile: buildWorktree }, "cl-unborn-git");
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const r2 = await h1.adapter.execute({ kind: "start_work", placeId: jjPlace.id, message: "Init jj app", profile: buildWorktree }, "cl-unborn-jj");
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const headlessCalls: any[] = readFileSync(join(h1.config, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(headlessCalls.length, 2);
  for (const c of headlessCalls) assert.equal(c.args.includes("--worktree"), false, "no --worktree on empty repo");
  assert.equal(headlessCalls[0].cwd, gitEmpty);
  assert.equal(headlessCalls[1].cwd, jjOnly);

  // Background (--bg) on unborn-HEAD repo omits --worktree and disables bgIsolation.
  process.env.FAKE_CLAUDE_BG = "1";
  const h2 = claudeHarness(t, { policy: { projects: "*", registeredProjects: [gitEmpty], maxRuntimeMode: "full-access" } });
  await h2.adapter.start();
  const bgPlace = h2.adapter.places().find((p) => p.name === "empty-git")!;
  const r3 = await h2.adapter.execute({ kind: "start_work", placeId: bgPlace.id, message: "Init bg", profile: buildWorktree }, "cl-bg-unborn");
  assert.equal(r3.ok, true, JSON.stringify(r3));
  const bgCall: any = readFileSync(join(h2.config, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((c) => c.bg);
  assert.equal(bgCall.args.includes("--worktree"), false);
  assert.deepEqual(JSON.parse(bgCall.args[bgCall.args.indexOf("--settings") + 1]), { worktree: { bgIsolation: "none" } });
});

test("10and2 project add, list, and remove manage registeredProjects cleanly while keeping projects visibility intact", (t) => {
  const dir = tempDir(t, "greenfield-cli-");
  const config = join(dir, "config", "10and2");
  const app1 = join(dir, "workspace", "my-new-app");
  const app2 = join(dir, "workspace", "jj-service");
  const outside = join(dir, "outside-app");
  const notDir = join(dir, "readme.txt");
  mkdirSync(config, { recursive: true });
  mkdirSync(app1, { recursive: true });
  mkdirSync(app2, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(dir, "claude", "projects"), { recursive: true });
  writeFileSync(notDir, "hi");
  execFileSync("git", ["init", "-q", app1]);
  mkdirSync(join(app2, ".jj"));

  const policyPath = join(config, "connector.json");
  writeFileSync(policyPath, JSON.stringify({
    brain: "ws://127.0.0.1:9/connector",
    projects: "*",
    actions: ["follow_up", "start_work"],
    maxRuntimeMode: "full-access",
    t3: false,
    claude: true,
  }));

  const env = isolatedEnv(dir);
  const run = (args: string[], cwd = dir) => spawnSync(NODE, [main, ...args], { env, cwd, encoding: "utf8", timeout });

  // Empty list first
  const emptyList = run(["project", "list"]);
  assert.equal(emptyList.status, 0, emptyList.stderr);
  assert.match(emptyList.stdout, /No registered projects yet/);

  // Add defaulting to cwd
  const addCwd = run(["project", "add"], app1);
  assert.equal(addCwd.status, 0, addCwd.stderr);
  assert.match(addCwd.stdout, /Added my-new-app/);
  assert.match(addCwd.stdout, /New thread on your phone/);
  let saved = JSON.parse(readFileSync(policyPath, "utf8"));
  assert.equal(saved.projects, "*", "projects visibility stays '*'");
  assert.deepEqual(saved.registeredProjects, [app1]);

  // Re-adding is idempotent
  const addAgain = run(["project", "add", app1]);
  assert.equal(addAgain.status, 0, addAgain.stderr);
  assert.match(addAgain.stdout, /already registered/);

  // Add explicit path (jj repo)
  const addExplicit = run(["project", "add", app2]);
  assert.equal(addExplicit.status, 0, addExplicit.stderr);
  assert.match(addExplicit.stdout, /Added jj-service/);
  saved = JSON.parse(readFileSync(policyPath, "utf8"));
  assert.deepEqual(saved.registeredProjects, [app1, app2]);

  // List shows both
  const listBoth = run(["project"]);
  assert.equal(listBoth.status, 0, listBoth.stderr);
  assert.match(listBoth.stdout, /my-new-app/);
  assert.match(listBoth.stdout, /jj-service/);

  // `10and2 status` lists registered projects
  const st = run(["status"]);
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /Projects\s+my-new-app, jj-service/);

  // `10and2 agents --yes` preserves registeredProjects
  const agents = run(["agents", "--yes"]);
  assert.equal(agents.status, 0, agents.stderr);
  assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")).registeredProjects, [app1, app2]);

  // Validation errors: missing folder, non-directory, outside visibility allowlist
  const badMissing = run(["project", "add", join(dir, "does-not-exist")]);
  assert.notEqual(badMissing.status, 0);
  assert.match(badMissing.stderr, /doesn't exist/);

  const badFile = run(["project", "add", notDir]);
  assert.notEqual(badFile.status, 0);
  assert.match(badFile.stderr, /isn't a folder/);

  // Narrow projects allowlist and verify outside folder is refused
  writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(readFileSync(policyPath, "utf8")), projects: [join(dir, "workspace")] }));
  const badHidden = run(["project", "add", outside]);
  assert.notEqual(badHidden.status, 0);
  assert.match(badHidden.stderr, /outside the folders 10 & 2 may see/);

  // Remove works by explicit path and by cwd, and cleans up empty array
  const rem1 = run(["project", "remove", app2]);
  assert.equal(rem1.status, 0, rem1.stderr);
  assert.match(rem1.stdout, /Removed jj-service/);
  assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")).registeredProjects, [app1]);

  const rem2 = run(["project", "remove"], app1);
  assert.equal(rem2.status, 0, rem2.stderr);
  assert.match(rem2.stdout, /Removed my-new-app/);
  assert.equal(JSON.parse(readFileSync(policyPath, "utf8")).registeredProjects, undefined);

  // Removing something not registered gives a clear error
  const remMissing = run(["project", "remove", app1]);
  assert.notEqual(remMissing.status, 0);
  assert.match(remMissing.stderr, /isn't a registered project/);
});

test("Cursor missing-CLI warnings fire in setup, agents, status, and CursorAdapter when Cursor IDE exists without cursor-agent", async (t) => {
  const dir = tempDir(t, "greenfield-cursor-warn-", false);
  const config = join(dir, "config", "10and2");
  mkdirSync(config, { recursive: true });
  // Simulate Cursor IDE installed (~/.cursor exists) with no cursor-agent on PATH
  mkdirSync(join(dir, ".cursor"), { recursive: true });

  const envNoCli = isolatedEnv(dir);
  const w = cursorCliWarning(envNoCli);
  assert.ok(w);
  assert.match(w, /cursor-agent/);
  assert.match(w, /https:\/\/cursor\.com\/cli/);
  assert.match(w, /cursor-agent login/);

  const found = await detect(envNoCli);
  const cursorFound = found.find((f) => f.agent === "cursor")!;
  assert.equal(cursorFound.installed, false);
  assert.match(describeFound(cursorFound), /cursor-agent CLI not on PATH/);

  // Grok Build, which Cursor became, is Cursor here, and needs no cursor-agent.
  const grok = { ...envNoCli, GROK_HOME: join(dir, "grok") }, session = join(dir, "grok", "agent-host", "sessions", "s1");
  mkdirSync(session, { recursive: true }); writeFileSync(join(session, "meta.json"), "{}");
  const { installed, sessions, hint } = (await detect(grok)).find((f) => f.agent === "cursor")!;
  assert.deepEqual([installed, sessions, hint, cursorCliWarning(grok)], [true, 1, undefined, null]);

  // 1. `10and2 setup` with ONLY Cursor IDE (no CLI, no other agents): prints Cursor CLI warning before failing.
  const setupNone = spawnSync(NODE, [main, "setup", "--yes", "--no-autostart"], { env: envNoCli, encoding: "utf8", timeout });
  assert.notEqual(setupNone.status, 0);
  assert.match(setupNone.stdout + setupNone.stderr, /cursor-agent/);
  assert.match(setupNone.stdout + setupNone.stderr, /https:\/\/cursor\.com\/cli/);

  // 2. `10and2 status` and `10and2 agents --yes` warn when ~/.cursor exists without cursor-agent.
  mkdirSync(join(dir, "claude", "projects"), { recursive: true });
  writeFileSync(join(config, "connector.json"), JSON.stringify({
    brain: "ws://127.0.0.1:9/connector",
    projects: "*",
    actions: ["follow_up", "start_work"],
    maxRuntimeMode: "full-access",
    t3: false,
    claude: true,
  }));
  const st = spawnSync(NODE, [main, "status"], { env: envNoCli, encoding: "utf8", timeout });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /cursor-agent/);
  assert.match(st.stdout, /cursor-agent login/);

  const ag = spawnSync(NODE, [main, "agents", "--yes"], { env: envNoCli, encoding: "utf8", timeout });
  assert.equal(ag.status, 0, ag.stderr);
  assert.match(ag.stdout, /cursor-agent/);

  // 3. Once cursor-agent IS on PATH, the warning disappears cleanly.
  const bin = join(dir, "bin");
  fakeCommand(bin, "cursor-agent", "2026.11.19-abc");
  const envWithCli = isolatedEnv(dir, { PATH: bin });
  assert.equal(cursorCliWarning(envWithCli), null);
  const stClean = spawnSync(NODE, [main, "status"], { env: envWithCli, encoding: "utf8", timeout });
  assert.equal(stClean.status, 0, stClean.stderr);
  assert.doesNotMatch(stClean.stdout, /cursor-agent CLI isn't on PATH/);

  // 4. CursorAdapter start_work failure specifically names cursor-agent and how to install/sign in.
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  const policy: Policy = {
    brain: "wss://unused.invalid/connector", projects: "*", registeredProjects: [proj],
    actions: ["start_work"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, cursor: true,
    steer: true, answer: true, limits: {}, worktreeBase: "HEAD",
  };
  const adapter = new CursorAdapter({
    policy, configDir: join(dir, ".cursor"), dataDir: join(dir, ".cursor"), db: join(dir, "c.db"), stateDir: join(dir, "c-state"),
    cursorCommand: [join(dir, "missing-cursor-agent")], readCacheMs: 0, readModels: false, openChats: () => new Set(), log: () => {},
  });
  t.after(async () => { await adapter.close(); removeDir(dir); });
  await adapter.start();
  const place = adapter.places()[0]!;
  const failRes = await adapter.execute({ kind: "start_work", placeId: place.id, message: "hi", profile: buildWorktree }, "cur-missing");
  assert.equal(failRes.ok, false);
  if (!failRes.ok) {
    assert.match(failRes.error, /cursor-agent/);
    assert.match(failRes.error, /cursor-agent login/);
  }
});

test("Local and adapters return actionable maxRuntimeMode ceiling refusal errors", async (t) => {
  const dir = tempDir(t, "greenfield-ceiling-", false);
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  execFileSync("git", ["init", "-q", proj]);

  const policy: Policy = {
    brain: "wss://unused.invalid/connector",
    projects: "*",
    registeredProjects: [proj],
    actions: ["start_work", "follow_up"],
    maxRuntimeMode: "approval-required",
    claude: true, t3: false, codex: false, opencode: false, pi: false, cursor: true,
    steer: true, answer: true, limits: {}, worktreeBase: "HEAD",
  };
  const claude = new ClaudeAdapter({
    policy, configDir: join(dir, "claude"), db: join(dir, "claude.db"), stateDir: join(dir, "claude-state"),
    claudeCommand: [join(dir, "no-claude")], readCacheMs: 0, log: () => {},
  });
  const cursor = new CursorAdapter({
    policy, configDir: join(dir, "cursor"), dataDir: join(dir, "cursor"), db: join(dir, "cursor.db"), stateDir: join(dir, "cursor-state"),
    cursorCommand: [join(dir, "no-cursor")], readCacheMs: 0, readModels: false, openChats: () => new Set(), log: () => {},
  });
  const local = new Local([{ prefix: "claude", adapter: claude }, { prefix: "cursor", adapter: cursor }], policy);
  nameCommands(local);
  t.after(async () => { await local.close(); removeDir(dir); });
  await Promise.all([claude.start(), cursor.start()]);

  const claudePlace = local.places().find((p) => p.id.startsWith("claude:"))!;
  const whyLocal = await local.check({ kind: "start_work", placeId: claudePlace.id, message: "Go", profile: buildWorktree });
  assert.ok(whyLocal);
  assert.match(whyLocal, /Build profile \(full-access\)/);
  assert.match(whyLocal, /permission ceiling: approval-required/);
  assert.match(whyLocal, /10and2 agents/);
  assert.match(whyLocal, /maxRuntimeMode/);

  const cursorPlace = local.places().find((p) => p.id.startsWith("cursor:"))!;
  const whyCursor = await local.check({ kind: "start_work", placeId: cursorPlace.id, message: "Go", profile: buildWorktree });
  assert.ok(whyCursor);
  assert.match(whyCursor, /10and2 agents/);
  assert.match(whyCursor, /maxRuntimeMode/);
  // With the least access it runs, and what needs approval is refused there.
  assert.equal(await local.check({ kind: "start_work", placeId: cursorPlace.id, message: "Go", profile: { ...buildWorktree, runtimeMode: "approval-required" } }), null);
});
