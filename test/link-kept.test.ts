// A silent link that may only be slow is kept for its 75 seconds (docs/launch/connector.md, "A link that has gone"). When
// one is given up early is link-gone.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { AT, settled, until, waitForIo, wire } from "./fake-wire.ts";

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
