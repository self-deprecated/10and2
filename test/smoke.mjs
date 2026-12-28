// The published file runs on its own: no TypeScript, no node_modules, on whichever Node runs this script.
// `bun run check` and `npm run check:node` run it after the build; run it under Node 22 too (`nix shell nixpkgs#nodejs_22 -c node test/smoke.mjs`).
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const WINDOWS = process.platform === "win32";
// Windows starts a process several times slower, and scans each.
const timeout = 10_000 * (WINDOWS ? 3 : 1);
// The launcher npm puts on PATH (bin/10and2.js), which loads the bundle, with no flags: what a user runs.
const bin = fileURLToPath(new URL("../bin/10and2.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "10and2-smoke-"));
// This environment (Windows can't run much without SystemRoot and the like), with nothing of the user's own agents or
// 10 & 2, no forced colour, and the test's folder as home (HOME, or USERPROFILE on Windows).
const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(XDG_|CLAUDE_|CODEX_|PI_|T3|OPENCODE|TENANDTWO_|OPENAI_|DRIVER_|FORCE_COLOR$)/i.test(k)));
const env = { ...own, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, "c"), XDG_STATE_HOME: join(dir, "s"), XDG_RUNTIME_DIR: dir, TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_NO_SERVICE: "1" };
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8", timeout, input: "" });
try {
  const helper = new URL("../dist/win32/folder.node", import.meta.url);
  assert.ok(existsSync(helper), "the npm package needs its Windows folder helper, even when built elsewhere");
  if (WINDOWS && process.arch === "x64" && !process.permission && !process.versions.bun &&
      !process.execArgv.includes("--no-addons") && !process.env.NODE_OPTIONS?.includes("--no-addons")) {
    const inspect = createRequire(import.meta.url)(fileURLToPath(helper));
    assert.equal(typeof inspect, "function", "the packaged helper exports a Node-API function");
    assert.equal(inspect("relative"), undefined);
  }
  // Every file the bundled brain reads beside its code is in the package, including any it reads only later, which
  // starting it below wouldn't show (18 November: the AAC encoder wasn't, and `10and2 brain run` stopped at once).
  const brainBundle = new URL("../dist/brain/main.js", import.meta.url);
  for (const [, path] of readFileSync(brainBundle, "utf8").matchAll(/new URL\("([^"]+)", import\.meta\.url\)/g)) {
    assert.ok(existsSync(new URL(path, brainBundle)), `the bundled brain reads ${path}, which isn't in dist/`);
  }
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES", import.meta.url), "utf8");
  for (const name of ["ws", "openai"]) {
    const dependency = name + " " + manifest.devDependencies[name];
    assert.ok(notices.includes(dependency + " ("), "missing notice for " + dependency);
  }
  const version = run("version");
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), manifest.version);
  assert.match(run().stdout, /10and2 setup/);
  assert.match(run("token").stdout, /^TENANDTWO_TOKEN=/);
  // Help for a command prints the help and does nothing else: no pairing, no browser.
  for (const args of [["setup", "--help"], ["setup", "-h"], ["revoke", "--help"]]) {
    const help = run(...args);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /10and2 setup {5}connect this computer/);
    assert.doesNotMatch(help.stdout, /Approve|[A-Z]{4}-[A-Z]{4}/);
  }
  const status = run("status");
  assert.match(status.stdout, /Not connected yet/);
  assert.equal(status.stderr, "", "no warnings in the user's terminal");
  const hook = run("hook");
  assert.equal(hook.status, 0); assert.equal(hook.stdout + hook.stderr, "");
  // Every command loads node:sqlite (a static import), so getting this far proves it works on this Node.
  const unpaired = run("run");
  assert.equal(unpaired.status, 78);

  // A brain of your own, from the same package: set up, run, refuse the phone without its code, and link this
  // computer's connector to it. A fake Claude Code (on Windows a command script as npm writes one, run as Node and its
  // script); the AI key is never used (nothing here starts a conversation).
  mkdirSync(join(dir, "bin"));
  if (WINDOWS) {
    writeFileSync(join(dir, "bin", "claude.mjs"), "console.log('1.0');\n");
    writeFileSync(join(dir, "bin", "claude.cmd"), `@ECHO off\r\nnode "%~dp0\\claude.mjs" %*\r\n`);
  } else writeFileSync(join(dir, "bin", "claude"), "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
  // A port nothing else holds, from the OS (a random one collided now and then on a busy machine).
  const port = await new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  const brainEnv = { ...env, PATH: [join(dir, "bin"), process.env.PATH].join(delimiter), T3_CLI: join(dir, "no-t3"), CLAUDE_CONFIG_DIR: join(dir, "claude") };
  const setup = spawnSync(process.execPath, [bin, "brain", "setup", "--name=smoke", `--port=${port}`, "--yes"], { env: { ...brainEnv, OPENAI_API_KEY: "sk-smoke" }, encoding: "utf8", timeout, input: "" });
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  const code = /Access code +(\S+)/.exec(setup.stdout)[1];
  // Their output is kept, and shown when something here fails.
  const output = [];
  const start = (name, args) => {
    const child = spawn(process.execPath, [bin, ...args], { env: brainEnv, stdio: ["ignore", "pipe", "pipe"] });
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => output.push(`${name}: ${String(d).trimEnd()}`));
    child.on("exit", (code, signal) => { child.exited = true; output.push(`${name}: exited (${signal ?? code})`); });
    return child;
  };
  const children = [start("brain", ["brain", "run"]), start("connector", ["run"])];
  const failed = (what) => new Error(`${what}\n${output.join("\n") || "(no output from the brain or the connector)"}`);
  try {
    const origin = `http://127.0.0.1:${port}`;
    // Up to 30 s for a loaded machine; at once if either process has stopped.
    const until = async (what, f) => {
      for (let i = 0; i < 300; i++) {
        if (children.some((c) => c.exited)) throw failed(`${what}: a process stopped`);
        const v = await f().catch(() => null);
        if (v) return v;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw failed(`${what}: timed out`);
    };
    const page = await until("the brain's page", () => fetch(`${origin}/`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok && r.text()));
    assert.match(page, /<html/i);
    assert.equal((await fetch(`${origin}/api/state`)).status, 401);
    const state = await until("the brain's state, with the access code", () => fetch(`${origin}/api/state`, { headers: { "x-driver-access": code }, signal: AbortSignal.timeout(2000) }).then((r) => r.ok && r.json()));
    assert.equal(state.version.rev, `10and2-${manifest.version}`);
    const status = await until("the connector linked to the brain", async () => { const s = spawnSync(process.execPath, [bin, "status"], { env: brainEnv, encoding: "utf8", timeout }).stdout; return /Connected to your brain at 127\.0\.0\.1/.test(s) && s; });
    assert.ok(status);
  } finally {
    // Stopped and waited for: one still writing its state as it went made removing `dir` fail (CI, 20 November).
    await Promise.all(children.map((c) => c.exitCode !== null || c.signalCode !== null ? null : new Promise((r) => {
      c.once("exit", r);
      c.kill("SIGTERM");
      setTimeout(() => c.kill("SIGKILL"), 5000).unref();
    })));
  }
  // As 10 & 2 Connect carries it (mac/embed-connector.sh): the app trashed while it runs, what it added to the agents goes
  // too, though the files it would compare them with went with the app (26 December: Pi's extension stayed).
  if (!WINDOWS) {
    const home = join(dir, "mac"), app = join(home, "10 & 2 Connect.app"), pkg = join(app, "Contents", "Resources", "node_modules", "10and2"), root = fileURLToPath(new URL("..", import.meta.url));
    mkdirSync(pkg, { recursive: true });
    for (const f of ["bin", "dist", "extensions", "package.json"]) cpSync(join(root, f), join(pkg, f), { recursive: true });
    const pi = join(home, "pi"), extension = join(pi, "extensions", "10and2.ts"), claude = join(home, "claude", "settings.json");
    const macEnv = { ...env, HOME: home, PATH: brainEnv.PATH, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s"), XDG_RUNTIME_DIR: home, CLAUDE_CONFIG_DIR: join(home, "claude"), PI_CODING_AGENT_DIR: pi,
      T3_CLI: join(dir, "no-t3"), TENANDTWO_TOKEN: "t", TENANDTWO_APP_WATCH_MS: "200" };
    mkdirSync(join(home, "c", "10and2"), { recursive: true });
    writeFileSync(join(home, "c", "10and2", "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: ["follow_up"], agents: { claude: true, pi: true, t3: false } }), { mode: 0o600 });
    const copy = join(pkg, "bin", "10and2.js"), has = (path, text) => existsSync(path) && readFileSync(path, "utf8").includes(text);
    for (const what of ["hooks", "pi"]) { const r = spawnSync(process.execPath, [copy, what, "install"], { env: macEnv, encoding: "utf8", timeout }); assert.equal(r.status, 0, r.stdout + r.stderr); }
    assert.ok(existsSync(extension) && has(claude, "10 & 2 Connect.app"));
    const run = async (until) => {
      const child = spawn(process.execPath, [copy, "run"], { env: macEnv, stdio: ["ignore", "pipe", "pipe"] });
      let said = "";
      for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { said += d; });
      const ended = new Promise((r) => child.on("close", r));
      for (let i = 0; !until(said); i++) { if (i > 300) { child.kill("SIGKILL"); throw new Error(`the app's connector: timed out\n${said}`); } await new Promise((r) => setTimeout(r, 100)); }
      return { child, ended, said: () => said };
    };
    const first = await run((said) => said.includes("linking to"));
    await new Promise((r) => setTimeout(r, 1000));
    renameSync(app, join(home, "Trash"));
    assert.equal(await first.ended, 0, first.said());
    assert.ok(!existsSync(extension), `Pi's extension stayed\n${first.said()}`);
    assert.ok(!has(claude, "run10and2"), "Claude Code's hooks stayed");
    renameSync(join(home, "Trash"), app);
    const second = await run(() => existsSync(extension) && has(claude, "10 & 2 Connect.app"));
    second.child.kill("SIGTERM");
    await second.ended;
  }
  console.log(`smoke: bin/10and2.js, dist/10and2.js and the brain run on Node ${process.versions.node}`);
} finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
