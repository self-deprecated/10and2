// A connector and a brain with a wire between them that can go dead without closing, on a clock the test moves: for
// link-gone.test.ts and link-kept.test.ts.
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
import { parsePolicy } from "../src/policy.ts";
import { FakeAdapter, item } from "./fakes.ts";

export const token = "test-device-token";
const hash = createHash("sha256").update(token).digest("hex");
const log = () => {};
// Sockets still run in real time: only the connector's timers are on the test's clock.
export const waitForIo = setTimeout;
export async function until(test: () => boolean, ms = 10_000) {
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
export async function wire(t: any, opts: { rows?: number; health?: Asked; me?: Asked } = {}) {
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
export const AT = "2026-12-26T12:00:00.000Z";
/** The link's first ping goes 30 s after it opened: every test's clock starts just after one was answered. */
export const settled = async (w: Awaited<ReturnType<typeof wire>>) => { await w.pass(31_000); assert.deepEqual(w.asked, { health: 0, me: 0, dials: 1, pings: 1 }); };
