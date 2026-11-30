// Lovable and v0 for real, by hand only: the builder adapter on this computer's sign-in to each (`10and2 lovable
// login`, `10and2 v0 login`), as the connector's link would ask it. Never in CI. Reading is free; with BUILDERS_SEND=1
// it also sends a follow-up to the newest thread and starts a new one in each, which spends the account's credits.
//
//   BUILDERS_LIVE=1 [BUILDERS_SEND=1] [BUILDERS=lovable,v0] node --test test/harness/builders.live.ts
//
// TENANDTWO_CREDENTIAL_STORE=file and XDG_CONFIG_HOME pick where the sign-in is read from, as for the connector.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BuilderAdapter } from "../../src/builders/adapter.ts";
import { builderFor } from "../../src/builders/index.ts";
import { TokenStore } from "../../src/builders/oauth.ts";
import type { BuilderAgent, Policy } from "../../src/policy.ts";
import type { LaunchProfile } from "../../src/contract.ts";

const live = process.env.BUILDERS_LIVE === "1";
const send = process.env.BUILDERS_SEND === "1";
const which = (process.env.BUILDERS ?? "lovable,v0").split(",") as BuilderAgent[];
const plan: LaunchProfile = { name: "Plan", runtimeMode: "full-access", workspace: "root", interactionMode: "plan" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const agent of which) {
  test(`${agent}, live: lists, reads${send ? ", follows up and starts" : ""}`, { skip: !live && "set BUILDERS_LIVE=1" }, async (t) => {
    const tokens = await new TokenStore(agent).load();
    assert.ok(tokens, `not signed in to ${agent}: 10and2 ${agent} login`);
    const policy = { brain: "wss://unused.invalid/connector", projects: [], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
      claude: false, t3: false, codex: false, opencode: false, pi: false, [agent]: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" } as Policy;
    const adapter = new BuilderAdapter({ policy, builder: builderFor(agent, tokens, "live"), db: join(mkdtempSync(join(tmpdir(), "10and2-live-")), "b.db"), log: (m) => t.diagnostic(m), busyMs: 3_600_000, idleMs: 3_600_000 });
    t.after(() => adapter.close());
    let started = Date.now();
    await adapter.start();
    t.diagnostic(`first read: ${Date.now() - started} ms`);
    const items = await adapter.list();
    t.diagnostic(`places: ${adapter.places().map((p) => `${p.name} (${p.id})`).join(", ")}`);
    for (const i of items) {
      const r = await adapter.report(i.id);
      t.diagnostic(`${i.title} · ${i.status}${i.pendingQuestion ? ` · waiting (${i.questionKind})` : ""} · replies ${(await adapter.replies(i.id)).length} · "${r.text.replace(/\s+/g, " ").slice(0, 90)}"${r.question ? ` · asks "${r.question.slice(0, 90)}"` : ""}${r.choices ? ` · choices ${JSON.stringify(r.choices)}` : ""}`);
    }
    started = Date.now(); await adapter.poll(); t.diagnostic(`a poll with nothing new: ${Date.now() - started} ms`);
    assert.ok(adapter.connected());
    if (!send) return;
    const newest = items[0];
    if (newest) {
      const r = await adapter.execute({ kind: "follow_up", itemId: newest.id, message: newest.pendingQuestion && newest.questionKind === "input" ? "Yes, go ahead." : "Make the page title say \"10 & 2 was here\". Nothing else." }, `live-${Date.now()}`);
      t.diagnostic(`follow-up to ${newest.title}: ${JSON.stringify(r)}`);
      assert.equal(r.ok, true);
    }
    const s = await adapter.execute({ kind: "start_work", placeId: adapter.places()[0]!.id, title: "10and2 live check", message: "A page that shows a big counter with + and - buttons. Plan it first; don't build yet.", profile: plan }, `live-start-${Date.now()}`);
    t.diagnostic(`start: ${JSON.stringify(s)}`);
    assert.equal(s.ok, true);
    // Read as the connector would until both settle (or 4 minutes).
    for (let i = 0; i < 24; i++) {
      await sleep(10_000);
      await adapter.poll();
      const now = await adapter.list();
      t.diagnostic(now.map((w) => `${w.title}: ${w.status}${w.pendingQuestion ? `/${w.questionKind}` : ""}`).join(" | "));
      if (!now.some((w) => w.status === "running")) break;
    }
    for (const w of await adapter.list()) {
      const r = await adapter.report(w.id);
      t.diagnostic(`${w.title} now: ${w.status} · "${r.text.replace(/\s+/g, " ").slice(0, 120)}"${r.question ? ` · asks "${r.question.replace(/\s+/g, " ").slice(0, 160)}"` : ""}`);
    }
  });
}
