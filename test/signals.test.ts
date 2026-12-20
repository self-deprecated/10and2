import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { callSignalsIpc, parseDurationMs, parseSignalArgs, Signals, SIGNAL_TTL_MS } from "../src/signals.ts";

// Windows can't listen on a file path, so there the socket is a named pipe.
const socketIn = (dir: string) => process.platform === "win32" ? `\\\\.\\pipe\\10and2-test-cli-${randomBytes(8).toString("hex")}` : join(dir, "cli.sock");

describe("connector CLI signals", () => {
  it("idle views don't take a write lock, but still see new rows and expire and prune them on time", () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const dbPath = join(dir, "signals.db");
    const start = Date.now();
    let now = start;
    const sigs = new Signals({ dbPath, device: "here", reach: () => "call", now: () => now });
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const insert = writer.prepare("INSERT INTO signals (id, device, owner_token, payload, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?)");
      for (const id of ["here", "there"]) {
        insert.run(id, id, "test", JSON.stringify({ id, state: "open", verb: "ask" }), start, start + 100);
      }
      assert.deepEqual(sigs.list(), [], "an uncommitted signal isn't visible");
      writer.exec("COMMIT");
      assert.deepEqual(sigs.list().map((s) => [s.id, s.state]), [["here", "open"]]);
      now += 100;
      assert.equal(sigs.list()[0]?.state, "expired");
      assert.equal(sigs.signalsRev, 1);
      now = start + SIGNAL_TTL_MS;
      assert.equal(sigs.list().length, 1);
      assert.equal(sigs.signalsRev, 1);
      now++;
      assert.deepEqual(sigs.list(), []);
      assert.equal(sigs.signalsRev, 2);
      assert.equal(writer.prepare("SELECT id FROM signals").get()?.id, "there");
      assert.deepEqual(sigs.list(), [], "only the other pairing has a row");
      insert.run("next", "here", "test", JSON.stringify({ id: "next", state: "open", verb: "ask" }), now, now + 100);
      assert.deepEqual(sigs.list().map((s) => s.id), ["next"], "a fresh insert is visible even after pruning to empty");
    } finally {
      writer.close();
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses repeatable --choice, space-separated flags, and rejects --thread", () => {
    const ok = parseSignalArgs(["Ship it?", "--choice", "Yes", "--choice=No", "--call", "--wait", "90s", "--json"]);
    assert.equal(ok.error, undefined);
    assert.deepEqual(ok.positionals, ["Ship it?"]);
    assert.deepEqual(ok.flags.get("choice"), ["Yes", "No"]);
    assert.deepEqual(ok.flags.get("wait"), ["90s"]);
    assert.equal(ok.flags.has("call"), true);

    const bad = parseSignalArgs(["Hello", "--thread", "t-1"]);
    assert.match(bad.error ?? "", /--thread is not supported/);
    assert.equal(parseDurationMs("90s"), 90_000);
    assert.equal(parseDurationMs("5m"), 300_000);
    assert.equal(parseDurationMs("2h"), 7_200_000);
    assert.equal(parseDurationMs("0s"), null);
  });

  it("handles blocking ask + out-of-hours ack without terminating the wait, then resolves by choiceIndex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const sockPath = socketIn(dir);
    const sigs = new Signals({
      dbPath: join(dir, "signals.db"),
      socketPath: sockPath,
      reach: () => "call",
      linked: () => true,
      brainSupported: () => true,
    });
    const secret = sigs.issueSessionSecret("t-api");
    await sigs.start();

    try {
      const pending = callSignalsIpc({
        op: "submit",
        verb: "ask",
        text: "Keep backfill?",
        choices: ["Keep backfill", "Drop it"],
        wantsCall: true,
        waitMs: 5_000,
        envThread: "t-api",
        envSecret: secret,
      }, { json: true, socketPath: sockPath });

      // Wait for signal to appear in list()
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const [created] = sigs.list();
      assert.ok(created);
      assert.equal(created.threadId, "t-api");
      assert.equal(sigs.signalsRev, 1);

      // Brain acknowledges downgrade (out of hours) — blocking ask MUST stay open!
      const ackR = sigs.ackSignal({
        id: created.id,
        status: "pending",
        channel: "notification",
        quiet: true,
        rang: false,
        downgraded: true,
        reason: "outside_hours",
        note: "Didn't ring: outside ringing hours.",
      });
      assert.equal(ackR.ok, true);

      // Brain delivers answer by choiceIndex (0 -> "Keep backfill")
      const ansR = await sigs.answerSignal({ id: created.id, questionId: created.id, answer: "ignored", choiceIndex: 0, by: "tap" });
      assert.equal(ansR.ok, true);

      const res = await pending;
      assert.equal(res.exitCode, 0);
      assert.equal(res.json?.answer, "Keep backfill");
      assert.equal(res.json?.reason, "outside_hours");
      assert.equal(res.json?.rang, false);

      // Duplicate answer is rejected as already answered
      const dup = await sigs.answerSignal({ id: created.id, questionId: created.id, answer: "Drop it", by: "tap" });
      assert.equal(dup.ok, false);
    } finally {
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 0 on downgraded done --call by default, and exits 6 only with --require-call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const sockPath = socketIn(dir);
    const sigs = new Signals({
      dbPath: join(dir, "signals.db"),
      socketPath: sockPath,
      reach: () => "call",
      linked: () => true,
      brainSupported: () => true,
    });
    await sigs.start();

    try {
      const p1 = callSignalsIpc({ op: "submit", verb: "done", text: "Deploy finished", wantsCall: true, source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const s1 = sigs.list()[0]!;
      sigs.ackSignal({ id: s1.id, status: "delivered", channel: "notification", quiet: true, rang: false, downgraded: true, reason: "outside_hours", note: "Outside hours" });
      const r1 = await p1;
      assert.equal(r1.exitCode, 0);
      assert.equal(r1.json?.reason, "outside_hours");
      assert.equal(r1.json?.downgraded, true);

      const p2 = callSignalsIpc({ op: "submit", verb: "done", text: "Deploy finished 2", wantsCall: true, requireCall: true, source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const s2 = sigs.list()[0]!;
      sigs.ackSignal({ id: s2.id, status: "delivered", channel: "notification", quiet: true, rang: false, downgraded: true, reason: "outside_hours", note: "Outside hours" });
      const r2 = await p2;
      assert.equal(r2.exitCode, 6);

      // `tell --call` is rejected with usage exit 64
      const badTell = await callSignalsIpc({ op: "submit", verb: "tell", text: "Milestone", wantsCall: true, source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      assert.equal(badTell.exitCode, 64);

      // Standalone script `--key` deduplicates retries using stable `source:<slug>` owner token
      const pk1 = callSignalsIpc({ op: "submit", verb: "tell", text: "Build green", key: "step-1", source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const sk1 = sigs.list()[0]!;
      sigs.ackSignal({ id: sk1.id, status: "delivered", channel: "notification", rang: false });
      const rk1 = await pk1;
      assert.equal(rk1.exitCode, 0);
      const rk2 = await callSignalsIpc({ op: "submit", verb: "tell", text: "Build green", key: "step-1", source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      assert.equal(rk2.exitCode, 0);
      assert.equal(rk2.json?.id, sk1.id);
      const rkConflict = await callSignalsIpc({ op: "submit", verb: "tell", text: "Build green", detail: "changed detail", key: "step-1", source: "nightly-deploy" }, { json: true, socketPath: sockPath });
      assert.equal(rkConflict.exitCode, 64);
    } finally {
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses hard secrets, redacted choices, invalid session secret, and key conflicts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const sockPath = socketIn(dir);
    const sigs = new Signals({
      dbPath: join(dir, "signals.db"),
      socketPath: sockPath,
      reach: () => "call",
      linked: () => true,
      brainSupported: () => true,
    });
    const secret = sigs.issueSessionSecret("t-1");
    await sigs.start();

    try {
      // Invalid session secret refused (never falls back to --source)
      const badSec = await callSignalsIpc({ op: "submit", verb: "tell", text: "hi", envThread: "t-1", envSecret: "wrong", source: "nightly" }, { json: true, socketPath: sockPath });
      assert.equal(badSec.exitCode, 5);

      // Private key block refused locally
      const fakePem = `${"-----"}BEGIN RSA PRIVATE KEY----- abc`;
      const priv = await callSignalsIpc({ op: "submit", verb: "tell", text: fakePem, envThread: "t-1", envSecret: secret }, { json: true, socketPath: sockPath });
      assert.equal(priv.exitCode, 5);

      // Redacted choice label refused locally
      const fakeKey = `${"sk-"}1234567890abcdef`;
      const redChoice = await callSignalsIpc({ op: "submit", verb: "ask", text: "Rotate key?", choices: [`Use ${fakeKey}`], envThread: "t-1", envSecret: secret }, { json: true, socketPath: sockPath });
      assert.equal(redChoice.exitCode, 5);

      // Legitimate engineering question containing the word "API key" is allowed!
      const pLegit = callSignalsIpc({ op: "submit", verb: "tell", text: "Rotate the API key now?", key: "k1", envThread: "t-1", envSecret: secret }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      sigs.ackSignal({ id: sigs.list()[0]!.id, status: "delivered", channel: "notification", rang: false });
      const rLegit = await pLegit;
      assert.equal(rLegit.exitCode, 0);

      // Reusing same key with different payload -> exit 64 conflict
      const conflict = await callSignalsIpc({ op: "submit", verb: "tell", text: "Different payload", key: "k1", envThread: "t-1", envSecret: secret }, { json: true, socketPath: sockPath });
      assert.equal(conflict.exitCode, 64);

      // Credential-shaped --key is rejected before persistence
      const badKey = await callSignalsIpc({ op: "submit", verb: "tell", text: "Hi", key: `key-${fakeKey}`, envThread: "t-1", envSecret: secret }, { json: true, socketPath: sockPath });
      assert.equal(badKey.exitCode, 5);
    } finally {
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("commits handed-off answer atomically only after thread delivery succeeds, and isolates revoked pairings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const sockPath = socketIn(dir);
    let failDelivery = true;
    const delivered: { threadId: string; answer: string }[] = [];
    const sigs = new Signals({
      dbPath: join(dir, "signals.db"),
      socketPath: sockPath,
      device: "dev-A",
      reach: () => "ask",
      linked: () => true,
      brainSupported: () => true,
      resolveThread: ({ envThread }) => envThread ? { threadId: envThread, steerable: true } : null,
      deliverToThread: async (threadId, _qId, answer) => {
        if (failDelivery) return { ok: false, error: "Temporary failure" };
        delivered.push({ threadId, answer });
        return { ok: true };
      },
    });
    const secret = sigs.issueSessionSecret("t-hand");
    await sigs.start();

    try {
      // Async ask on steerable thread (no live waiter -> goes to deliverToThread)
      const p = callSignalsIpc({ op: "submit", verb: "ask", text: "Ship now?", choices: ["Yes", "No"], async: true, envThread: "t-hand", envSecret: secret }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const ask = sigs.list()[0]!;
      sigs.ackSignal({ id: ask.id, status: "pending", channel: "notification", rang: false });
      const res = await p;
      assert.equal(res.exitCode, 0);

      // Failed delivery keeps signal open & retryable (never lost!)
      const rFail = await sigs.answerSignal({ id: ask.id, questionId: ask.id, answer: "Yes", choiceIndex: 0, by: "tap" });
      assert.equal(rFail.ok, false);
      assert.equal(sigs.list()[0]!.state, "open");

      // Retry succeeds and transitions atomically to "answered"
      failDelivery = false;
      const rOk = await sigs.answerSignal({ id: ask.id, questionId: ask.id, answer: "Yes", choiceIndex: 0, by: "tap" });
      assert.equal(rOk.ok, true);
      assert.deepEqual(delivered, [{ threadId: "t-hand", answer: "Yes" }]);
      assert.equal(sigs.list()[0]!.state, "answered");

      // Revoke clears this pairing's signals completely
      sigs.revoke();
      assert.equal(sigs.list().length, 0);
    } finally {
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates T3 --key retries without leaking or weakening the random t3 ownerToken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "10and2-sig-"));
    const sockPath = socketIn(dir);
    const sigs = new Signals({
      dbPath: join(dir, "signals.db"),
      socketPath: sockPath,
      device: "dev-T3",
      reach: () => "call",
      linked: () => true,
      brainSupported: () => true,
      resolveThread: ({ t3ThreadId }) => t3ThreadId ? { threadId: t3ThreadId, steerable: true } : null,
    });
    await sigs.start();

    try {
      const p1 = callSignalsIpc({ op: "submit", verb: "ask", text: "Deploy staging?", choices: ["Yes", "No"], async: true, key: "deploy-1", t3ThreadId: "thread-t3-abc" }, { json: true, socketPath: sockPath });
      for (let i = 0; i < 40 && sigs.list().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const created = sigs.list()[0]!;
      sigs.ackSignal({ id: created.id, status: "pending", channel: "notification", rang: false });
      const r1 = await p1;
      assert.equal(r1.exitCode, 0);
      assert.equal(r1.json?.id, created.id);
      assert.match(String(r1.json?.ownerToken ?? ""), /^t3:[0-9a-f]+$/);

      // Identical T3 retry with the same `--key` deduplicates to the exact same signal ID and does NOT leak ownerToken!
      const r2 = await callSignalsIpc({ op: "submit", verb: "ask", text: "Deploy staging?", choices: ["Yes", "No"], async: true, key: "deploy-1", t3ThreadId: "thread-t3-abc" }, { json: true, socketPath: sockPath });
      assert.equal(r2.exitCode, 0);
      assert.equal(r2.json?.id, created.id);
      assert.equal(sigs.list().length, 1);
      assert.equal(r2.json?.ownerToken, "");

      // Blocking T3 retry MUST NOT attach a waiter or steal the answer without proving original ownerToken!
      const stealWait = await callSignalsIpc({ op: "submit", verb: "ask", text: "Deploy staging?", choices: ["Yes", "No"], async: false, key: "deploy-1", t3ThreadId: "thread-t3-abc" }, { json: true, socketPath: sockPath });
      assert.equal(stealWait.exitCode, 5);
      assert.equal(stealWait.json?.answer, undefined);

      // Even after answered, another T3 caller knowing threadId + --key MUST NOT read the stored answer!
      await sigs.answerSignal({ id: created.id, questionId: created.id, answer: "Yes", choiceIndex: 0, by: "tap" });
      const stealAns = await callSignalsIpc({ op: "submit", verb: "ask", text: "Deploy staging?", choices: ["Yes", "No"], async: true, key: "deploy-1", t3ThreadId: "thread-t3-abc" }, { json: true, socketPath: sockPath });
      assert.equal(stealAns.exitCode, 0);
      assert.equal(stealAns.json?.answer, undefined);
      assert.equal(stealAns.json?.ownerToken, "");

      // Forged cancel using just t3ThreadId (without the real random ownerToken) is refused!
      const forged = await callSignalsIpc({ op: "cancel", id: created.id, ownerToken: "t3:thread-t3-abc" }, { json: true, socketPath: sockPath });
      assert.equal(forged.exitCode, 5);

      // Legacy pre-dedup_scope SQLite DB containing a `t3:<random>` row migrates to `thread:<id>` and deduplicates on retry!
      const legDir = mkdtempSync(join(tmpdir(), "10and2-sig-mig-"));
      const legDbPath = join(legDir, "signals.db");
      const legSock = socketIn(legDir);
      try {
        const rawDb = new DatabaseSync(legDbPath);
        // Intentionally omit `idx_signals_owner_key` to ensure migration adds columns BEFORE indexing them!
        rawDb.exec(`
          CREATE TABLE signals (
            id TEXT PRIMARY KEY,
            device TEXT NOT NULL DEFAULT 'default',
            owner_key TEXT,
            canon_hash TEXT,
            owner_token TEXT NOT NULL,
            payload TEXT NOT NULL,
            ack TEXT,
            answer TEXT,
            created_ms INTEGER NOT NULL,
            expires_ms INTEGER NOT NULL
          );
        `);
        const now = Date.now();
        const legPayload = JSON.stringify({
          id: "s-legacy-t3", verb: "done", threadId: "thread-leg", text: "Legacy done",
          wantsCall: false, steerable: true, state: "open",
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 3600_000).toISOString(),
        });
        const { createHash } = await import("node:crypto");
        const canonHash = createHash("sha256").update(JSON.stringify({ verb: "done", threadId: "thread-leg", source: null, text: "Legacy done", detail: null, choices: null, confirm: false, yours: null, held: null, docId: null, wantsCall: false })).digest("hex");
        rawDb.prepare("INSERT INTO signals (id, device, owner_key, canon_hash, owner_token, payload, ack, answer, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)").run(
          "s-legacy-t3", "dev-mig", "leg-key", canonHash, "t3:deadbeef1234", legPayload,
          JSON.stringify({ id: "s-legacy-t3", status: "delivered", channel: "notification", rang: false }),
          now, now + 3600_000,
        );
        rawDb.close();

        const migSigs = new Signals({
          dbPath: legDbPath,
          socketPath: legSock,
          device: "dev-mig",
          reach: () => "call",
          linked: () => true,
          brainSupported: () => true,
          resolveThread: ({ t3ThreadId }) => t3ThreadId ? { threadId: t3ThreadId, steerable: true } : null,
        });
        await migSigs.start();
        try {
          const retry = await callSignalsIpc({ op: "submit", verb: "done", text: "Legacy done", key: "leg-key", t3ThreadId: "thread-leg" }, { json: true, socketPath: legSock });
          assert.equal(retry.exitCode, 0);
          assert.equal(retry.json?.id, "s-legacy-t3");
          assert.equal(migSigs.list().length, 0); // Acked done isn't listed, and no duplicate was created!
        } finally {
          migSigs.close();
        }

        // Also test interrupted migration recovery: both columns present, but legacy (device, owner_token, owner_key) index still present!
        const checkDb = new DatabaseSync(legDbPath);
        checkDb.exec("DROP INDEX IF EXISTS idx_signals_owner_key");
        checkDb.exec("CREATE UNIQUE INDEX idx_signals_owner_key ON signals(device, owner_token, owner_key) WHERE owner_key IS NOT NULL");
        checkDb.close();
        const recSigs = new Signals({
          dbPath: legDbPath,
          socketPath: legSock,
          device: "dev-mig",
          reach: () => "call",
          linked: () => true,
          brainSupported: () => true,
          resolveThread: ({ t3ThreadId }) => t3ThreadId ? { threadId: t3ThreadId, steerable: true } : null,
        });
        recSigs.close();
        const verifyDb = new DatabaseSync(legDbPath);
        const idxCols = (verifyDb.prepare("PRAGMA index_info('idx_signals_owner_key')").all() as { name: string }[]).map((c) => c.name);
        verifyDb.close();
        assert.deepEqual(idxCols, ["device", "dedup_scope", "owner_key"]);
      } finally {
        rmSync(legDir, { recursive: true, force: true });
      }
    } finally {
      sigs.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
