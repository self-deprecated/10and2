// Used by bench-view.mjs --link. Local data only, with an empty schedule and signals database.
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { Link } from "../src/link.ts";
import { Ledger } from "../src/ledger.ts";
import { Signals } from "../src/signals.ts";
import { Schedules } from "../src/schedules.ts";
import { PING, PONG, MCP_VERSION, SUBPROTOCOL, WORK_URI } from "../src/protocol.ts";

async function within(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("loopback link timed out")), 15_000);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

// The fake brain runs on loopback. CPU includes both ends of the socket and parsing both envelopes.
export async function timeLink({ root, local, policy, t3, threads, count, projects, time, batch }) {
  const ledger = new Ledger(join(root, "state"));
  const signals = new Signals({ device: "bench", dbPath: join(root, "signals.db"), reach: () => "call" });
  const schedules = new Schedules({ ledger, local, policy, device: "bench", gate: () => link.fireable() });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => SUBPROTOCOL });
  await once(server, "listening");
  const steady = process.argv.includes("--steady");
  const link = new Link({ url: "ws://127.0.0.1:" + server.address().port, token: "synthetic", adapter: local,
    ledger, schedules, signals, ...(steady ? {} : { notifyMs: 0, stateMs: 60_000 }), onView: () => void local.privacy(),
    onFatal: () => assert.fail("connector link failed"), log: (msg) => console.log(msg) });
  const connected = once(server, "connection");
  try {
    link.start();
    const [ws] = await within(connected);
    let id = 0, rev, reply, notice, pings = 0;
    ws.on("message", (data) => {
      const raw = String(data);
      if (raw === PING) { pings++; return ws.send(PONG); }
      const frame = JSON.parse(raw);
      if (frame.method === "notifications/resources/updated") return notice?.resolve();
      if (frame.id === id) reply.resolve(frame);
    });
    const request = async (method, params = {}) => {
      reply = Promise.withResolvers();
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
      const frame = await within(reply.promise);
      assert.equal(frame.error, undefined);
      return frame.result;
    };
    const read = async () => {
      const uri = rev ? WORK_URI + "?since=" + rev : WORK_URI;
      const result = await request("resources/read", { uri });
      const value = JSON.parse(result.contents[0].text);
      assert.equal(value.full, !rev);
      assert.notEqual(value.rev, rev);
      rev = value.rev;
      return value;
    };
    await request("initialize", { protocolVersion: MCP_VERSION, capabilities: { experimental: { "tenandtwo/signals": true } }, clientInfo: { name: "bench", version: "1" } });
    const first = await read();
    assert.equal(first.items.length, count);
    assert.deepEqual(first.schedules, []);
    assert.equal(first.places.length, projects);
    const set = await request("tools/call", { name: "set_schedules", arguments: { seq: 1, schedules: [] }, _meta: { "tenandtwo/now": Date.now() } });
    assert.deepEqual(set.structuredContent.held, []);
    schedules.start();
    if (!steady) await time("linked idle delta", async () => {
      const delta = await read();
      assert.equal(delta.items.length, 0);
      assert.equal(delta.removed.length, 0);
    });
    const now = Date.now();
    const update = (seq) => {
      const thread = { ...threads[1], title: "Test change " + seq, updatedAt: new Date(now + seq).toISOString() };
      t3.onShell({ kind: "thread.updated", thread });
      return thread;
    };
    if (steady) {
      await steadyLink({ read, schedules, watch: (resolve) => { notice = { resolve }; }, update, pings: () => pings });
      return;
    }
    let seq = 0;
    if (batch) {
      await time(batch + (batch === 1 ? " edit" : " edits") + " + notice + read", async () => {
        notice = Promise.withResolvers();
        const updatedAt = new Date(now + ++seq).toISOString();
        const expected = [];
        for (let j = 0; j < batch; j++) {
          // A stride coprime to the fixture size visits distinct rows in a different order each time.
          const k = (seq * 251 + j * 401) % threads.length;
          const thread = { ...threads[k], title: "Update " + seq + " row " + j, updatedAt };
          t3.onShell({ kind: "thread.updated", thread });
          expected.push([k, thread.title]);
        }
        await within(notice.promise);
        const delta = await read();
        assert.equal(delta.items.length, batch);
        assert.equal(delta.removed.length, 0);
        expected.sort((a, b) => a[0] - b[0]);
        for (const [j, [k, title]] of expected.entries()) {
          assert.equal(delta.items[j].id, threads[k].id);
          assert.equal(delta.items[j].title, title);
          assert.equal(delta.items[j].updatedAt, updatedAt);
        }
      });
      const last = await read();
      assert.equal(last.items.length, 0);
      assert.equal(last.removed.length, 0);
      return;
    }
    await time("linked update + notice + read", async () => {
      notice = Promise.withResolvers();
      const thread = update(++seq);
      await within(notice.promise);
      const delta = await read();
      assert.equal(delta.items.length, 1);
      assert.equal(delta.items[0].title, thread.title);
      assert.equal(delta.places[1].activeAt, thread.updatedAt);
    });
  } finally {
    schedules.stop();
    link.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
    signals.close();
    await ledger.close();
  }
}

// Idle with the normal polls, pings and schedules, then ten updates a second for 30 seconds.
// Include the fake brain's CPU and the wait for the final update to reach it.
async function steadyLink({ read, schedules, watch, update, pings }) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cpu = process.threadCpuUsage ?? process.cpuUsage;
  const snapshot = schedules.view.bind(schedules);
  let polls = 0, frames = 0, latest = 0, updates = 0;
  const issued = [], delays = [];
  schedules.view = () => { polls++; return snapshot(); };
  for (let i = 0; i < 10; i++) await read();
  let pending = Promise.resolve(), failure;
  watch(() => {
    pending = pending.then(async () => {
      const delta = await read();
      frames++;
      assert.equal(delta.items.length, 1);
      assert.equal(delta.items[0].id, "thread-1");
      assert.equal(delta.removed.length, 0);
      assert.equal(delta.places[1].activeAt, delta.items[0].updatedAt);
      const next = Number(delta.items[0].title.split(" ").at(-1));
      assert.ok(next >= latest && next <= updates);
      // One delta can cover a burst. Count every edit up to that revision, including
      // the ones superseded while the brain was waiting for a notification.
      const received = performance.now();
      while (latest < next) delays.push(received - issued[latest++]);
    }).catch((e) => { failure = e; });
  });
  const settle = async () => {
    globalThis.gc?.();
    await wait(150);
  };
  const measure = async (label, run) => {
    polls = frames = 0;
    const pingCount = pings(), loop = performance.eventLoopUtilization();
    const start = performance.now(), before = cpu();
    await run();
    await pending;
    if (failure) throw failure;
    const { user, system } = cpu(before);
    const ms = (user + system) / 1000, elapsed = performance.now() - start;
    // Short wakeups may fall between Windows CPU accounting ticks. Active wall time
    // includes synchronous I/O and is reported separately from main-thread CPU.
    const { active } = performance.eventLoopUtilization(loop);
    console.log(label, "event loop active", active.toFixed(3), "ms, pings answered", pings() - pingCount);
    console.log(label, "CPU", ms.toFixed(3), "ms in", (elapsed / 1000).toFixed(2), "s,",
      (ms * 100 / elapsed).toFixed(4) + "% of a core,", polls, "snapshots,", frames, "deltas");
    // The edit burst is only one ping interval long. Timer drift can move that ping outside it.
    if (label === "idle") assert.ok(pings() > pingCount, "the loopback brain answered a keepalive");
  };
  const minutes = Number(process.argv.find((arg) => arg.startsWith("--idle-minutes="))?.slice("--idle-minutes=".length) ?? "1");
  assert.ok(Number.isSafeInteger(minutes) && minutes > 0, "use a positive integer for --idle-minutes");
  await settle();
  for (let minute = 1; minute <= minutes; minute++) {
    // Leave the socket and heap alone between samples, including any idle-time garbage collection.
    if (minutes > 1) console.log("Idle minute", minute);
    await measure("idle", () => wait(60_100));
    assert.equal(frames, 0);
    assert.ok(polls >= 1 && polls <= 3, "the 30-second fallback stayed active");
  }
  await settle();
  await measure("300 updates", async () => {
    const start = performance.now();
    while (updates < 300) {
      issued.push(performance.now());
      update(++updates);
      await wait(Math.max(0, start + updates * 100 - performance.now()));
      if (failure) throw failure;
    }
    const deadline = performance.now() + 6500;
    while (latest !== updates && !failure && performance.now() < deadline) await wait(50);
  });
  assert.equal(latest, updates, "the final update reached the brain");
  assert.equal(delays.length, updates);
  const last = delays.at(-1);
  delays.sort((a, b) => a - b);
  console.log("Edit to covering delta median", delays[149].toFixed(1), "p95", delays[284].toFixed(1), "last", last.toFixed(1), "ms");
}
