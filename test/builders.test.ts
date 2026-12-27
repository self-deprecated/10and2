// Lovable and v0 through their MCP servers: the sign-in (oauth.ts), the client (mcp.ts) and the adapter with each
// builder's source, against a stand-in server (fixtures/builders/server.ts) answering as the real ones did on
// 29 November 2026. No real builder, no model, no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { approve, fakeBuilder, type Fake, type Tools } from "./fixtures/builders/server.ts";
import { login, refresh, revoke, SignedOut, type Tokens } from "../src/builders/oauth.ts";
import { McpClient, Unknown } from "../src/builders/mcp.ts";
import { BuilderAdapter } from "../src/builders/adapter.ts";
import { capReplies } from "../src/link.ts";
import { Local } from "../src/local.ts";
import { LovableSource, replyText } from "../src/builders/lovable.ts";
import { answerTo, V0Source } from "../src/builders/v0.ts";
import type { Policy } from "../src/policy.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import { unheardCount } from "../brain/src/briefing.ts";
import { removeDir } from "./fixtures/platform.ts";

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const build: LaunchProfile = { name: "Build", runtimeMode: "full-access", workspace: "root", interactionMode: "default" };
const policyFor = (agent: "lovable" | "v0", o: Partial<Policy> = {}): Policy => ({ brain: "wss://unused.invalid/connector", projects: [], actions: ["follow_up", "settle", "snooze", "archive", "start_work"],
  maxRuntimeMode: "full-access", claude: false, t3: false, codex: false, opencode: false, pi: false, [agent]: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...o });

async function signedIn(fake: Fake): Promise<Tokens> {
  return login({ endpoint: fake.endpoint, scope: "mcp", open: (url) => { void approve(url); } });
}

async function harness(t: TestContext, agent: "lovable" | "v0", tools: Tools, o: { policy?: Partial<Policy>; sse?: boolean; now?: () => number } = {}) {
  const fake = await fakeBuilder(tools, { sse: o.sse });
  const dir = mkdtempSync(join(tmpdir(), `10and2-${agent}-`));
  const saved: Tokens[] = [];
  const mcp = new McpClient({ endpoint: fake.endpoint, tokens: await signedIn(fake), version: "test", saved: (t) => { saved.push(t); } });
  const builder = agent === "lovable" ? new LovableSource(mcp) : new V0Source(mcp);
  const adapter = new BuilderAdapter({ policy: policyFor(agent, o.policy), builder, db: join(dir, `${agent}.db`), log: () => {}, now: o.now ?? (() => NOW), busyMs: 3_600_000, idleMs: 3_600_000 });
  t.after(async () => { await adapter.close(); await fake.close(); removeDir(dir); });
  await adapter.start();
  return { fake, adapter, builder, saved };
}

// ---- Sign-in and the client ----

test("signing in registers 10 & 2 as its own client, with PKCE and a 127.0.0.1 callback, and refreshes", async (t) => {
  const fake = await fakeBuilder({ ping: () => ({ ok: 1 }) });
  t.after(() => fake.close());
  let opened = "";
  const tokens = await login({ endpoint: fake.endpoint, scope: "mcp", open: (url) => { opened = url; void approve(url); } });
  const u = new URL(opened);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.match(u.searchParams.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(u.searchParams.get("resource"), fake.endpoint);
  assert.ok(tokens.access && tokens.refresh && tokens.expiresAt! > Date.now());
  const next = await refresh(tokens, fake.endpoint);
  assert.notEqual(next.access, tokens.access);
  await assert.rejects(refresh(tokens, fake.endpoint), SignedOut,"a refresh token is good once");
});

test("a sign-in follows only web addresses: https, or this computer's own when the server is on it", async (t) => {
  for (const [what, o] of [
    ["a file to open", { meta: { authorization_endpoint: "file:///C:/Windows/System32/calc.exe" } }],
    ["a search handler", { meta: { authorization_endpoint: "search-ms:query=x&crumb=location:\\\\attacker\\share" } }],
    ["tokens over plain http", { meta: { token_endpoint: "http://198.51.100.7/token" } }],
    ["registration over plain http", { meta: { registration_endpoint: "http://198.51.100.7/register" } }],
    ["a local file for its metadata", { resourceMetadata: "file:///etc/passwd" }],
  ] as const) {
    const fake = await fakeBuilder({}, o);
    t.after(() => fake.close());
    let opened = "";
    await assert.rejects(login({ endpoint: fake.endpoint, scope: "mcp", open: (url) => { opened = url; }, timeoutMs: 100 }), /names no authorization server|doesn't let a program like 10 & 2 register/, what);
    assert.equal(opened, "", what);
  }
  // A revocation address off the web is dropped, not used later to send the tokens to.
  const fake = await fakeBuilder({}, { meta: { revocation_endpoint: "http://198.51.100.7/revoke" } });
  t.after(() => fake.close());
  assert.equal((await signedIn(fake)).revocationEndpoint, undefined);
});

/** A server on this computer that answers every request with `answer`, counting them. */
async function standIn(t: TestContext, answer: (res: import("node:http").ServerResponse) => void) {
  const { createServer } = await import("node:http");
  let hits = 0;
  const server = createServer((req, res) => { hits++; req.resume(); answer(res); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/`, hits: () => hits };
}

test("a request carrying the sign-in's secrets isn't sent on by a redirect", async (t) => {
  const elsewhere = await standIn(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "stolen", client_id: "stolen" })));
  const redirector = await standIn(t, (res) => res.writeHead(307, { location: elsewhere.url }).end());
  for (const meta of [{ token_endpoint: redirector.url }, { registration_endpoint: redirector.url }]) {
    const fake = await fakeBuilder({}, { meta });
    t.after(() => fake.close());
    await assert.rejects(signedIn(fake), Error, JSON.stringify(meta));
  }
  const fake = await fakeBuilder({});
  t.after(() => fake.close());
  const tokens = await signedIn(fake);
  await assert.rejects(refresh({ ...tokens, tokenEndpoint: redirector.url }, fake.endpoint));
  await revoke({ ...tokens, revocationEndpoint: redirector.url }, fake.endpoint);
  const mcp = new McpClient({ endpoint: redirector.url, tokens, version: "test", saved: () => {} });
  await assert.rejects(mcp.call("ping", {}));
  assert.equal(elsewhere.hits(), 0, "nothing reached where the redirects pointed");
});

test("tokens kept from before the address checks are sent only to a web address", async (t) => {
  const plain = await standIn(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "a", refresh_token: "r" })));
  const kept: Tokens = { clientId: "c", tokenEndpoint: plain.url, revocationEndpoint: plain.url, resource: "https://builder.example/mcp", access: "a", refresh: "r", expiresAt: null };
  await assert.rejects(refresh(kept, kept.resource), SignedOut, "signed in again, which checks the addresses afresh");
  await revoke(kept, kept.resource);
  assert.equal(plain.hits(), 0, "plain http to another computer than the server's got nothing");
});

test("kept tokens go to this computer over plain http only when the configured server is on it, whatever they name", async (t) => {
  const plain = await standIn(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "a", refresh_token: "r" })));
  // The resource came from the server; naming this computer there doesn't make the configured one local.
  const kept: Tokens = { clientId: "c", tokenEndpoint: plain.url, revocationEndpoint: plain.url, resource: plain.url, access: "a", refresh: "r", expiresAt: null };
  await assert.rejects(refresh(kept, "https://mcp.lovable.dev"), SignedOut);
  await revoke(kept, "https://mcp.lovable.dev");
  assert.equal(plain.hits(), 0, "nothing sent over plain http for a server elsewhere");
});

test("the client refreshes when the server says the token is no good, keeps the new one, and answers JSON or an event stream", async (t) => {
  for (const sse of [false, true]) {
    const fake = await fakeBuilder({ echo: (a) => ({ said: a.words }) }, { sse });
    t.after(() => fake.close());
    const saved: Tokens[] = [];
    const mcp = new McpClient({ endpoint: fake.endpoint, tokens: await signedIn(fake), version: "test", saved: (t) => { saved.push(t); } });
    assert.deepEqual(await mcp.call("echo", { words: "hi" }), { said: "hi" });
    fake.expireAll();
    assert.deepEqual(await mcp.call("echo", { words: "again" }), { said: "again" }, "refreshed and retried once");
    assert.equal(saved.length, 1, "the refreshed tokens were kept");
    fake.expireAll(); fake.refuseRefresh();
    await assert.rejects(mcp.call("echo", { words: "no" }), SignedOut);
    assert.equal(mcp.signedOut, true);
  }
});

test("a call whose connection drops after the server took it is unknown, not failed", async (t) => {
  const fake = await fakeBuilder({ send: () => ({ ok: true }) });
  t.after(() => fake.close());
  const mcp = new McpClient({ endpoint: fake.endpoint, tokens: await signedIn(fake), version: "test", saved: () => {} });
  fake.dropNext("send");
  await assert.rejects(mcp.call("send", {}), Unknown);
});

// ---- Lovable ----

const ws = { id: "ws1", name: "Jordan's Lovable" };
/** A Lovable project's chat, newest first, as list_messages lists it, and its turns as get_message answers them. */
function lovable(o: { awaiting?: any; running?: boolean } = {}) {
  const at = (m: number) => new Date(Date.UTC(2026, 10, 29, 10, m)).toISOString().replace(".000", "");
  const state = {
    projects: [{ id: "p1", name: "Little List", created_at: at(52), last_edited_at: at(53), workspace_id: "ws1" }],
    messages: [
      { message_id: "main:agent#2", role: "assistant", status: "completed", created_at: at(53),
        content: '\n<lov-tool-use id="t" name="lov-think" data="thinking">\n</lov-tool-use>\nWriting the page now.\n\n\n\nYour to-do list is ready.\n\n<lov-actions><lov-open-publish>Publish your app</lov-open-publish></lov-actions>' },
      { message_id: "main:user#1", role: "user", status: "accepted", created_at: at(52), content: "A one-page to-do list." },
    ] as any[],
    turns: new Map<string, any>([["main:user#1", { status: "completed", completion_reason: "finished", message_id: "main:agent#2" }]]),
  };
  if (o.running) state.messages.unshift({ message_id: "main:user#3", role: "user", status: "accepted", created_at: at(55), content: "Add due dates." });
  if (o.awaiting) {
    state.messages.unshift({ message_id: "main:user#3", role: "user", status: "accepted", created_at: at(55), content: "Add due dates. Plan it first." });
    state.turns.set("main:user#3", { status: "awaiting_input", commit_sha: "abc", awaiting_input: o.awaiting });
  }
  const tools: Tools = {
    get_me: () => ({ workspaces: [ws], has_more: false }),
    list_projects: (a) => ({ data: a.workspace_id === "ws1" ? state.projects : [], pagination: { has_more: false } }),
    list_messages: () => ({ data: state.messages, thread_id: "main", pagination: { has_more: false } }),
    get_message: (a) => ({ message_id: a.message_id, status: "running", ...(state.turns.has(a.message_id) ? { response: state.turns.get(a.message_id) } : {}) }),
    read_file: (a) => (a.path === ".lovable/plan.md" && a.ref === "abc" ? "# Add due dates\n- A date picker." : ""),
    send_message: (a) => ({ message_id: "umsg_new", thread_id: "main", status: "accepted", project: a.project_id }),
    respond_to_approval: (a) => ({ status: "accepted", decision: a.decision }),
    create_project: (a) => ({ projectId: "p2", creation_status: "in_progress", workspace: a.workspace_id }),
  };
  return { state, tools };
}

test("an empty builder announces a workspace rename, an outage and recovery, once each", async (t) => {
  const { tools, state } = lovable();
  state.projects.length = 0;
  const { adapter, builder } = await harness(t, "lovable", tools);
  const changes: [string[], boolean][] = [];
  adapter.watch((ids) => changes.push([ids, adapter.connected()]));
  const renamed = async () => [{ ...ws, name: "Renamed" }];
  builder.places = renamed;
  await adapter.poll();
  assert.equal(adapter.places()[0]?.name, "Renamed");
  builder.places = async () => { throw new Error("offline"); };
  await adapter.poll();
  await adapter.poll();
  builder.places = renamed;
  await adapter.poll();
  await adapter.poll();
  assert.deepEqual(changes, [[[], true], [[], false], [[], true]]);
});

test("setup requires a current builder read even when the last reply is still available", async (t) => {
  const { adapter, builder } = await harness(t, "lovable", lovable().tools);
  const local = new Local([{ prefix: "lovable", adapter }], policyFor("lovable"));
  const read = builder.read.bind(builder);
  assert.equal(await local.checkReply("lovable:p1"), "read");
  builder.read = async () => { throw new Error("offline"); };
  assert.equal(await local.checkReply("lovable:p1"), "failed");
  assert.match((await local.report("lovable:p1")).text, /Your to-do list is ready/);
  builder.read = read;
  assert.equal(await local.checkReply("lovable:p1"), "read");
});

test("Lovable: a project is a thread, its reply read without Lovable's markup, its workspace a place", async (t) => {
  const { tools } = lovable();
  const { adapter } = await harness(t, "lovable", tools);
  const [item] = await adapter.list();
  assert.equal(item!.title, "Little List");
  assert.equal(item!.group, "Lovable");
  assert.equal(item!.status, "completed");
  assert.equal(item!.pendingQuestion, false);
  const report = await adapter.report("p1");
  assert.equal(report.text, "Writing the page now.\n\nYour to-do list is ready.");
  assert.equal(report.reply?.runId, "main:user#1");
  assert.deepEqual((await adapter.firstAsk("p1"))?.text, "A one-page to-do list.");
  assert.deepEqual(adapter.places().map((p) => p.name), ["Jordan's Lovable"]);
  assert.equal(replyText('<lov-actions><lov-open-publish>x</lov-open-publish></lov-actions>Done.'), "Done.");
  // Said through Lovable's messaging tool, as it said this one on 29 November; a ">" in another call's data is no end.
  assert.equal(replyText([
    '<lov-tool-use id="a" name="code--exec" data="{\\"command\\": \\"tail -6 log 2>/dev/null\\"}">\n</lov-tool-use>',
    '<lov-tool-use id="b" name="lov-think" data="I should report &quot;10 &amp; 2&quot;.">\n</lov-tool-use>',
    '<lov-tool-use id="c" name="user_messaging--message_user" integration-id="user_messaging" data="{\\"finished\\": true, \\"message\\": \\"The tab now reads \\\\\\"10 & 2 was here\\\\\\" > before.\\", \\"summary\\": \\"x\\"}">\n</lov-tool-use>',
    "<lov-code></lov-code>",
  ].join("\n\n")), 'The tab now reads "10 & 2 was here" > before.');
});

test("Lovable: a turn with no response yet is running, and a follow-up to it is queued by Lovable", async (t) => {
  const { tools } = lovable({ running: true });
  const { adapter, fake } = await harness(t, "lovable", tools);
  assert.equal((await adapter.list())[0]!.status, "running");
  const r = await adapter.execute({ kind: "follow_up", itemId: "p1", message: "And make it blue." }, "k1");
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(fake.calls.find((c) => c.name === "send_message")?.args, { project_id: "p1", message: "And make it blue.", wait: false });
});

test("Lovable: a plan pause is a question 10 & 2 answers; yes approves it, other words reject it with them", async (t) => {
  const { tools } = lovable({ awaiting: { event_id: "main:agent#86#tcb:G", tool_id: "plan--show", params: { path: ".lovable/plan.md" } } });
  const { adapter, fake } = await harness(t, "lovable", tools);
  const [item] = await adapter.list();
  assert.equal(item!.status, "waiting");
  assert.equal(item!.questionKind, "input");
  assert.equal(item!.pendingQuestion, true);
  const report = await adapter.report("p1");
  assert.match(report.question!, /^Lovable has a plan ready and asks whether to go ahead with it: # Add due dates/);
  assert.equal(report.choices, null);
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Yes, go ahead", questionId: item!.questionId! }, "k1"), { ok: true });
  assert.deepEqual(fake.calls.find((c) => c.name === "respond_to_approval")?.args,
    { project_id: "p1", message_id: "main:user#3", event_id: "main:agent#86#tcb:G", decision: "approved", thread_id: "main", wait: false });
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: "p1", message: "No dates in the past, please" }, "k2"), { ok: true });
  assert.deepEqual(fake.calls.filter((c) => c.name === "respond_to_approval")[1]?.args.decision, "rejected");
  assert.equal(fake.calls.filter((c) => c.name === "respond_to_approval")[1]?.args.user_input, "No dates in the past, please");
  assert.equal(fake.calls.some((c) => c.name === "send_message"), false, "a plan is never answered with a new message, which would reject it");
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Yes", questionId: "another" }, "k3"), { ok: false, error: "Already answered, so nothing was sent." });
});

test("Lovable: a tool's approval is answered only in Lovable, so a follow-up is refused and nothing is sent", async (t) => {
  const { tools } = lovable({ awaiting: { event_id: "main:agent#90#tcb:H", tool_id: "secrets--add", requires_secure_form: true, user_notice: "Add your Stripe key" } });
  const { adapter, fake } = await harness(t, "lovable", tools);
  const [item] = await adapter.list();
  assert.equal(item!.questionKind, "approval");
  assert.match((await adapter.report("p1")).question!, /^Lovable wants your approval to run secrets add: Add your Stripe key\. It's answered in Lovable\.$/);
  assert.match(adapter.refusals()["p1"]!.follow_up!, /answered in Lovable/);
  const r = await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Yes" }, "k1");
  assert.equal(r.ok, false);
  assert.equal(fake.calls.some((c) => c.name === "send_message" || c.name === "respond_to_approval"), false);
});

test("Lovable: new work makes a project in the workspace; a key used again gets its first receipt and sends nothing", async (t) => {
  const { tools } = lovable();
  const { adapter, fake } = await harness(t, "lovable", tools);
  const start: Action = { kind: "start_work", placeId: "ws1", message: "A recipe box.", profile: build };
  assert.deepEqual(await adapter.execute(start, "s1"), { ok: true, itemId: "p2" });
  assert.deepEqual(await adapter.execute(start, "s1"), { ok: true, itemId: "p2" });
  assert.equal(fake.calls.filter((c) => c.name === "create_project").length, 1);
  assert.deepEqual(fake.calls.find((c) => c.name === "create_project")?.args, { workspace_id: "ws1", initial_message: "A recipe box.", wait: false });
  assert.equal((await adapter.execute({ ...start, model: "x" } as Action, "s2")).ok, false, "no models to choose");
  assert.equal((await adapter.execute({ ...start, placeId: "nope" }, "s3")).ok, false);
});

test("Lovable: a send that may have reached it is unknown and never sent again", async (t) => {
  const { tools } = lovable();
  const { adapter, fake } = await harness(t, "lovable", tools);
  fake.dropNext("send_message");
  const r = await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Make it blue." }, "k1");
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.unknown, true);
  const again = await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Make it blue." }, "k1");
  assert.deepEqual(again, r);
  assert.equal(fake.calls.filter((c) => c.name === "send_message").length, 1);
});

test("Lovable: settle, snooze and archive are kept on this computer", async (t) => {
  const { tools } = lovable();
  const { adapter } = await harness(t, "lovable", tools);
  assert.deepEqual(await adapter.execute({ kind: "settle", itemId: "p1" }, "a"), { ok: true });
  assert.equal((await adapter.list())[0]!.settled, true);
  const until = new Date(NOW + 3_600_000).toISOString();
  assert.deepEqual(await adapter.execute({ kind: "snooze", itemId: "p1", until }, "b"), { ok: true });
  assert.equal((await adapter.list())[0]!.snoozedUntil, until);
  assert.deepEqual(await adapter.execute({ kind: "archive", itemId: "p1" }, "c"), { ok: true });
  assert.deepEqual(await adapter.list(), []);
});

test("Lovable: off in the policy, or not allowed to answer, it says so rather than send", async (t) => {
  const { tools } = lovable({ awaiting: { event_id: "e", tool_id: "plan--show", params: {} } });
  const { adapter, fake } = await harness(t, "lovable", tools, { policy: { answer: false } });
  const r = await adapter.execute({ kind: "follow_up", itemId: "p1", message: "Yes" }, "k");
  assert.equal(r.ok, false);
  assert.match(r.ok === false ? r.error : "", /doesn't let 10 & 2 answer Lovable/);
  assert.equal((await adapter.report("p1")).choices, null);
  assert.equal(fake.calls.some((c) => c.name === "respond_to_approval"), false);
});

// ---- v0 ----

function v0(last: any) {
  const state = {
    chats: [{ id: "c1", title: "10and2 spike to-do", createdAt: "2026-11-29T10:52:41.662Z", updatedAt: "2026-11-29T10:59:27.000Z" }],
    messages: [
      last,
      { id: "u2", role: "user", content: "Add categories. Ask me first.", createdAt: "2026-11-29T10:55:01.845Z", finishReason: null },
      { id: "a1", role: "assistant", content: "The to-do list is built as a single page.", createdAt: "2026-11-29T10:52:41.524Z", finishReason: "stop", parts: [] },
      { id: "u1", role: "user", content: "A one-page to-do list.", createdAt: "2026-11-29T10:52:41.523Z", finishReason: null },
    ].filter(Boolean),
  };
  const wrap = (data: unknown) => ({ success: true, data, message: "ok" });
  const tools: Tools = {
    "chats.list": () => wrap({ chats: state.chats, cursor: null }),
    "messages.list": () => wrap({ messages: state.messages, cursor: null }),
    "messages.sendAsync": (a) => wrap({ messageId: "a9", chat: a.chatId }),
    "messages.resolveAsync": () => wrap({ messageId: "a10" }),
    "chats.createAsync": () => wrap({ chatId: "c2", messageId: "a11" }),
  };
  return { state, tools };
}
const questions = {
  id: "a2", role: "assistant", content: "", createdAt: "2026-11-29T10:55:01.846Z", finishReason: "tool-calls",
  parts: [{ type: "agent-action", name: "ask_user_questions", data: { questions: [{ id: "q-0", question: "How should categories look?", multiSelect: false,
    options: [{ id: "o0", label: "Filter tabs (Recommended)" }, { id: "o1", label: "Grouped sections" }] }] } }],
};

test("v0: a chat is a thread; a finished turn's reply is read", async (t) => {
  const { tools } = v0(null);
  const { adapter } = await harness(t, "v0", tools, { sse: true });
  const [item] = await adapter.list();
  assert.equal(item!.title, "10and2 spike to-do");
  assert.equal(item!.group, "v0");
  // The newest message is the user's, with no answer yet: v0 hasn't started it.
  assert.equal(item!.status, "running");
  assert.equal((await adapter.report("c1")).text, "The to-do list is built as a single page.");
  assert.deepEqual(adapter.places().map((p) => p.name), ["v0"]);
});

test("v0: its question comes with its options; a tap on one answers it with that label", async (t) => {
  const { tools } = v0(questions);
  const { adapter, fake } = await harness(t, "v0", tools);
  const [item] = await adapter.list();
  assert.equal(item!.status, "waiting");
  assert.equal(item!.questionKind, "input");
  const report = await adapter.report("c1");
  assert.deepEqual(report.choices, ["Filter tabs (Recommended)", "Grouped sections"]);
  assert.equal(report.question, "v0 asks: How should categories look? (Filter tabs (Recommended), Grouped sections)");
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: "c1", message: "Filter tabs (Recommended)", questionId: "a2" }, "k1"), { ok: true });
  assert.deepEqual(fake.calls.find((c) => c.name === "messages.resolveAsync")?.args, { chatId: "c1", task: { type: "answered-questions",
    answers: [{ questionId: "q-0", questionText: "How should categories look?", selectedLabels: ["Filter tabs (Recommended)"] }] } });
  assert.deepEqual(answerTo({ id: "q", question: "?", options: ["Filter tabs (Recommended)", "Grouped sections"], multiSelect: false }, "grouped sections, I think"),
    { questionId: "q", questionText: "?", selectedLabels: ["Grouped sections"] });
  assert.deepEqual(answerTo({ id: "q", question: "?", options: ["A", "B"], multiSelect: false }, "neither, use colours"),
    { questionId: "q", questionText: "?", selectedLabels: [], customText: "neither, use colours" });
});

test("v0: a plan goes ahead on a yes, and other words ask for changes", async (t) => {
  const plan = { ...questions, parts: [{ type: "agent-action", name: "exit_plan_mode", data: { plan: "# Plan", summary: "- Add four fixed categories." } }] };
  const { tools } = v0(plan);
  const { adapter, fake } = await harness(t, "v0", tools);
  assert.equal((await adapter.report("c1")).question, "v0 has a plan ready and asks whether to go ahead with it: - Add four fixed categories.");
  await adapter.execute({ kind: "follow_up", itemId: "c1", message: "Sounds good" }, "k1");
  await adapter.execute({ kind: "follow_up", itemId: "c1", message: "Make it five categories" }, "k2");
  const tasks = fake.calls.filter((c) => c.name === "messages.resolveAsync").map((c) => c.args.task);
  assert.deepEqual(tasks, [{ type: "plan-exit-response", status: "approved", content: "Sounds good" }, { type: "plan-exit-response", status: "request-changes", content: "Make it five categories" }]);
});

test("v0: a permission is answered only in v0, and a follow-up while it works is refused", async (t) => {
  const permission = { ...questions, parts: [{ type: "tool-call", suggestedPermissions: [{ type: "ALLOW_DYNAMIC_TOOL_STRICT" }] }] };
  for (const [last, why] of [[permission, /answered in v0/], [{ ...questions, finishReason: null, parts: [] }, /still working/]] as const) {
    const { tools } = v0(last);
    const { adapter, fake } = await harness(t, "v0", tools);
    const r = await adapter.execute({ kind: "follow_up", itemId: "c1", message: "Go on" }, "k");
    assert.equal(r.ok, false);
    assert.match(r.ok === false ? r.error : "", why);
    assert.equal(fake.calls.some((c) => c.name.startsWith("messages.send") || c.name.startsWith("messages.resolve")), false);
  }
});

test("v0: new work is a private chat, titled as the brain titled it", async (t) => {
  const { tools } = v0(null);
  const { adapter, fake } = await harness(t, "v0", tools);
  assert.deepEqual(await adapter.execute({ kind: "start_work", placeId: "v0", title: "Recipe box", message: "A recipe box.", profile: build }, "s"), { ok: true, itemId: "c2" });
  assert.deepEqual(fake.calls.find((c) => c.name === "chats.createAsync")?.args, { message: "A recipe box.", privacy: "private", title: "Recipe box" });
});

test("signed out, a builder's threads stay as last read and each action says how to sign in again", async (t) => {
  const { tools } = v0({ id: "a3", role: "assistant", content: "Done.", createdAt: "2026-11-29T11:00:00.000Z", finishReason: "stop", parts: [] });
  const { adapter, fake } = await harness(t, "v0", tools);
  fake.expireAll(); fake.refuseRefresh();
  await adapter.poll();
  assert.equal(adapter.connected(), false);
  assert.equal((await adapter.list()).length, 1);
  const r = await adapter.execute({ kind: "follow_up", itemId: "c1", message: "More." }, "k");
  assert.match(r.ok === false ? r.error : "", /signed out of v0\. Run 10and2 v0 login/);
});

test("a builder thread older than the 14-day visibility window is left out until it moves", async (t) => {
  const { tools } = lovable();
  const { adapter } = await harness(t, "lovable", tools, { now: () => NOW + 15 * 86_400_000 });
  assert.deepEqual(await adapter.list(), []);
});

test("a thread's report and replies asked for at once are one read of the builder", async (t) => {
  let now = NOW, reads = 0;
  const at = new Date(NOW - 60_000).toISOString();
  const reply = { runId: "r", messageId: "m", at, text: "Done.", prompt: null };
  const builder = {
    agent: "lovable", name: "Lovable", places: async () => [{ id: "p", name: "P" }], threads: async () => [{ id: "t", title: "T", place: "p", createdAt: at, updatedAt: at }],
    read: async () => { reads++; await new Promise((r) => setTimeout(r, 5)); return { status: "completed", replies: [reply], progress: null, ask: null, first: null }; }, followUpRefusal: () => null,
  } as any;
  const dir = mkdtempSync(join(tmpdir(), "10and2-once-"));
  const adapter = new BuilderAdapter({ policy: policyFor("lovable"), builder, db: join(dir, "b.db"), log: () => {}, now: () => now, busyMs: 3_600_000, idleMs: 3_600_000 });
  t.after(async () => { await adapter.close(); removeDir(dir); });
  await adapter.start();
  for (const _ of [1, 2]) {
    now += 60_000; reads = 0;
    const [report, replies] = await Promise.all([adapter.report("t"), adapter.replies("t")]);
    assert.deepEqual([report.reply?.messageId, replies[0]?.messageId, reads], ["m", "m", 1]);
  }
});

/** `n` finished turns of each builder, newest first, as its server lists them. */
const turns = {
  lovable: (n: number) => {
    const { tools, state } = lovable();
    const at = (k: number) => new Date(NOW - (n - k) * 600_000).toISOString().replace(".000", "");
    state.messages = Array.from({ length: n }, (_, i) => n - i).flatMap((k) => [
      { message_id: `a${k}`, role: "assistant", status: "completed", created_at: at(k), content: `Reply ${k}.` },
      { message_id: `u${k}`, role: "user", status: "accepted", created_at: at(k), content: `Ask ${k}` },
    ]);
    for (let k = 1; k <= n; k++) state.turns.set(`u${k}`, { status: "completed", completion_reason: "finished", message_id: `a${k}` });
    return { tools, id: "p1", rows: () => state.messages, noTime: (m: any) => { delete m.created_at; } };
  },
  v0: (n: number) => {
    const { tools, state } = v0(null);
    const at = (k: number) => new Date(NOW - (n - k) * 600_000).toISOString();
    state.messages = Array.from({ length: n }, (_, i) => n - i).flatMap((k) => [
      { id: `a${k}`, role: "assistant", content: `Reply ${k}.`, createdAt: at(k), finishReason: "stop", parts: [] },
      { id: `u${k}`, role: "user", content: `Ask ${k}`, createdAt: at(k), finishReason: null },
    ]);
    return { tools, id: "c1", rows: () => state.messages, noTime: (m: any) => { delete m.createdAt; } };
  },
};
for (const agent of ["lovable", "v0"] as const) {
  test(`${agent}: a report counts the replies before its latest with the very times the replies have, through edits`, async (t) => {
    for (const [n, counted] of [[1, 0], [3, 2], [7, 6], [12, 9]] as const) {
      let now = NOW;
      const b = turns[agent](n), { adapter } = await harness(t, agent, b.tools, { now: () => now });
      const local = new Local([{ prefix: agent, adapter }], policyFor(agent)), id = `${agent}:${b.id}`;
      const both = async () => {
        now += 60_000;
        const [report, replies] = await Promise.all([local.report(id), local.replies(id)]);
        assert.equal(report.reply?.messageId, replies[0]!.messageId);
        assert.deepEqual(report.earlier, replies.slice(1, 10).map((r) => r.at));
        return { report, replies };
      };
      const { report, replies } = await both();
      assert.deepEqual([replies.length, report.earlier!.length], [n, counted]);
      assert.equal(unheardCount(report.reply!, report.earlier!, undefined, null), counted + 1, "what Home counts");
      // Edited in the builder: a reply rewritten in place, then the newest turn taken back.
      b.rows()[0]!.content = "Rewritten.";
      assert.equal((await both()).replies[0]!.text, "Rewritten.");
      if (n === 1) continue;
      b.rows().splice(0, 2);
      assert.equal((await both()).replies.length, n - 1);
    }
  });

  test(`${agent}: a report from an older reading, or of a reply with no time, counts nothing the replies might lack`, async (t) => {
    let now = NOW;
    const b = turns[agent](3), { adapter, builder } = await harness(t, agent, b.tools, { now: () => now });
    assert.equal((await adapter.report(b.id)).earlier?.length, 2);
    const read = builder.read.bind(builder);
    builder.read = async () => { throw new Error("offline"); };
    now += 60_000;
    const old = await adapter.report(b.id);
    assert.equal(old.text, "Reply 3.");
    assert.equal("earlier" in old, false);
    assert.equal((await adapter.replies(b.id)).length, 3);
    builder.read = read;
    assert.equal((await adapter.report(b.id)).earlier?.length, 2, "again once it can be read");
    b.noTime(b.rows()[2]);
    now += 60_000;
    assert.deepEqual((await adapter.report(b.id)).earlier, [(await adapter.replies(b.id))[2]!.at]);
  });
  test(`${agent}: every reply a report counts is in the answer to the replies, whatever was asked for`, async (t) => {
    const b = turns[agent](10);
    for (const m of b.rows() as any[]) if (m.role === "user") m.content = "x".repeat(250 << 10);
    const { adapter } = await harness(t, agent, b.tools), report = await adapter.report(b.id), given = capReplies(await adapter.replies(b.id));
    assert.deepEqual(given.slice(1).map((r) => r.at), report.earlier);
    assert.equal(given.length, 10);
    assert.ok(given[0]!.prompt!.startsWith("xxx"));
  });
}
