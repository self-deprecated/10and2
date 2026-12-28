// What 10 & 2 Connect (mac/) runs: `10and2 app`, and setup and agents with `--events` and `--choice`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyGiven, defaultChoice } from "../src/choose.ts";
import { ORDER, type Found } from "../src/agents.ts";
import { inMacApp, MAC_APP_ID } from "../src/paths.ts";
import { privacyHelp } from "../src/privacy.ts";
import { launchAgent, launchFor, checkout, Service } from "../src/service.ts";
import { NODE, removeDir, WINDOWS } from "./fixtures/platform.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const credential = `dc1.${Buffer.from("user_abc123").toString("base64url")}.${"d".repeat(22)}.${"s".repeat(43)}`;
const APP = "/Applications/10 & 2 Connect.app/Contents";
const script = `${APP}/Resources/node_modules/10and2/bin/10and2.js`, node = `${APP}/Helpers/Connector.app/Contents/MacOS/10and2`;

function temp(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "mac-app-"));
  t.after(() => removeDir(dir));
  return dir;
}

test("the copy in the app is known by where it is, and its login service runs that copy under the app's name", () => {
  assert.ok(inMacApp(script));
  assert.ok(!inMacApp("/opt/homebrew/lib/node_modules/10and2/bin/10and2.js"));
  assert.ok(!inMacApp("/Users/jo/src/driver/connector/src/main.ts"));
  // Not a checkout, so a service whose files are gone is written again for it.
  assert.ok(!checkout({ program: [node, script], path: "/usr/bin" }));
  const plist = launchAgent({ program: [node, script], path: "/usr/bin" }, "/tmp/log");
  assert.match(plist, new RegExp(`<key>AssociatedBundleIdentifiers</key><string>${MAC_APP_ID}</string>`));
  assert.ok(plist.includes("/Applications/10 &amp; 2 Connect.app/"));
  assert.doesNotMatch(launchAgent({ program: ["/opt/homebrew/bin/10and2"], path: "/usr/bin" }, "/tmp/log"), /AssociatedBundle/);
  assert.match(privacyHelp("Documents Folder", "10 & 2 Connect"), /turn on Documents Folder under “10 & 2 Connect”/);
});

test("npm's 10and2 on PATH isn't what the app's login service runs", { skip: WINDOWS }, (t) => {
  const dir = temp(t), npm = join(dir, "npm", "bin"), app = join(dir, "X.app", "Contents", "Resources", "node_modules", "10and2", "bin");
  mkdirSync(npm, { recursive: true }); mkdirSync(app, { recursive: true });
  writeFileSync(join(npm, "10and2"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(app, "10and2.js"), "");
  const l = launchFor(join(app, "10and2.js"), "/x/node", { PATH: npm });
  assert.equal(l.program[0], "/x/node");
  assert.ok(inMacApp(l.program[1]));
});

test("once the app is gone, its connector takes its login job's file away, and never another install's", (t) => {
  const home = temp(t), agents = join(home, "Library", "LaunchAgents"), plist = join(agents, "com.selfdeprecated.10and2.plist");
  mkdirSync(agents, { recursive: true });
  const service = new Service({ platform: "darwin", home, env: {}, runner: async () => { throw new Error("launchctl isn't asked"); } });
  writeFileSync(plist, launchAgent({ program: ["/opt/homebrew/bin/10and2"], path: "/usr/bin" }, "/tmp/log"));
  service.forget(script);
  assert.ok(existsSync(plist));
  writeFileSync(plist, launchAgent({ program: [node, script], path: "/usr/bin" }, "/tmp/log"));
  service.forget(script);
  assert.ok(!existsSync(plist));
});

test("a choice from the window can widen as well as narrow, but not switch on an agent that isn't here", () => {
  const found = ORDER.map((agent): Found => ({ agent, name: agent, installed: agent === "claude" || agent === "pi", version: null, sessions: null, open: null }));
  const saved = { ...defaultChoice(found), off: { claude: ["steer" as const] }, rules: "start" as const };
  saved.caps.steer = false;
  const c = applyGiven(saved, JSON.stringify({ on: { pi: false, codex: true }, caps: { steer: true, tidy: false }, ceiling: "auto" }), found);
  assert.deepEqual([c.on.claude, c.on.pi, c.on.codex], [true, false, false]);
  assert.deepEqual([c.caps.steer, c.caps.tidy, c.caps.answer, c.ceiling], [true, false, true, "auto"]);
  // What the window doesn't show stays as it was.
  assert.deepEqual([c.off, c.rules], [{ claude: ["steer"] }, "start"]);
  assert.equal(applyGiven(saved, `{"ceiling":"anything","on":"x"}`, found).ceiling, "full-access");
  assert.throws(() => applyGiven(saved, "{", found), /takes JSON/);
});

test("the app's setup: only events on standard output, the browser left to the app, and its choice saved", async (t) => {
  const dir = temp(t), bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["claude", "t3"]) {
    if (!WINDOWS) writeFileSync(join(bin, name), "#!/bin/sh\necho 9.9.9\n", { mode: 0o755 });
    else { writeFileSync(join(bin, `${name}.mjs`), "console.log('9.9.9');\n"); writeFileSync(join(bin, `${name}.cmd`), `@ECHO off\r\n"${NODE}" "%~dp0\\${name}.mjs" %*\r\n`); }
  }
  // A browser opener that leaves a trace, which must never run.
  for (const name of ["open", "xdg-open"]) writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${join(dir, "opened")}"\n`, { mode: 0o755 });
  let answer: object = { status: "approved", credential };
  const server = createServer((req, res) => {
    const json = (v: object, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (req.url === "/connector/pair") return json({ deviceCode: "x.secret", userCode: "ABCD-EFGH", verificationUrl: `${origin}/connect?code=ABCD-EFGH`, expiresIn: 600, interval: 1 });
    if (req.url === "/connector/pair/poll") return json(answer);
    if (req.url === "/connector/me") return json({ email: "jo@example.test", machine: "Testbox" });
    json({ error: "no" }, 404);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(XDG_|CLAUDE_|CODEX_|PI_|T3|OPENCODE|GEMINI_|COPILOT_|CURSOR_|TENANDTWO_|OPENAI_|DRIVER_|FORCE_COLOR$|PATH$)/i.test(k)) delete env[k];
  // Only these agents, whatever this computer has installed (on Windows, its own programs too).
  Object.assign(env, { HOME: dir, USERPROFILE: dir, PATH: WINDOWS ? `${bin};${join(process.env.SystemRoot!, "System32")}` : bin, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"),
    CLAUDE_CONFIG_DIR: join(dir, "claude"), TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_NO_SERVICE: "1", TENANDTWO_COMMAND: "10and2" });
  const cli = (...args: string[]) => new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(NODE, ["--disable-warning=ExperimentalWarning", main, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (status) => resolve({ status, out, err }));
  });
  const lines = (s: string) => s.trim().split("\n").map((l) => JSON.parse(l));

  const before = JSON.parse((await cli("app")).out);
  assert.deepEqual([before.paired, before.service.installed, before.service.ours, before.agents], [false, false, false, undefined]);
  const offer = JSON.parse((await cli("app", "agents")).out);
  assert.deepEqual(offer.agents.find((a: any) => a.agent === "claude").installed, true);
  assert.deepEqual([offer.choice.on.claude, offer.choice.on.codex, offer.documents], [true, false, null]);

  answer = { status: "denied" };
  const denied = await cli("setup", "--events", "--yes", `--brain=${origin}`, "--name=box");
  assert.equal(denied.status, 1);
  assert.deepEqual(lines(denied.out).map((e) => e.event), ["approve", "error"]);
  assert.match(lines(denied.out)[1].text, /turned down/);
  assert.equal(JSON.parse((await cli("app")).out).paired, false);

  answer = { status: "approved", credential };
  const choice = { ...offer.choice, on: { ...offer.choice.on, t3: false }, caps: { ...offer.choice.caps, start_work: false } };
  const setup = await cli("setup", "--events", "--yes", `--brain=${origin}`, "--name=box", "--documents=all", `--choice=${JSON.stringify(choice)}`);
  assert.equal(setup.status, 0, setup.err);
  assert.deepEqual(lines(setup.out), [{ event: "approve", url: `${origin}/connect?code=ABCD-EFGH`, code: "ABCD-EFGH", name: "box" }, { event: "approved" }]);
  assert.ok(!(setup.out + setup.err).includes(credential), "its key is never printed");
  assert.ok(!existsSync(join(dir, "opened")), "the app opens the browser");
  const policy = () => JSON.parse(readFileSync(join(dir, "config", "10and2", "connector.json"), "utf8"));
  assert.deepEqual([policy().agents.claude, policy().agents.t3, policy().documents], [true, false, "all"]);
  assert.ok(!policy().actions.includes("start_work"));

  const after = JSON.parse((await cli("app")).out);
  assert.deepEqual([after.paired, after.refused, after.email], [true, false, "jo@example.test"]);
  const saved = await cli("agents", "--events", "--yes", "--documents=off", `--choice=${JSON.stringify({ caps: { start_work: true } })}`);
  assert.deepEqual([saved.status, saved.out], [0, ""]);
  assert.ok(policy().actions.includes("start_work"));
  assert.equal(policy().documents, "off");
});

test("the app in the Trash: its connector takes out what it added and stops; put back, the hooks return", { skip: WINDOWS }, async (t) => {
  const dir = temp(t), app = join(dir, "10 & 2 Connect.app"), pkg = join(app, "Contents", "Resources", "node_modules", "10and2");
  // Where the app has it, running these sources: the test doesn't need a build.
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), `{"type":"module"}`);
  writeFileSync(join(pkg, "bin", "10and2.js"), `await import(${JSON.stringify(new URL("../src/main.ts", import.meta.url).href)});\n`);
  const bin = join(dir, "bin"), claude = join(dir, "claude");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho 9.9.9\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { HOME: dir, PATH: `${bin}:/usr/bin:/bin`, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: claude,
    T3_CLI: join(dir, "none"), TENANDTWO_CREDENTIAL_STORE: "file", TENANDTWO_NO_SERVICE: "1", TENANDTWO_TOKEN: "t", TENANDTWO_APP_WATCH_MS: "200" };
  mkdirSync(join(dir, "config", "10and2"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config", "10and2", "connector.json"), JSON.stringify({ brain: "ws://127.0.0.1:9/connector", projects: "*", actions: ["follow_up"], agents: { claude: true, t3: false } }), { mode: 0o600 });
  const start = (...args: string[]) => {
    const child = spawn(NODE, [join(pkg, "bin", "10and2.js"), ...args], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
    const ended = new Promise<number | null>((r) => child.on("close", r));
    t.after(() => { child.kill("SIGKILL"); });
    return { child, ended, out: () => out };
  };
  const settings = () => { try { return readFileSync(join(claude, "settings.json"), "utf8"); } catch { return ""; } };
  const until = async (what: string, done: () => boolean, out: () => string) => {
    for (const end = Date.now() + 15_000; !done();) { assert.ok(Date.now() < end, `${what}\n${out()}`); await new Promise((r) => setTimeout(r, 50)); }
  };
  const hooks = start("hooks", "install");
  assert.equal(await hooks.ended, 0, hooks.out());
  assert.ok(settings().includes("10 & 2 Connect.app"));

  const first = start("run");
  await until("it never started", () => first.out().includes("linking to"), first.out);
  renameSync(app, join(dir, "Trash"));
  assert.equal(await first.ended, 0, first.out());
  assert.ok(!settings().includes("run10and2"), settings());
  assert.ok(existsSync(join(dir, "config", "10and2", "connector.json")), "its settings stay");

  renameSync(join(dir, "Trash"), app);
  const second = start("run");
  await until("the hooks never came back", () => settings().includes("10 & 2 Connect.app"), second.out);
  second.child.kill("SIGTERM");
  assert.equal(await second.ended, 0);

  // Quit, then trashed: nothing's running to notice, so quitting takes them out itself. Opened again, they're back.
  const quit = start("app", "quit");
  assert.equal(await quit.ended, 0, quit.out());
  assert.ok(!settings().includes("run10and2"), settings());
  const third = start("run");
  await until("the hooks never came back after quitting", () => settings().includes("10 & 2 Connect.app"), third.out);
  third.child.kill("SIGTERM");
  assert.equal(await third.ended, 0);

  // Installed by another 10and2 (npm's), they run that one until this app takes over; then this one.
  writeFileSync(join(claude, "settings.json"), settings().replaceAll(app, "/opt/npm"));
  assert.ok(!settings().includes(app));
  const fourth = start("run");
  await until("the hooks still run the other 10and2", () => settings().includes(app) && !settings().includes("/opt/npm"), fourth.out);
  fourth.child.kill("SIGTERM");
  assert.equal(await fourth.ended, 0);

  // With commands that wait on, the hook that holds them outlasts quitting.
  const policy = join(dir, "config", "10and2", "connector.json");
  writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policy, "utf8")), guard: ["git push*"] }), { mode: 0o600 });
  const held = start("app", "quit");
  assert.equal(await held.ended, 0, held.out());
  assert.ok(settings().includes("run10and2"), "still holds commands");
});
