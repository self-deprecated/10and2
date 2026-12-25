import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeCodex } from "./fixtures/codex/fake-daemon.ts";
import { WINDOWS, removeDir } from "./fixtures/platform.ts";
import { request as review } from "@self-deprecated/switchyard";
import { AGENTS } from "@self-deprecated/switchyard/policy";
import { ORDER } from "../src/agents.ts";
import { envelope } from "../src/claude/inbox.ts";

test("the connector displays every agent in the installed Switchyard policy", () => {
  assert.deepEqual(new Set(ORDER), new Set(AGENTS));
});

test("the helper and extensions shipped by the bundled connector match the installed Switchyard version", () => {
  const sdk = import.meta.resolve("@self-deprecated/switchyard");
  for (const file of ["extensions/pi/10and2.ts", "extensions/opencode/10and2.js", "extensions/copilot/10and2.mjs"]) {
    assert.deepEqual(readFileSync(new URL("../" + file, import.meta.url)), readFileSync(new URL("../" + file, sdk)));
  }
  assert.deepEqual(readFileSync(new URL("../src/win32/folder.node", import.meta.url)), readFileSync(new URL("win32/folder.node", sdk)));
});

test("review messages identify their source in an open Claude inbox", () => {
  const text = envelope("Make it shorter.", "prompting", undefined, "Slipway");
  assert.match(text, /from-name="Slipway"/);
  assert.doesNotMatch(text, /confirmed|voice assistant/);
});

// FakeCodex exposes a Unix socket. On Windows the adapter needs an installed Codex proxy.
test("a local review uses the same visible session and a durable receipt across invocations", { skip: WINDOWS }, async (t) => {
  const fake = await FakeCodex.start();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fake.home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await fake.stop();
    removeDir(fake.home);
  });
  const dir = join(fake.home, "repo"), file = join(fake.home, "policy.json"), state = join(fake.home, "state");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const visible = fake.thread(dir), hidden = fake.thread(fake.home);
  const policy = { actions: ["follow_up"], projects: [dir], agents: { codex: true } };
  writeFileSync(file, JSON.stringify(policy));
  const list = await review({ version: 1, action: "list", agent: "codex" }, file, state);
  assert.ok("sessions" in list && list.sessions);
  assert.deepEqual(list.sessions.map((i) => i.id), ["codex:" + visible.id]);
  const send = { version: 1, action: "send", agent: "codex", id: "codex:" + visible.id, message: "Review\nfeedback", key: "round1" } as const;
  assert.equal((await review({ ...send, id: "codex:" + hidden.id }, file, state)).ok, false);
  await assert.rejects(review({ ...send, id: "claude:" + visible.id }, file, state));
  writeFileSync(file, JSON.stringify({ ...policy, actions: [] }));
  assert.equal((await review(send, file, state)).ok, false);
  assert.equal(fake.count("turn/start"), 0);
  writeFileSync(file, JSON.stringify(policy));
  const held = fake.thread(dir, { status: { type: "idle" } });
  fake.begin(held.id, "Pending operation");
  fake.ask(held.id, "item/commandExecution/requestApproval", { kind: "command", command: "example" });
  const blocked = await review({ ...send, id: "codex:" + held.id, key: "blocked" }, file, state);
  assert.equal(blocked.ok, false);
  assert.equal(fake.answers.length, 0);
  assert.equal((await review(send, file, state)).ok, true);
  assert.equal((await review(send, file, state)).ok, true);
  assert.equal((await review({ ...send, message: "different" }, file, state)).ok, false);
  assert.equal(fake.count("turn/start"), 1);
  assert.equal(fake.last("turn/start").input[0].text, send.message);
  assert.equal(fake.count("turn/steer"), 0);
});
