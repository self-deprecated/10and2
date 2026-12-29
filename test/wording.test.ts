// Switchyard's refusals as 10 & 2 says them: with this computer's own commands, wherever one leaves for the phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ceilingRefusal as theirs } from "@self-deprecated/switchyard/policy";
import { Local } from "../src/local.ts";
import { ceilingRefusal, parsePolicy } from "../src/policy.ts";
import { named, nameCommands, WORDING } from "../src/wording.ts";
import { FakeAdapter, item } from "./fakes.ts";

const EXTENSION = "A Pi without 10 & 2's extension is running on this computer, and it could have that session open. Close it, or install the extension and start that Pi again.";
const OURS = "A Pi without 10 & 2's extension is running on this computer, and it could have that session open. Close it, or run 10and2 pi install on this computer and start that Pi again.";

test("each message of Switchyard's that needs a command here is still worded as it's looked for", () => {
  const dist = dirname(fileURLToPath(import.meta.resolve("@self-deprecated/switchyard")));
  const code = (readdirSync(dist, { recursive: true }) as string[]).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(dist, f), "utf8")).join("\n");
  // Its template: `Raise \`${setting}\` in …`.
  const said = [code, theirs(parsePolicy('{"brain":"wss://b.invalid/connector","projects":"*"}'), { name: "Full", runtimeMode: "full-access" })].join("\n");
  for (const [words] of WORDING) assert.ok(typeof words === "string" ? said.includes(words) : words.test(said), String(words));
});

test("a ceiling's refusal says how to raise it here; any other message is left as it is", () => {
  const policy = parsePolicy('{"brain":"wss://b.invalid/connector","projects":"*","maxRuntimeMode":"full-access","agents":{"codex":{"maxRuntimeMode":"auto"}}}');
  assert.match(ceilingRefusal(policy, { name: "Full", runtimeMode: "full-access" }, "codex", "Codex"), /\(permission ceiling: auto\)\. Run `10and2 agents` on this computer or raise `agents\.codex\.maxRuntimeMode` in connector\.json\.$/);
  assert.equal(named("That session isn't running right now."), "That session isn't running right now.");
});

test("a check, a send's receipt and the view's refusals all say it", async (t) => {
  const fake = Object.assign(new FakeAdapter([item("a")]), {
    check: async () => EXTENSION, execute: async () => ({ ok: false as const, error: EXTENSION }), refusals: () => ({ a: { follow_up: EXTENSION } }),
  });
  const local = new Local([{ prefix: "", adapter: fake }], parsePolicy('{"brain":"wss://b.invalid/connector","projects":"*","actions":["follow_up"]}'));
  t.after(() => local.close());
  nameCommands(local);
  const send = { kind: "follow_up", itemId: "a", message: "Go" } as const;
  assert.equal(await local.check(send), OURS);
  assert.equal(await local.refusal(send, Date.now() + 1000), OURS);
  assert.deepEqual(await local.execute(send, "k"), { ok: false, error: OURS });
  assert.deepEqual(await local.dispatch(send, "k"), { ok: false, error: OURS });
  assert.deepEqual((await local.view()).refusals, { a: { follow_up: OURS } });
  fake.check = async () => null as never;
  assert.equal(await local.check(send), null);
});
