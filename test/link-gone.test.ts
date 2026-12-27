// A link that goes without closing (docs/launch/connector.md, "A link that has gone"): noticed early when the brain
// answers elsewhere, and kept for its 75 seconds whenever it may only be slow. Apart from link.test.ts, whose links
// closed while dialling leave Bun's own handshake timers to throw in whatever runs there 10 s later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http, { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tcpConnect, createServer as tcpServer, type AddressInfo, type Socket } from "node:net";
import { WebSocket } from "ws";
import { attachConnectors, RemoteAdapter } from "../brain/src/connectors.ts";
import { Local } from "../src/local.ts";
import { Ledger } from "../src/ledger.ts";
import { PING, PONG } from "../src/protocol.ts";
import { Link } from "../src/link.ts";
import { agentProxy, answers } from "../src/net.ts";
import { parsePolicy } from "../src/policy.ts";
import { FakeAdapter, item } from "./fakes.ts";

const token = "test-device-token";
const hash = createHash("sha256").update(token).digest("hex");
const log = () => {};
// Sockets still run in real time: only the connector's timers are on the test's clock.
const waitForIo = setTimeout;
async function until(test: () => boolean, ms = 10_000) {
  for (let left = ms; !test(); left -= 5) {
    if (left <= 0) throw new Error("condition didn't become true");
    await new Promise((r) => waitForIo(r, 5));
  }
}

type Asked = (n: number, w: { skip(ms: number): void; run(ms: number): void }) => number | void;
/**
 * The connector and a brain of your own with a wire between them that can go dead without closing, and a clock the test
 * moves: `pass(ms)` runs the connector's timers a quarter of a second at a time. The clock stands still until each step
 * has had its answers, so a busy machine changes nothing. `health` and `me` see each question, and may give its status.
 */
async function wire(t: any, opts: { rows?: number; health?: Asked; me?: Asked } = {}) {
  const fake = new FakeAdapter(Array.from({ length: opts.rows ?? 1 }, (_, i) => item(i ? `t${i}` : "a", { title: `A thread about something ${i}` })));
  const remote = new RemoteAdapter("lattice", { timeoutMs: 600_000 });
  /** Questions to the address and to the brain, dials, and pings, as the connector sent them. */
  const asked = { health: 0, me: 0, dials: 0, pings: 0 };
  let now = performance.now(), open = 0;
  const clock = { skip: (ms: number) => { now += ms; }, run: (ms: number) => { now += ms; t.mock.timers.tick(ms); } };
  const server = createServer((req, res) => {
    const about = req.url === "/health" ? "health" : "me", health = about === "health";
    asked[about]++;
    // Only the brain is shown the credential.
    const status = health === !!req.headers.authorization ? 401 : opts[about]?.(asked[about], clock);
    res.writeHead(status ?? (health ? 200 : 404), { "content-type": "application/json" }).end(health ? '{"ok":true}' : '{"error":"not found"}');
  });
  const endpoint = attachConnectors(server, [{ name: "lattice", tokenSha256: hash, local: true, adapter: remote }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  /** `dead`: nothing passes. `held`: what the brain says is kept back. */
  type Way = { dead: boolean; held: Buffer[] | null; socket: Socket };
  const ways: Way[] = [];
  const quiet = () => !ways.at(-1)!.dead && !ways.at(-1)!.held;
  const proxy = tcpServer((socket) => {
    const way: Way = { dead: false, held: null, socket }, up = tcpConnect((server.address() as AddressInfo).port, "127.0.0.1");
    socket.once("data", (d) => { if (String(d).startsWith("GET /connector HTTP")) { asked.dials++; ways.push(way); } });
    socket.on("data", (d) => { if (!way.dead) up.write(d); });
    up.on("data", (d) => { if (way.held) way.held.push(Buffer.from(d)); else if (!way.dead) socket.write(d); });
    for (const [a, b] of [[socket, up], [up, socket]]) { a.on("error", () => {}); a.on("close", () => { if (!way.dead) b.destroy(); }); }
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/connector`;
  const dir = mkdtempSync(join(tmpdir(), "connector-dead-"));
  const ledger = new Ledger(dir);
  const link = new Link({ url, token, ledger, log, onFatal: () => {}, adapter: new Local([{ prefix: "", adapter: fake, retrySafe: true }], parsePolicy(JSON.stringify({ brain: url, projects: "*" }))) });
  const socket = () => (link as any).ws as WebSocket | null;
  const told: string[] = [];
  remote.watch(async (ids) => { const at = (await remote.list())[0]!.lastRunAt; if (ids.includes("a") && at && at !== told.at(-1)) told.push(at); });
  // Counted where the connector asks, not where the question arrives: until then the clock mustn't move either.
  const get = http.get, send = WebSocket.prototype.send;
  t.mock.method(http, "get", (...a: any[]) => { open++; const req = (get as any)(...a); req.once("close", () => open--); return req; });
  let owed = 0;
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...a: any[]) {
    if (a[0] === PING) { asked.pings++; if (quiet()) owed++; this.once("message", (d) => { if (String(d) === PONG) owed = 0; }); }
    return (send as any).apply(this, a);
  });
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  link.start();
  await until(() => remote.connected());
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    // Every socket's close is heard on this test's clock: one heard later would clear a timer of the next test's.
    const ws = socket();
    link.close(); ws?.terminate(); endpoint.close(); proxy.close(); server.closeAllConnections();
    await until(() => !ws || ws.readyState === WebSocket.CLOSED);
    await new Promise((r) => waitForIo(r, 20));
    t.mock.timers.reset(); t.mock.restoreAll(); await remote.close(); await ledger.close(); rmSync(dir, { recursive: true, force: true });
  };
  t.after(end);
  return {
    fake, asked, told, remote, socket, end, skip: clock.skip, way: () => ways.at(-1)!, die: () => { ways.at(-1)!.dead = true; owed = 0; },
    finish: (at: string) => { Object.assign(fake.items[0]!, { lastRunAt: at, updatedAt: at }); fake.emit(["a"]); },
    pass: async (ms: number) => {
      for (let left = ms; left > 0; left -= 250) {
        clock.run(250);
        await new Promise((r) => waitForIo(r, 4));
        await until(() => open === 0 && socket()?.readyState !== WebSocket.CONNECTING);
        // A new link has its handshake, and a live one its pong, before time goes on.
        await until(() => !socket() || !quiet() || (remote.connected() && !owed));
      }
    },
  };
}
const AT = "2026-12-26T12:00:00.000Z";
/** The link's first ping goes 30 s after it opened: every test's clock starts just after one was answered. */
const settled = async (w: Awaited<ReturnType<typeof wire>>) => { await w.pass(31_000); assert.deepEqual(w.asked, { health: 0, me: 0, dials: 1, pings: 1 }); };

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

/** Networks and brains on which a silent link may be alive: kept for its 75 seconds, and asked about 45 times and once at most. */
const doubtful: [string, Parameters<typeof wire>[1], { health: number; me: number }][] = [
  ["new connections are uneven, as on a network losing packets", { health: (n, w) => { if (n % 3 === 0) w.skip(300); } }, { health: 45, me: 0 }],
  ["new connections are evenly slow", { health: (_n, w) => w.run(3000) }, { health: 7, me: 0 }],
  ["one new connection in four gets no answer", { health: (n) => { if (n % 4 === 0) return 503; } }, { health: 45, me: 0 }],
  ["the address answers only errors", { health: () => 503 }, { health: 10, me: 0 }],
  ["the brain itself doesn't answer, as when it's waking", { me: () => 503 }, { health: 11, me: 1 }],
];
for (const [when, opts, most] of doubtful) test(`a silent link keeps its 75 seconds while ${when}`, async (t) => {
  const w = await wire(t, opts);
  await settled(w);
  w.die();
  w.finish(AT);
  while (w.asked.pings < 4) { await w.pass(250); assert.equal(w.asked.dials, 1); } // its pings at 60 and 90 s, and the extra one
  assert.deepEqual({ health: w.asked.health, me: w.asked.me }, most);
  await w.pass(32_000);
  assert.equal(w.asked.dials, 2, "then at the first ping after 75 s, as ever");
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

test("a big answer sent into the silence may only be slow", async (t) => {
  const w = await wire(t);
  let give: ((_: any) => void) | null = null;
  w.fake.report = () => new Promise((r) => { give = r; });
  await settled(w);
  void w.remote.report("a").catch(() => {});
  await until(() => !!give);
  w.die();
  w.finish(AT);
  await w.pass(2000);
  give!({ text: "x".repeat(40_000), question: null });
  await w.pass(26_000);
  assert.deepEqual([w.asked.me, w.asked.dials], [1, 1]);
});

test("a pong answers for what was sent before its ping, and for nothing after it", async (t) => {
  const big = { text: "x".repeat(40_000), question: null };
  const start = async () => {
    const w = await wire(t);
    let give: (() => void) | null = null;
    w.fake.report = () => new Promise((r) => { give = () => r(big); });
    await w.pass(29_000);
    void w.remote.report("a").catch(() => {});
    await until(() => !!give);
    await w.pass(500);
    return { w, give: () => give!() };
  };
  const speak = async (w: Awaited<ReturnType<typeof wire>>) => { const way = w.way(), held = Buffer.concat(way.held!); way.held = null; way.socket.write(held); await new Promise((r) => waitForIo(r, 50)); };
  const gone = async (w: Awaited<ReturnType<typeof wire>>) => { w.die(); w.finish(AT); await w.pass(20_000); return w.asked.dials === 2; };
  const before = await start();
  before.give();
  await before.w.pass(1500);
  assert.equal(await gone(before.w), true, "it had arrived");
  await before.w.end();
  const after = await start();
  after.w.way().held = [];
  await after.w.pass(750);
  assert.equal(after.w.asked.pings, 1);
  after.give();
  await after.w.pass(250);
  await speak(after.w);
  assert.equal(await gone(after.w), false, "it may still be on its way");
  assert.equal(after.w.asked.health, 0);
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

test("a big answer still on its way up isn't silence, and nothing is asked meanwhile", async (t) => {
  const w = await wire(t, { rows: 600 });
  // The first view went after no ping yet, so none has confirmed it.
  w.die();
  w.finish(AT);
  await w.pass(29_000);
  assert.deepEqual(w.asked, { health: 0, me: 0, dials: 1, pings: 0 });
});

test("a big message still on its way down isn't silence", async (t) => {
  const w = await wire(t);
  await settled(w);
  w.die();
  const { socket } = w.way(), read = () => (w.socket() as any)._socket.bytesRead as number;
  const part = async (b: Buffer) => { const want = read() + b.length; socket.write(b); await until(() => read() === want); };
  // A message of 100,000 characters, a hundred of them every second.
  await part(Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 1, 0x86, 0xa0]));
  w.finish(AT);
  for (let s = 0; s < 45; s++) { await part(Buffer.alloc(100, "a")); await w.pass(1000); }
  assert.deepEqual([w.asked.health, w.asked.dials], [0, 1]);
  // It stops: the next ping asks.
  await w.pass(28_000);
  assert.ok(w.asked.health > 0);
});

test("an answer that arrived while this computer was busy is read before the link is given up", { skip: "bun" in process.versions && "Bun runs setImmediate before it reads its sockets" }, async (t) => {
  const start = async () => { const w = await wire(t); await settled(w); w.way().held = []; w.finish(AT); return w; };
  let w = await start(), steps = 0;
  for (; w.asked.dials === 1 && w.socket()?.readyState === WebSocket.OPEN; steps++) await w.pass(250);
  // Again, to just before that step: then the brain's words arrive, and the connector's timer comes due before it reads them.
  await w.end();
  w = await start();
  await w.pass((steps - 1) * 250);
  assert.equal(w.asked.me, 1);
  const way = w.way(), held = Buffer.concat(way.held!);
  way.held = null; way.socket.write(held);
  for (const until = process.hrtime.bigint() + 50_000_000n; process.hrtime.bigint() < until;);
  await w.pass(5000);
  assert.equal(w.asked.dials, 1);
});

test("one link is given up early in ten minutes; another that dies waits the 75 seconds", async (t) => {
  const w = await wire(t);
  await settled(w);
  w.die(); w.finish(AT);
  await w.pass(15_000);
  assert.equal(w.asked.dials, 2);
  await w.pass(31_000);
  const { health } = w.asked;
  w.die(); w.finish("2026-12-26T12:01:00.000Z");
  await w.pass(50_000);
  assert.deepEqual([w.asked.dials, w.asked.health], [2, health]);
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
