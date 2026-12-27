// When each project was last worked in (`Place.activeAt`), for every adapter that finds a session's project from its folder:
// each distinct folder is looked up once per call however many sessions and projects there are, and again at the next call.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Place } from "../src/contract.ts";
import type { Policy } from "../src/policy.ts";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { ClaudeAdapter, placeId } from "../src/claude/adapter.ts";
import { CodexAdapter } from "../src/codex/adapter.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { GeminiSource } from "../src/gemini/source.ts";
import { OpenCodeAdapter } from "../src/opencode/adapter.ts";
import { PiAdapter } from "../src/pi/adapter.ts";
import { lastActive } from "../src/work.ts";
import { NODE, removeDir } from "./fixtures/platform.ts";

const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
const command = [NODE, "-e", ""];

function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "driver-places-")));
  t.after(() => removeDir(dir));
  return dir;
}
const folder = (...parts: string[]) => { const dir = join(...parts); mkdirSync(dir, { recursive: true }); return dir; };
const checkout = (...parts: string[]) => { const dir = folder(...parts); mkdirSync(join(dir, ".git"), { recursive: true }); return dir; };

type Session = { cwd: string; at: string };
type Setup = { policy: Policy; db: string; stateDir: string; log: () => void };
type Under = { places(): Place[]; close(): unknown };
/** Each adapter, and where its rows keep the session's folder. */
const adapters: { name: string; make: (o: Setup, dir: string) => Under; cwd: string[] }[] = [
  { name: "claude", make: (o, dir) => new ClaudeAdapter({ ...o, configDir: dir, claudeCommand: command, listenHooks: false }), cwd: ["cwd"] },
  { name: "codex", make: (o, dir) => new CodexAdapter({ ...o, codexHome: dir, autoStart: false, codexCommand: command }), cwd: ["thread", "cwd"] },
  { name: "opencode", make: (o, dir) => new OpenCodeAdapter({ ...o, dataDir: dir, configDir: dir, liveDir: dir, scanProcesses: false, opencodeCommand: command }), cwd: ["s", "directory"] },
  { name: "pi", make: (o, dir) => new PiAdapter({ ...o, agentDir: dir, sessionsDir: dir, piCommand: command }), cwd: ["cwd"] },
  { name: "cursor", make: (o, dir) => new CursorAdapter({ ...o, configDir: dir, dataDir: dir, readModels: false, cursorCommand: command }), cwd: ["cwd"] },
  { name: "gemini", make: (o, dir) => new AcpAdapter({ ...o, source: new GeminiSource({ dir, command, processes: () => ({ procs: [], failed: false }) }) }), cwd: ["found", "cwd"] },
  { name: "copilot", make: (o, dir) => new AcpAdapter({ ...o, source: new CopilotSource({ dir, command }) }), cwd: ["found", "cwd"] },
];

/** A row as `a` keeps it, telling `read` each time its folder is asked for. */
function row(a: typeof adapters[number], s: Session, read: () => void): object {
  const [field, ...outer] = [...a.cwd].reverse();
  return { ...outer.reduce<object>((inner, name) => ({ [name]: inner }), Object.defineProperty({}, field!, { enumerable: true, get: () => { read(); return s.cwd; } })), item: { updatedAt: s.at } };
}
/** An adapter as a scan leaves it, with these sessions and these projects. */
function scanned(t: TestContext, a: typeof adapters[number], root: string, projects: Policy["projects"], sessions: Session[], roots: string[], read = () => {}): Under {
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects, actions: ["follow_up", "start_work"], maxRuntimeMode: "auto", claude: true, t3: false, codex: true,
    opencode: true, pi: true, gemini: true, copilot: true, cursor: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const own = folder(root, "own", a.name), adapter = a.make({ policy, db: ":memory:", stateDir: folder(own, "state"), log: () => {} }, folder(own, "home"));
  t.after(() => adapter.close());
  // Codex's rows are read through the last rebuild (`built`).
  const { built = adapter } = Object.assign(adapter as any, { loaded: true });
  Object.assign(built, { rows: new Map(sessions.map((s, i) => [`s${i}`, row(a, s, read)])), roots: new Map(roots.map((r) => [placeId(r), r])) });
  return adapter;
}

test("each folder is looked up once per call, however many sessions and projects there are", (t) => {
  const root = tempDir(t), roots = Array.from({ length: 12 }, (_, i) => checkout(root, "dev", `p${i}`));
  const sessions = Array.from({ length: 120 }, (_, i) => ({ cwd: i % 24 < 12 ? roots[i % 12]! : folder(roots[i % 12]!, "src"), at: at(i) }));
  let looked = 0;
  assert.deepEqual([...lastActive(sessions, (r) => { looked++; return r; })], roots.map((r, i) => [r, at(108 + i)]));
  assert.equal(looked, 24, "a project's own folder and its src, not one per session");
  for (const a of adapters) {
    let reads = 0;
    const adapter = scanned(t, a, root, "*", sessions, roots, () => { reads++; });
    assert.deepEqual(adapter.places().map((p) => p.activeAt), roots.map((_, i) => at(108 + i)), a.name);
    assert.equal(reads, sessions.length, `${a.name}: each session's folder is read once, not once per project`);
  }
});

test("a project's activity counts its subfolders and agents' worktrees, and not nested checkouts, linked or hidden folders", (t) => {
  const root = tempDir(t), dev = join(root, "dev");
  const app = checkout(dev, "app"), nested = checkout(app, "vendor", "nested"), other = checkout(dev, "other", "app"), hidden = checkout(dev, "hidden"), idle = checkout(dev, "idle");
  const link = join(dev, "link");
  symlinkSync(app, link, "junction");
  const sessions = [
    { cwd: app, at: at(3) }, { cwd: folder(app, "src", "deep"), at: at(5) }, { cwd: folder(app, ".claude", "worktrees", "w1"), at: at(7) }, { cwd: app, at: at(1) },
    { cwd: nested, at: at(9) }, { cwd: other, at: at(2) }, { cwd: hidden, at: at(20) }, { cwd: link, at: at(12) },
    { cwd: folder(dev, "notes"), at: at(21) }, { cwd: join(dev, "never", "there"), at: at(22) },
  ];
  for (const a of adapters) {
    const adapter = scanned(t, a, root, [app, other, idle], sessions, [app, nested, other, hidden, idle, link]);
    assert.deepEqual(adapter.places().map((p) => [p.name.replace(/ \(.*/, " (id)"), p.activeAt]),
      [["app (id)", at(7)], ["nested", at(9)], ["app (id)", at(2)], ["idle", null], [basename(link), at(12)]], a.name);
  }
});

test("a checkout that comes or goes between two calls counts at the next one, without a scan", (t) => {
  const root = tempDir(t);
  for (const a of adapters) {
    const app = checkout(root, a.name, "app"), nested = folder(app, "nested");
    const adapter = scanned(t, a, root, "*", [{ cwd: app, at: at(1) }, { cwd: nested, at: at(5) }], [app]);
    const active = () => adapter.places().map((p) => p.activeAt);
    assert.deepEqual(active(), [at(5)], a.name);
    mkdirSync(join(nested, ".git"));
    assert.deepEqual(active(), [at(1)], `${a.name}: the subfolder is its own project now`);
    rmSync(join(nested, ".git"), { recursive: true });
    assert.deepEqual(active(), [at(5)], a.name);
  }
});

test("folders that differ by case are one project only where the key says so, as on Windows", (t) => {
  const root = tempDir(t), rows = [{ cwd: join(root, "Lap-Timer"), at: at(4) }, { cwd: join(root, "lap-timer"), at: at(6) }];
  assert.deepEqual([...lastActive(rows)], [[rows[0]!.cwd, at(4)], [rows[1]!.cwd, at(6)]]);
  assert.deepEqual([...lastActive(rows, (r) => r.toLowerCase())], [[rows[0]!.cwd.toLowerCase(), at(6)]]);
  assert.equal(placeId(rows[0]!.cwd, "win32"), placeId(rows[1]!.cwd, "win32"));
});
