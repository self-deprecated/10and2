// The replies before an agent's latest, from its own session files to what the phone shows and hears: how many are new,
// and that none is marked heard without having been read out. The connector's adapters and link, and the brain's own.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { attachConnectors, RemoteAdapter } from "../brain/src/connectors.ts";
import { Briefing } from "../brain/src/briefing.ts";
import { prepare } from "../brain/src/reading.ts";
import { markRead } from "../brain/src/reads.ts";
import { Store } from "../brain/src/store.ts";
import { Ledger } from "../src/ledger.ts";
import { Link } from "../src/link.ts";
import { Local, type LocalAdapter } from "../src/local.ts";
import type { Policy } from "../src/policy.ts";
import { harness as claudeHarness } from "./fixtures/claude/helpers.ts";
import { harness as piHarness } from "./fixtures/pi/helpers.ts";

const WORDS = ["I looked at the dock.", "Removed the dock.", "And the bar."];
const ALL = `Three replies you haven't heard. ${WORDS[0]} Then the next reply: ${WORDS[1]} Then the next reply: ${WORDS[2]}`;

/** A session of each agent's with those three replies, and its adapter, new or as after the connector restarts. */
const AGENTS: Record<string, (t: TestContext) => { id: string; policy: Policy; adapters: (() => LocalAdapter["adapter"] & { start(): Promise<void> })[] }> = {
  claude(t) {
    const h = claudeHarness(t), f = h.transcript(), at = (n: number) => new Date(h.clock.now - 60_000 + n * 1000).toISOString();
    WORDS.forEach((text, n) => {
      f.append({ type: "user", uuid: `u${n}`, promptId: `p${n}`, message: { content: `Ask ${n}` }, timestamp: at(n * 2) });
      f.append({ type: "assistant", uuid: `a${n}`, message: { content: [{ type: "text", text }], stop_reason: "end_turn" }, timestamp: at(n * 2 + 1) });
    });
    return { id: `claude:${f.id}`, policy: h.policy, adapters: [() => h.adapter, h.reopen] };
  },
  pi(t) {
    const h = piHarness(t), s = h.session();
    WORDS.forEach((text, n) => { s.user(`Ask ${n}`); s.assistant(text); });
    return { id: `pi:${s.id}`, policy: h.policy, adapters: [() => h.adapter, () => h.reopen()] };
  },
};

/** The adapter behind a real link to a brain. `strip`: its reports say nothing of the earlier ones, as an older connector's. */
async function linked(t: TestContext, name: string, adapter: LocalAdapter["adapter"], policy: Policy, strip = false) {
  const dir = mkdtempSync(join(tmpdir(), "earlier-")), token = "test-device-token", remote = new RemoteAdapter("here", { timeoutMs: 5000 });
  const server = createServer((_req, res) => res.writeHead(404).end());
  const endpoint = attachConnectors(server, [{ name: "here", tokenSha256: createHash("sha256").update(token).digest("hex"), local: true, adapter: remote }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const local = new Local([{ prefix: name, adapter }], policy), ledger = new Ledger(dir), { report, replies } = local;
  if (strip) local.report = async (...args) => { const { earlier: _, ...rest } = await report.apply(local, args); return rest; };
  const link = new Link({ url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/connector`, token, adapter: local, ledger, log: () => {}, onFatal: () => {}, retryMs: 20, stateMs: 30 });
  link.start();
  t.after(async () => {
    link.close(); endpoint.close(); await remote.close();
    await new Promise<void>((r) => server.close(() => r()));
    await ledger.close(); rmSync(dir, { recursive: true, force: true });
  });
  await remote.list();
  const store = new Store(":memory:");
  const briefing = new Briefing({ adapter: remote, store, log: () => {}, writeOpener: async () => "Hi.",
    classify: async (items) => items.map((i) => ({ id: i.id, state: "done_unreviewed" as const, summary: "Done.", ask: null, suggested: "settle" as const })) });
  await briefing.refresh();
  const deps = { adapter: remote, briefing, store, log: () => {} };
  return {
    remote, deps,
    /** What Home shows: whether it's new, and how many of its replies are. */
    home: () => briefing.view().cards.map((c) => [c.unread, c.unheard]),
    read: async () => (await prepare(deps, null, { skipCode: true })).map((r) => ({ messageId: r.messageId, said: r.segments.map((s) => s.text).join(" ") })),
    fails: (why: string | null) => { local.replies = why === null ? replies : async () => { throw new Error(why); }; },
  };
}

for (const [name, make] of Object.entries(AGENTS)) {
  test(`${name}: replies the user hasn't heard are counted, stay new when they can't be given, and are heard once read out`, async (t) => {
    const { id, policy, adapters } = make(t);
    // The second is another process's, which has the older replies' times at hand but not their words.
    for (const open of adapters) {
      const adapter = open();
      await adapter.start();
      const b = await linked(t, name, adapter, policy);
      const { reply, earlier } = await b.remote.report(id), replies = await b.remote.replies(id);
      assert.deepEqual([reply!.at, ...earlier!], replies.map((r) => r.at), "the very times");
      assert.deepEqual(b.home(), [[true, 3]]);
      b.fails("the computer is busy");
      await assert.rejects(b.read(), /couldn't be read/);
      assert.deepEqual(b.home(), [[true, 3]], "nothing is marked heard");
      b.fails(null);
      const [whole] = await b.read();
      assert.equal(whole!.said, ALL);
      assert.deepEqual(await markRead(b.deps, id, whole!.messageId, null), { ok: true });
      assert.deepEqual(b.home(), [[false, 0]]);
      await adapter.close();
    }
  });

  test(`${name}: a connector from before it counted them is read as it was`, async (t) => {
    const { id, policy, adapters } = make(t), adapter = adapters[0]!();
    await adapter.start();
    const b = await linked(t, name, adapter, policy, true);
    assert.equal("earlier" in await b.remote.report(id), false);
    assert.deepEqual(b.home(), [[true, 1]]);
    assert.equal((await b.read())[0]!.said, ALL);
    b.fails("the computer is busy");
    assert.equal((await b.read())[0]!.said, WORDS[2], "the latest alone");
  });
}

test("claude: a pasted log in each prompt, more than the link carries, doesn't stop the thread being read", async (t) => {
  const h = claudeHarness(t), f = h.transcript(), at = (n: number) => new Date(h.clock.now - 60_000 + n * 1000).toISOString();
  for (let n = 0; n < 10; n++) {
    f.append({ type: "user", uuid: `u${n}`, promptId: `p${n}`, message: { content: `Look at log ${n}.\n${"2026-12-26 a line of it\n".repeat(12_500)}` }, timestamp: at(n * 2) });
    f.append({ type: "assistant", uuid: `a${n}`, message: { content: [{ type: "text", text: `Reply ${n}.` }], stop_reason: "end_turn" }, timestamp: at(n * 2 + 1) });
  }
  await h.adapter.start();
  const b = await linked(t, "claude", h.adapter, h.policy);
  assert.deepEqual(b.home(), [[true, 10]]);
  assert.match((await b.read())[0]!.said, /^Ten replies you haven't heard\. Here are the last five\. Reply 5\..*Reply 9\.$/);
});
