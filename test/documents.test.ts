import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action, Adapter, Receipt, Report, WorkItem } from "../src/contract.ts";
import { discoverDocuments, DocumentRegistry, extractCandidates, namesFile, safeReadTextFile, toSummary, windowsDevice } from "../src/documents.ts";
import { Local } from "../src/local.ts";
import { parsePolicy, visible, type Policy } from "../src/policy.ts";
import { tools } from "../src/protocol.ts";
import { Transcript } from "../src/claude/transcript.ts";
import { removeDir, WINDOWS } from "./fixtures/platform.ts";

const prose = (title: string, body = "This document explains the architecture, tradeoffs, rollout plan, and open questions in enough detail to read aloud cleanly on a drive.") =>
  `# ${title}\n\n## Overview\n\n${body}\n\n## Decisions\n\n${body}\n`;

function temp(t: { after: (f: () => void) => void }, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => removeDir(dir));
  return dir;
}

test("policy documents defaults to off and validates allowed modes", () => {
  const base = { brain: "wss://brain.example/connector" };
  assert.equal(parsePolicy(JSON.stringify(base)).documents, "off");
  assert.equal(parsePolicy(JSON.stringify({ ...base, documents: false })).documents, "off");
  assert.equal(parsePolicy(JSON.stringify({ ...base, documents: "project" })).documents, "project");
  assert.equal(parsePolicy(JSON.stringify({ ...base, documents: "all" })).documents, "all");
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, documents: "everything" })), /documents must be one of/);
  assert.ok(!tools(["follow_up"], false, false, false).some((t) => t.name === "read_document"));
  assert.ok(tools(["follow_up"], false, false, true).some((t) => t.name === "read_document"));
  assert.ok(!tools(["follow_up"], false, false, false).some((t) => t.name === "find_documents"));
  assert.ok(tools(["follow_up"], false, false, true).some((t) => t.name === "find_documents"));
});

test("discoverDocuments handles project docs, worktree visibility inheritance, agent plan folders, and ignores code/fences/web URLs", async (t) => {
  const home = temp(t, "docs-home-");
  const proj = join(home, "projects", "game");
  const wt = join(home, "workspaces", "game", "t3-wt1");
  const agy = join(home, ".t3", "userdata", "providers", "antigravity", "h1", "brain", "u1");
  const claudePlans = join(home, ".claude", "plans");
  const codexWt = join(proj, ".codex", "worktrees", "w1");
  const copilotDir = join(home, ".copilot", "session-state", "s1");
  for (const d of [join(proj, "docs"), join(proj, "src"), join(wt, "docs"), agy, claudePlans, join(codexWt, "docs"), copilotDir]) {
    mkdirSync(d, { recursive: true });
  }
  const planFile = join(agy, "plan.md");
  writeFileSync(planFile, prose("Recursive Turret Defense"));
  writeFileSync(join(wt, "docs", "design.md"), prose("Worktree Design"));
  writeFileSync(join(proj, "docs", "arch.md"), prose("Architecture"));
  writeFileSync(join(proj, "src", "main.ts"), "export const x = 1;\n");
  writeFileSync(join(claudePlans, "cool-plan.md"), prose("Claude Plan"));
  writeFileSync(join(codexWt, "docs", "rollout.md"), prose("Codex Rollout"));
  writeFileSync(join(copilotDir, "plan.md"), prose("Copilot Plan"));

  const policy = parsePolicy(JSON.stringify({ brain: "wss://brain.example/connector", projects: [proj], documents: "all" }));
  const isVis = (f: string | null | undefined) => visible(policy, f);
  const noPrivacy = async () => null;

  // Off returns nothing
  const off = await discoverDocuments({
    threadId: "t1", replyText: `See [plan.md](file://${planFile})`, ctx: { agent: "t3", cwd: proj, projectRoot: proj },
    access: "off", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.equal(off.length, 0);

  // Project-only rejects external T3 artifact folder, accepts project doc
  const projOnly = await discoverDocuments({
    threadId: "t1", replyText: `See [plan.md](file://${planFile}) and [arch.md](docs/arch.md) and [main.ts:1](src/main.ts:1) and https://example.com/x.md\n\`\`\`md\n[ignored](docs/ignored.md)\n\`\`\``,
    ctx: { agent: "t3", cwd: proj, projectRoot: proj }, access: "project", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.deepEqual(projOnly.map((d) => [d.name, d.offer]), [["arch.md", "primary"]]);

  // All accepts T3 artifact folder + worktreeTrusted inherits visibility
  const t3All = await discoverDocuments({
    threadId: "t2", replyText: `Review [plan.md](file://${planFile}) and [design.md](docs/design.md)`,
    ctx: { agent: "t3", cwd: wt, projectRoot: proj, worktreeTrusted: true, waitTexts: [`Check [plan.md](file://${planFile})`] },
    access: "all", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.deepEqual(t3All.map((d) => [d.name, d.offer, d.reason]), [
    ["plan.md", "primary", "review_wait"],
    ["design.md", "secondary", "secondary_link"],
  ]);

  // Codex .codex/worktrees/ allowed inside project
  const codexDocs = await discoverDocuments({
    threadId: "cx1", replyText: `Wrote [rollout.md](${join(codexWt, "docs", "rollout.md")})`,
    ctx: { agent: "codex", cwd: codexWt, projectRoot: proj }, access: "project", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.deepEqual(codexDocs.map((d) => d.name), ["rollout.md"]);

  // Copilot implicit session-state/plan.md
  const copilotDocs = await discoverDocuments({
    threadId: "cp1", replyText: "I updated the plan.",
    ctx: { agent: "copilot", cwd: proj, projectRoot: proj, sessionDir: copilotDir }, access: "all", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.deepEqual(copilotDocs.map((d) => [d.name, d.reason, d.offer]), [["plan.md", "session_plan", "primary"]]);

  // Claude extraPaths (Write tool) finds unlinked plan
  const claudeDocs = await discoverDocuments({
    threadId: "cl1", replyText: "Drafted the rollout plan.",
    ctx: { agent: "claude", cwd: proj, projectRoot: proj, extraPaths: [join(claudePlans, "cool-plan.md")] },
    access: "all", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.deepEqual(claudeDocs.map((d) => d.name), ["cool-plan.md"]);
});

test("security: blocks symlink escapes, secret files, private projects, oversized/binary files, cross-thread ids, and TOCTOU swaps", async (t) => {
  const home = temp(t, "docs-sec-");
  const proj = join(home, "projects", "app");
  const priv = join(home, "private");
  mkdirSync(join(proj, "docs"), { recursive: true });
  mkdirSync(join(proj, ".git"), { recursive: true });
  mkdirSync(priv, { recursive: true });
  const secretFile = join(priv, "secret.md");
  writeFileSync(secretFile, prose("Top Secret"));
  writeFileSync(join(proj, ".git", "notes.md"), prose("Git Internal"));
  writeFileSync(join(proj, "docs", ".hidden.md"), prose("Hidden"));
  writeFileSync(join(proj, "docs", "huge.md"), "word ".repeat(100_000));
  writeFileSync(join(proj, "docs", "bin.md"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
  if (!WINDOWS) symlinkSync(secretFile, join(proj, "docs", "escape.md"));

  const policy = parsePolicy(JSON.stringify({ brain: "wss://brain.example/connector", projects: [proj], documents: "all" }));
  const isVis = (f: string | null | undefined) => visible(policy, f);
  const noPrivacy = async () => null;

  const bad = await discoverDocuments({
    threadId: "t1",
    replyText: [
      `[priv](${secretFile})`,
      `[git](${join(proj, ".git", "notes.md")})`,
      `[hidden](docs/.hidden.md)`,
      `[huge](docs/huge.md)`,
      `[bin](docs/bin.md)`,
      `[esc](docs/escape.md)`,
    ].join(" "),
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "all", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.equal(bad.length, 0);

  // TOCTOU: edit updates hash; symlink swap fails at read time; cross-thread read fails
  const docPath = join(proj, "docs", "live.md");
  writeFileSync(docPath, prose("Live V1", "Bearer super_secret_token_999 and regular prose words for version one of the plan."));
  const docs = await discoverDocuments({
    threadId: "t1", replyText: "See [live.md](docs/live.md).",
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "project", visibleProject: isVis, privacyCheck: noPrivacy, home,
  });
  assert.equal(docs.length, 1);
  const reg = new DocumentRegistry(noPrivacy);
  reg.register("t1", docs);

  const r1 = await reg.read("t1", docs[0]!.id, "project");
  assert.doesNotMatch(r1.text, /super_secret_token_999/);
  assert.match(r1.text, /Bearer \[REDACTED\]/);
  await assert.rejects(() => reg.read("t2", docs[0]!.id, "project"), /isn't linked/);
  await assert.rejects(() => reg.read("t1", "../etc/passwd", "project"), /isn't valid/);
  await assert.rejects(() => reg.read("t1", docs[0]!.id, "off"), /turned off/);

  writeFileSync(docPath, prose("Live V2", "Completely updated content for version two of the design document."));
  const r2 = await reg.read("t1", docs[0]!.id, "project");
  assert.notEqual(r1.contentHash, r2.contentHash);

  if (!WINDOWS) {
    unlinkSync(docPath);
    symlinkSync(secretFile, docPath);
    await assert.rejects(() => reg.read("t1", docs[0]!.id, "project"), /no longer inside/);
  }
});

test("a document is read only from the path that was checked, never through a linked folder above it", (t) => {
  if (WINDOWS) return;
  const dir = realpathSync(temp(t, "doc-parent-"));
  mkdirSync(join(dir, "real"));
  writeFileSync(join(dir, "real", "a.md"), prose("Real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  assert.equal(safeReadTextFile(join(dir, "real", "a.md")).ok, true);
  assert.deepEqual(safeReadTextFile(join(dir, "link", "a.md")), { ok: false, reason: "path_changed" });
});

test("security: a linked path outside the allowed roots, or a network path, is never touched", async (t) => {
  const home = temp(t, "docs-net-");
  const proj = join(home, "projects", "app");
  const elsewhere = join(home, "elsewhere");
  mkdirSync(join(proj, "docs"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "a.md"), prose("Elsewhere"));
  writeFileSync(join(proj, "docs", "plan.md"), prose("Plan"));
  const policy = parsePolicy(JSON.stringify({ brain: "wss://brain.example/connector", projects: [proj], documents: "all" }));
  const checked: string[] = [];
  const docs = await discoverDocuments({
    threadId: "t1",
    replyText: `See [a](${join(elsewhere, "a.md")}), [share](//evil/share/a.md), \`\\\\evil\\share\\b.md\`, [dev](\\\\?\\UNC\\evil\\share\\c.md) and [plan](docs/plan.md).`,
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "all", visibleProject: (f) => visible(policy, f),
    privacyCheck: async (dir) => { checked.push(dir); return null; }, home,
  });
  assert.deepEqual(docs.map((d) => d.name), ["plan.md"]);
  const inProject = (d: string) => d.startsWith(proj) || d.startsWith(realpathSync(proj));
  assert.ok(checked.length > 0 && checked.every(inProject), `only folders in the project are checked: ${checked.join(", ")}`);
});

test("security: a symlink in the project to a network path or out of the allowed roots is never followed", { skip: WINDOWS }, async (t) => {
  const home = temp(t, "docs-link-");
  const proj = join(home, "projects", "app");
  const elsewhere = join(home, "elsewhere");
  mkdirSync(join(proj, "docs"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "a.md"), prose("Elsewhere"));
  writeFileSync(join(proj, "docs", "plan.md"), prose("Plan"));
  symlinkSync(join(elsewhere, "a.md"), join(proj, "docs", "out.md"));
  symlinkSync(elsewhere, join(proj, "docs", "outdir"));
  symlinkSync("//evil/share", join(proj, "docs", "share"));
  symlinkSync("//evil/share/x.md", join(proj, "docs", "net.md"));
  // One that stays in the project is still followed.
  symlinkSync("plan.md", join(proj, "docs", "alias.md"));
  const checked: string[] = [];
  const docs = await discoverDocuments({
    threadId: "t1",
    replyText: "See [out](docs/out.md), [outdir](docs/outdir/a.md), [share](docs/share/x.md), [net](docs/net.md) and [alias](docs/alias.md).",
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "project", visibleProject: () => true,
    privacyCheck: async (dir) => { checked.push(dir); return null; }, home,
  });
  assert.deepEqual(docs.map((d) => d.name), ["plan.md"]);
  const inProject = (d: string) => d.startsWith(proj) || d.startsWith(realpathSync(proj));
  assert.ok(checked.every(inProject), `nothing out of the project is resolved: ${checked.join(", ")}`);
});

test("security: a symlink climbing back out of another symlink, or a stored root that's no longer a folder, isn't followed", { skip: WINDOWS }, async (t) => {
  const home = temp(t, "docs-climb-");
  const proj = join(home, "projects", "app");
  const elsewhere = join(home, "elsewhere");
  mkdirSync(join(proj, "docs"), { recursive: true });
  mkdirSync(join(proj, "notes"), { recursive: true });
  mkdirSync(join(elsewhere, "deep"), { recursive: true });
  writeFileSync(join(elsewhere, "a.md"), prose("Elsewhere"));
  writeFileSync(join(proj, "notes", "plan.md"), prose("Plan"));
  // `sub/../a.md` reads as docs/a.md, but the filesystem goes into sub (elsewhere/deep) first, then up: elsewhere/a.md.
  symlinkSync(join(elsewhere, "deep"), join(proj, "docs", "sub"));
  symlinkSync("sub/../a.md", join(proj, "docs", "climb.md"));
  // A leading `..` climbs from the folder the walk already read, so it's still followed.
  symlinkSync("../notes/plan.md", join(proj, "docs", "up.md"));
  const checked: string[] = [];
  const docs = await discoverDocuments({
    threadId: "t1", replyText: "See [climb](docs/climb.md) and [up](docs/up.md).",
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "project", visibleProject: () => true,
    privacyCheck: async (dir) => { checked.push(dir); return null; }, home,
  });
  assert.deepEqual(docs.map((d) => d.name), ["plan.md"]);
  const inProject = (d: string) => d.startsWith(proj) || d.startsWith(realpathSync(proj));
  assert.ok(checked.every(inProject), `nothing out of the project is resolved: ${checked.join(", ")}`);

  // The project folder swapped for a symlink to elsewhere after the link was registered: nothing below it is looked at.
  const reg = new DocumentRegistry(async (dir) => { checked.push(dir); return null; });
  reg.register("t1", docs);
  const moved = join(home, "moved");
  mkdirSync(join(moved, "notes"), { recursive: true });
  writeFileSync(join(moved, "notes", "plan.md"), prose("Moved"));
  removeDir(proj);
  symlinkSync(moved, proj);
  checked.length = 0;
  await assert.rejects(() => reg.read("t1", docs[0]!.id, "project"), /no longer inside/);
  assert.deepEqual(checked, [], "the document's folder isn't checked once its root isn't a real folder");
});

test("security: a Windows device name is never opened as a document there", () => {
  for (const name of ["CON.md", "docs/COM1.md", "PRN.md", "aux.md", "NUL.txt", "LPT1.md", "con"]) {
    assert.equal(windowsDevice(name, "win32"), true, name);
    assert.equal(windowsDevice(name, "linux"), false, name);
  }
  for (const name of ["CONTRIBUTING.md", "console.md", "COM10.md", "docs/null.md"]) assert.equal(windowsDevice(name, "win32"), false, name);
});

test("security: the home folder, a folder above it or a filesystem root is never a project root", async (t) => {
  const home = temp(t, "docs-home-root-");
  mkdirSync(join(home, "notes"), { recursive: true });
  writeFileSync(join(home, "notes", "taxes.md"), prose("Taxes"));
  for (const root of [home, join(home, ".."), "/"]) {
    const docs = await discoverDocuments({
      threadId: "t1", replyText: `See [taxes](${join(home, "notes", "taxes.md")}).`,
      ctx: { agent: "claude", cwd: root, projectRoot: root }, access: "project", visibleProject: () => true, privacyCheck: async () => null, home,
    });
    assert.deepEqual(docs, [], root);
  }
  // A refused working folder isn't where relative links are read from either: the project root is.
  const proj = join(home, "projects", "app");
  mkdirSync(join(proj, "docs"), { recursive: true });
  writeFileSync(join(proj, "docs", "plan.md"), prose("Plan"));
  for (const [link, found] of [["projects/app/docs/plan.md", []], ["docs/plan.md", ["plan.md"]]] as const) {
    const docs = await discoverDocuments({
      threadId: "t1", replyText: `See [plan](${link}).`,
      ctx: { agent: "claude", cwd: home, projectRoot: proj }, access: "project", visibleProject: () => true, privacyCheck: async () => null, home,
    });
    assert.deepEqual(docs.map((d) => d.name), found, link);
  }
});

test("blocked folders are only looked for below the allowed root, not in the folders above it", async (t) => {
  const home = temp(t, "docs-above-");
  const proj = join(home, "node_modules", "app");
  const claudeDir = join(home, ".config", "claude");
  mkdirSync(join(proj, "docs"), { recursive: true });
  mkdirSync(join(proj, "node_modules", "dep"), { recursive: true });
  mkdirSync(join(proj, "Node_Modules", "dep"), { recursive: true });
  mkdirSync(join(claudeDir, "plans"), { recursive: true });
  writeFileSync(join(proj, "docs", "plan.md"), prose("Plan"));
  writeFileSync(join(proj, "node_modules", "dep", "README.md"), prose("Dependency"));
  writeFileSync(join(proj, "Node_Modules", "dep", "NOTES.md"), prose("Dependency"));
  writeFileSync(join(claudeDir, "plans", "cool-plan.md"), prose("Claude Plan"));
  const docs = await discoverDocuments({
    threadId: "t1", replyText: `See [plan](docs/plan.md), [dep](node_modules/dep/README.md), [Dep](Node_Modules/dep/NOTES.md) and [cool](${join(claudeDir, "plans", "cool-plan.md")}).`,
    ctx: { agent: "claude", cwd: proj, projectRoot: proj }, access: "all", visibleProject: () => true, privacyCheck: async () => null,
    env: { CLAUDE_CONFIG_DIR: claudeDir }, home,
  });
  assert.deepEqual(docs.map((d) => d.name), ["plan.md", "cool-plan.md"]);
  // Any other blocked folder is blocked above it too: a project made visible inside ~/.ssh or ~/.aws, or a .git, isn't read,
  // however it's cased (a case-insensitive volume, as on macOS and Windows, opens ~/.ssh as ~/.SSH).
  for (const secretDir of [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", ".git", ".SSH", ".Aws", ".GIT"]) {
    const inside = join(home, secretDir, "notes");
    mkdirSync(join(inside, "docs"), { recursive: true });
    writeFileSync(join(inside, "docs", "plan.md"), prose("Notes"));
    const found = await discoverDocuments({
      threadId: "t1", replyText: "See [plan](docs/plan.md).",
      ctx: { agent: "claude", cwd: inside, projectRoot: inside }, access: "project", visibleProject: () => true, privacyCheck: async () => null, home,
    });
    assert.deepEqual(found, [], secretDir);
  }
});

test("Local integrates document discovery into report() and readDocument() without leaking paths", async (t) => {
  const dir = temp(t, "local-docs-");
  const proj = join(dir, "app");
  mkdirSync(join(proj, "docs"), { recursive: true });
  const planPath = join(proj, "docs", "plan.md");
  writeFileSync(planPath, prose("Launch Plan"));

  const fake: Adapter & { docContext(id: string): { agent: "claude"; cwd: string; projectRoot: string } } = {
    name: "claude", actions: [], connected: () => true,
    list: async (): Promise<WorkItem[]> => [],
    report: async (): Promise<Report> => ({ text: `Wrote [plan.md](docs/plan.md).`, question: null }),
    execute: async (_a: Action): Promise<Receipt> => ({ ok: false, error: "no" }),
    watch: () => () => {}, close: async () => {},
    docContext: () => ({ agent: "claude", cwd: proj, projectRoot: proj }),
  };
  const policy: Policy = parsePolicy(JSON.stringify({ brain: "wss://brain.example/connector", projects: [proj], documents: "project" }));
  const local = new Local([{ prefix: "cl", adapter: fake }], policy);

  assert.equal(local.documentsEnabled, true);
  const rep = await local.report("cl:s1");
  assert.equal(rep.docs?.length, 1);
  assert.equal(rep.docs![0]!.name, "plan.md");
  assert.equal(JSON.stringify(rep.docs).includes(proj), false, "no file path crosses the wire");
  const doc = await local.readDocument("cl:s1", rep.docs![0]!.id);
  assert.match(doc.text, /Launch Plan/);

  // After a restart the registry is empty: the thread's docs are found again, and an id it never linked still isn't read.
  const restarted = new Local([{ prefix: "cl", adapter: fake }], policy);
  assert.match((await restarted.readDocument("cl:s1", rep.docs![0]!.id)).text, /Launch Plan/);
  await assert.rejects(() => restarted.readDocument("cl:s1", "0123456789abcdef"), /isn't linked/);
  // An id that isn't one is refused before the thread's report is read for it.
  let reports = 0;
  const counted = new Local([{ prefix: "cl", adapter: { ...fake, report: async () => { reports++; return fake.report("s1"); } } }], policy);
  await assert.rejects(() => counted.readDocument("cl:s1", "../etc/passwd"), /isn't valid/);
  assert.equal(reports, 0);
});

test("ClaudeTranscript tracks Write tool prose doc paths per turn", (t) => {
  const dir = temp(t, "ct-docs-");
  const file = join(dir, "s.jsonl");
  const now = new Date().toISOString();
  writeFileSync(file, [
    JSON.stringify({ type: "user", uuid: "u1", cwd: dir, timestamp: now, message: { role: "user", content: "Write a plan" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", cwd: dir, timestamp: now, message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/tmp/plan.md" } }] } }),
    JSON.stringify({ type: "assistant", uuid: "a2", cwd: dir, timestamp: now, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }),
  ].join("\n") + "\n");
  const tr = new Transcript(file);
  tr.read();
  assert.deepEqual(tr.writtenDocs, ["/tmp/plan.md"]);
});

test("ClaudeTranscript counts an Edit only to a plan, so fixing a typo in a README doesn't offer it", (t) => {
  const dir = temp(t, "ct-edit-");
  const file = join(dir, "s.jsonl");
  const now = new Date().toISOString();
  const edit = (id: string, path: string) => ({ type: "tool_use", id, name: "Edit", input: { file_path: path } });
  writeFileSync(file, [
    JSON.stringify({ type: "user", uuid: "u1", cwd: dir, timestamp: now, message: { role: "user", content: "Fix the typo and update the plan" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", cwd: dir, timestamp: now, message: { role: "assistant", stop_reason: "tool_use", content: [edit("t1", "/repo/README.md"), edit("t2", "/home/me/.claude/plans/cool-plan.md")] } }),
    JSON.stringify({ type: "assistant", uuid: "a2", cwd: dir, timestamp: now, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }),
  ].join("\n") + "\n");
  const tr = new Transcript(file);
  tr.read();
  assert.deepEqual(tr.writtenDocs, ["/home/me/.claude/plans/cool-plan.md"]);
});

test("extractCandidates strips code fences and anchors", () => {
  const cands = extractCandidates("See [plan](docs/plan.md#open) and `notes/a.txt:12`.\n```md\n[fake](docs/fake.md)\n```");
  assert.deepEqual(cands.map((c) => c.normalized), ["docs/plan.md", "notes/a.txt"]);
  assert.equal(typeof toSummary, "function");
});

/** A thread in no project (its own folder is empty) that made a repository elsewhere, as on 24 December. */
function ownRepository(t: { after: (f: () => void) => void }) {
  const home = realpathSync(temp(t, "docs-repo-"));
  const scratch = join(home, ".t3", "scratch", "new-game");
  const repo = join(home, "projects", "game");
  for (const d of [scratch, join(repo, ".git"), join(repo, "docs"), join(repo, "crates", "ui"), join(repo, "target", "doc"), join(repo, "node_modules", "x"), join(repo, ".private")]) mkdirSync(d, { recursive: true });
  for (const f of ["docs/MECHANICS.md", "docs/DESIGN.md", "docs/design-tokens.md", "README.md", "crates/ui/README.md", "target/doc/mechanics.md", "node_modules/x/mechanics.md", ".private/mechanics.md", "docs/secrets.md"]) writeFileSync(join(repo, f), prose(f));
  const find = (replyText: string, query?: string, over: object = {}) => discoverDocuments({
    threadId: "t1", replyText, ctx: { agent: "t3", cwd: scratch, projectRoot: scratch }, access: "project",
    visibleProject: () => true, repositories: "*", privacyCheck: async () => null, home, ...(query === undefined ? {} : { query }), ...over,
  });
  return { home, scratch, repo, find };
}

test("a file a reply links in a repository of its own is read, where the policy shows that folder", async (t) => {
  const { home, repo, find } = ownRepository(t);
  const link = `[MECHANICS.md](${join(repo, "docs", "MECHANICS.md")})`;
  const docs = await find(link);
  assert.deepEqual(docs.map((d) => [d.name, d.offer]), [["MECHANICS.md", "primary"]]);
  const registry = new DocumentRegistry(async () => null);
  registry.register("t1", docs);
  assert.match((await registry.read("t1", docs[0]!.id, "project")).text, /MECHANICS/);
  // Not in a folder the policy lists, or not one it shows: not read, and never touched to find out.
  const touched: string[] = [];
  const watch = { privacyCheck: async (d: string) => { touched.push(d); return null; } };
  assert.deepEqual(await find(link, undefined, { repositories: [join(home, "other")], ...watch }), []);
  assert.deepEqual(touched, []);
  assert.deepEqual(await find(link, undefined, { visibleProject: (f: string) => !f.startsWith(repo) }), []);
});

test("security: only a repository below the home folder is opened by a link, never a loose file, the home folder itself, a hidden folder or one behind a link out", async (t) => {
  const { home, repo, find } = ownRepository(t);
  const out = realpathSync(temp(t, "docs-out-"));
  const loose = join(home, "notes"), hidden = join(home, ".password-store"), outside = join(out, "repo");
  for (const d of [loose, join(hidden, ".git"), join(outside, ".git")]) mkdirSync(d, { recursive: true });
  for (const d of [loose, hidden, outside]) writeFileSync(join(d, "a.md"), prose("A"));
  const links = [loose, hidden, outside].map((d) => `[a](${join(d, "a.md")})`);
  if (!WINDOWS) { symlinkSync(outside, join(home, "projects", "way-out")); links.push(`[a](${join(home, "projects", "way-out", "a.md")})`); }
  for (const l of [...links, `[s](${join(repo, "docs", "secrets.md")})`, `[p](${join(repo, ".private", "mechanics.md")})`]) assert.deepEqual(await find(l), [], l);
  // A dotfiles repository in the home folder doesn't open all of it.
  mkdirSync(join(home, ".git"));
  assert.deepEqual(await find(links[0]!), []);
  assert.deepEqual(await find(`It's in \`${loose}\`.`, "a"), []);
});

test("a file is found by the name said for it, in the thread's workspace and the repositories its replies speak of", async (t) => {
  const { scratch, repo, find } = ownRepository(t);
  const names = async (replies: string, query: string, over = {}) => (await find(replies, query, over)).map((d) => d.name);
  // The latest reply needn't link it: the folder it says the work is in will do. Built, installed and hidden copies aren't it.
  const speaks = `It's in \`${repo}\`, committed locally.`;
  for (const q of ["the mechanics file", "MECHANICS.md", "docs/mechanics", "mechanic", "game mechanics"]) assert.deepEqual(await names(speaks, q), ["MECHANICS.md"], q);
  assert.deepEqual(await names(speaks, "the design doc"), ["DESIGN.md"], "its whole name beats a longer one");
  assert.deepEqual(await names(speaks, "read me"), ["README.md"]);
  const [top] = await find(speaks, "readme"), [ui] = await find(speaks, "the readme in ui");
  assert.equal(top!.canonicalPath, join(repo, "README.md"), "the nearest of one name");
  assert.equal(ui!.canonicalPath, join(repo, "crates", "ui", "README.md"));
  for (const q of ["the file", "docs", "secrets", "budget"]) assert.deepEqual(await names(speaks, q), [], q);
  // With no repository spoken of, only its own folder.
  assert.deepEqual(await names("Done.", "mechanics"), []);
  writeFileSync(join(scratch, "mechanics.txt"), prose("Own"));
  assert.deepEqual(await names("Done.", "mechanics"), ["mechanics.txt"]);
  assert.deepEqual(await names(speaks, "mechanics", { access: "off" }), []);
});

test("namesFile: a whole name, part of one, or a folder's alone", () => {
  assert.equal(namesFile("the game design document", "docs/GameDesign.md"), 2);
  assert.equal(namesFile("rollout", "docs/2026-rollout-plan.md"), 1);
  assert.equal(namesFile("docs", "docs/plan.md"), 0);
  assert.equal(namesFile("ui", "ui/plan.md"), 0);
  assert.equal(namesFile("", "docs/plan.md"), 0);
});

test("Local finds a document an earlier reply links, reads it, and sends no path", async (t) => {
  const dir = temp(t, "local-find-");
  const proj = join(dir, "app");
  mkdirSync(join(proj, "docs"), { recursive: true });
  writeFileSync(join(proj, "docs", "MECHANICS.md"), prose("Mechanics"));
  const adapter: Adapter & { docContext(id: string): { agent: "claude"; cwd: string; projectRoot: string } } = {
    name: "claude", actions: [], connected: () => true, list: async () => [],
    report: async () => ({ text: "All done.", question: null }),
    replies: async () => [{ runId: "r1", messageId: "m1", at: "2026-12-24T18:00:00Z", text: "See [it](docs/MECHANICS.md).", prompt: null }],
    execute: async () => ({ ok: false, error: "no" }), watch: () => () => {}, close: async () => {},
    docContext: () => ({ agent: "claude", cwd: proj, projectRoot: proj }),
  };
  const policy = (documents: string) => parsePolicy(JSON.stringify({ brain: "wss://brain.example/connector", projects: [proj], documents }));
  const local = new Local([{ prefix: "cl", adapter }], policy("project"));
  assert.equal((await local.report("cl:s1")).docs, undefined);
  const found = await local.findDocuments("cl:s1", "the mechanics file");
  assert.deepEqual(found.map((d) => d.name), ["MECHANICS.md"]);
  assert.equal(JSON.stringify(found).includes(proj), false, "no file path crosses the wire");
  assert.match((await local.readDocument("cl:s1", found[0]!.id)).text, /Mechanics/);
  await assert.rejects(() => new Local([{ prefix: "cl", adapter }], policy("off")).findDocuments("cl:s1", "mechanics"), /turned off/);
});
