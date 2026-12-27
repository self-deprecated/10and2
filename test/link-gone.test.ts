// A link that goes without closing (docs/launch/connector.md, "A link that has gone"): noticed early when the brain
// answers elsewhere. When it's kept is link-kept.test.ts: together they take over 2 minutes on a slow Windows computer,
// and Node 22 gives a file no more. Apart from link.test.ts, whose links closed while dialling leave Bun's own handshake
// timers to throw in whatever runs there 10 s later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { agentProxy, answers } from "../src/net.ts";
import { AT, settled, token, until, waitForIo, wire } from "./fake-wire.ts";

test("a reply on a link that died without closing reaches the brain once, over a new link, within 15 seconds", async (t) => {
  let before = 0;
  const w = await wire(t, { me: () => { before = w.asked.health; } });
  await settled(w);
  w.die();
  w.finish(AT);
  await w.pass(7000);
  assert.deepEqual([w.asked.dials, w.socket()?.readyState], [1, WebSocket.OPEN], "TCP may still be waiting to try again");
  await w.pass(8000);
  await until(() => w.told.length > 0);
  assert.deepEqual(w.told, [AT]);
  assert.ok(before >= 10, "ten answers in a row before the brain itself is asked");
  assert.deepEqual([w.asked.me, w.asked.dials, w.asked.pings], [1, 2, 2]);
  assert.equal(w.remote.connected(), true);
});

test("a link that died while nothing happened is replaced after its next ping", async (t) => {
  const w = await wire(t);
  await settled(w);
  w.die();
  await w.pass(28_000);
  assert.equal(w.asked.health, 0, "nothing was sent, so nothing is asked");
  // Its last answered ping went at 30 s and the next at 60: the network may have been away all that time.
  await w.pass(35_000);
  assert.equal(w.asked.dials, 1);
  await w.pass(9000);
  assert.equal(w.asked.dials, 2, "at 120 s without this");
});

test("the wait counts from the last answered ping, not from what was last sent or heard", async (t) => {
  const w = await wire(t);
  await settled(w);
  await w.pass(15_000);
  // Heard from 46 s in. But what the brain sent since that ping, or this did, may have been lost and tried again for that long.
  w.finish(AT);
  await until(() => w.told.length === 1);
  await w.pass(500);
  w.die();
  w.finish("2026-12-26T12:01:00.000Z");
  // The network is good from 18 s after the ping, so 41 s after it at the soonest: 24 s from now.
  await w.pass(22_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
  await w.pass(7000);
  assert.deepEqual([w.asked.me, w.asked.dials], [1, 2]);
});

test("a link that answers costs nothing more: no question elsewhere, no ping but the 30-second one", async (t) => {
  const w = await wire(t);
  await settled(w);
  for (let i = 0; i < 10; i++) { w.finish(`2026-12-26T12:00:0${i}.000Z`); await until(() => w.told.length === i + 1); await w.pass(6000); }
  assert.deepEqual(w.asked, { health: 0, me: 0, dials: 1, pings: 3 });
});

test("where the socket doesn't say what has arrived, a whole message is what counts", async (t) => {
  const w = await wire(t);
  await settled(w);
  Object.defineProperty((w.socket() as any)._socket, "bytesRead", { get: () => undefined, set: () => {} });
  w.finish(AT);
  await until(() => w.told.length === 1);
  await w.pass(6000);
  assert.equal(w.asked.health, 0);
  w.die();
  w.finish("2026-12-26T12:01:00.000Z");
  await w.pass(25_000);
  assert.equal(w.asked.dials, 2);
});

test("on a link where a ping once took long to be answered, TCP may wait that long at first, so this does too", async (t) => {
  const w = await wire(t);
  await settled(w);
  await w.pass(28_000);
  // The ping at 60 s is answered at 72.
  w.way().held = [];
  await w.pass(13_000);
  const way = w.way(), held = Buffer.concat(way.held!);
  way.held = null; way.socket.write(held);
  await new Promise((r) => waitForIo(r, 50));
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
  w.die();
  w.finish(AT);
  // Good again since some 13 s after that ping: 32 s after it by the rule alone, and 15 more for the 12 it took.
  await w.pass(26_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
  await w.pass(14_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [1, 2]);
});

test("a network that was away is waited for as long again, from when it came back", async (t) => {
  // No answer for the first 15 s or so.
  const w = await wire(t, { health: (n) => { if (n <= 4) return 503; } });
  await settled(w);
  w.die();
  w.finish(AT);
  await w.pass(33_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
  await w.pass(10_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [1, 2]);
});

test("a few slow answers don't count once quicker ones come: the network was still bad", async (t) => {
  const w = await wire(t, { health: (n, c) => { if (n <= 6) c.skip(600); } });
  await settled(w);
  w.die();
  w.finish(AT);
  // The slow ones took 3.6 s of their own. Good since some 9 s after the ping, it's 22 s after it at the soonest.
  await w.pass(12_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
  await w.pass(10_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [1, 2]);
});

for (const clock of ["one that stops in sleep", "one that doesn't"] as const) test(`a computer that slept meanwhile starts over, by ${clock}`, async (t) => {
  const w = await wire(t);
  await settled(w);
  w.die();
  w.finish(AT);
  await w.pass(4000);
  // Asleep for 20 s: the brain's side went on trying, further and further apart.
  if (clock === "one that doesn't") w.skip(20_000); else t.mock.timers.setTime(Date.now() + 20_000);
  await w.pass(20_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [0, 1]);
});

test("the questions go through the proxy the link goes through", { skip: (!agentProxy() || "bun" in process.versions) && "Node's http.Agent proxyEnv isn't supported on this runtime" }, async (t) => {
  const seen: string[] = [];
  const proxy = createServer((req, res) => { seen.push(req.url!); res.writeHead(200).end('{"ok":true}'); });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const was = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  t.after(async () => { if (was === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = was; proxy.closeAllConnections(); await new Promise<void>((r) => proxy.close(() => r())); });
  assert.equal(typeof await answers("ws://brain.invalid/connector", "/health", null, 5000), "number");
  assert.deepEqual(seen, ["http://brain.invalid/health"]);
});

test("only 10 & 2's own answer counts as one: not a sign-in page, a refusal, a \"slow down\" or silence", async (t) => {
  let answer: [number, string] | null = null, asked = "";
  const server = createServer((req, res) => { asked = `${req.url} ${req.headers.authorization}`; if (answer) res.writeHead(answer[0]).end(answer[1]); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/connector`;
  const said = async (path: "/health" | "/connector/me", status: number, body: string) => { answer = [status, body]; return typeof await answers(url, path, path === "/health" ? null : token, 5000) === "number"; };
  assert.equal(await said("/connector/me", 200, '{"email":null,"machine":"Quartz"}'), true);
  assert.equal(asked, `/connector/me Bearer ${token}`);
  assert.equal(await said("/connector/me", 404, '{"error":"not found"}'), true, "a brain of your own");
  for (const body of ['{"ok":true,"env":"prd"}', '{"ok":false,"machines":[]}', '{"ready":true}']) assert.equal(await said("/health", 200, body), true, body);
  assert.equal(asked, "/health undefined", "no credential where none is asked for");
  const others: [number, string][] = [[200, "<html>Sign in to Wi-Fi</html>"], [200, "null"], [401, '{"code":"sign_in"}'], [403, "{}"], [404, "<html>"], [404, '{"message":"no such page"}'], [404, '{"error":"no such brain"}'], [429, '{"code":"slow_down"}'], [503, '{"error":"not found"}'], [503, '{"ok":true}'], [302, ""]];
  for (const path of ["/health", "/connector/me"] as const) for (const [status, body] of others) assert.equal(await said(path, status, body), false, `${path} ${status} ${body}`);
  assert.equal(await said("/health", 200, '{"status":"up"}'), false, "somebody else's health");
  answer = null;
  assert.equal(await answers(url, "/health", null, 50), null);
  assert.equal(await answers("ws://127.0.0.1:1/connector", "/health", null, 5000), null);
});
