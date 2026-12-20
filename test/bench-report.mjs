// node test/bench-report.mjs from connector/ on Node 24. Synthetic T3 history, no network or commands run.
// Compare the first report, a repeat, and a report after five more commands in the same run.
import assert from "node:assert/strict";
import { T3Adapter } from "../src/t3/adapter.ts";

const fixed = "2026-01-03T03:04:05.000Z";
const checks = ["npm test", "bun run check", "npm run typecheck", "go test ./...", "cargo test", "node --test test/*.test.ts", "pytest -q", "npm run lint"];
function example(i) {
  const item = { id: "item-" + i, ordinal: i + 1, status: "completed", runId: "current" };
  let input;
  if (i % 17 === 2) input = checks[Math.floor(i / 17) % checks.length];
  else if (i % 13 === 0) return { ...item, type: "file_change" };
  else if (i % 5 === 1) return { ...item, type: "reasoning" };
  else if (i % 7 === 2) input = "python3 - <<'PY'\n" + Array.from({ length: 8 }, (_, j) => `print('line ${j} in example ${i}')`).join("\n") + "\nPY";
  else input = `cd src && rg -n 'demo${i}' example.ts; sed -n '${i},${i + 35}p' example.ts; sed -n '${i + 1},${i + 36}p' example.ts`;
  return { ...item, type: "command_execution", input, exitCode: i % 119 === 2 ? 1 : 0 };
}

// Keep JSON decoding work constant as the run grows. Only the newest page comes with each report.
function projection(history) {
  const turnItems = history.slice(-75);
  const data = {
    turnItems, visibleTurnItems: turnItems.map((i) => i.id),
    runs: [{ id: "current", ordinal: 1, startedAt: fixed, status: "running" }],
    messages: [{ id: "m1", role: "user", runId: "current", text: "" },
      { id: "progress", role: "assistant", runId: "current", text: "Example update" }],
  };
  data.messages[0].text = "v".repeat(460_800 - Buffer.byteLength(JSON.stringify(data)));
  return JSON.stringify(data);
}

async function measure(n) {
  const history = Array.from({ length: n }, (_, i) => example(i));
  const adapter = new T3Adapter({ cli: [], label: "bench", log: () => {} });
  const thread = { id: "a", title: "Example", projectId: "p", status: "running", activeRunId: "current",
    latestRunId: "current", pendingBackgroundTasks: [], visibleItemCount: n, updatedAt: fixed };
  adapter.onShell({ kind: "snapshot", snapshot: { projects: [{ id: "p", title: "Example" }], threads: [thread] } });
  let pages = 0, json = projection(history);
  adapter.client = { close() {}, async request(tag) {
    assert.equal(tag, "orchestration.getThreadProjection");
    return JSON.parse(json);
  } };
  adapter.page = async (_, cursor) => {
    pages++;
    const end = cursor ? Number(cursor) : history.length, start = Math.max(0, end - 75);
    return { items: structuredClone(history.slice(start, end)), cursor: start ? String(start) : null };
  };
  const read = async () => {
    const start = performance.now();
    const result = await adapter.report("a");
    const ms = performance.now() - start;
    assert.equal(result.runningId, "current");
    assert.ok(result.running);
    return { ms, checks: result.running };
  };
  try {
    const first = await read();
    assert.equal(pages, Math.ceil(n / 75));
    for (let i = 0; i < 3; i++) await read();
    const repeated = [], growing = [];
    for (let i = 0; i < 10; i++) {
      const { ms, checks } = await read();
      assert.deepEqual(checks, first.checks);
      repeated.push(ms);
    }
    for (let i = 1; i <= 10; i++) {
      for (let j = 0; j < 5; j++) {
        const ordinal = history.length + 1;
        const failed = j === 4 && i % 3 === 0;
        history.push({ id: "extra-" + ordinal, ordinal, type: "command_execution", runId: "current", status: failed ? "failed" : "completed",
          input: j === 4 ? "npm test" : "rg example" + ordinal + " fixture.txt", exitCode: failed ? 1 : 0 });
      }
      json = projection(history);
      const { ms, checks } = await read();
      assert.equal(checks.tests.failed, (first.checks.tests?.failed ?? 0) + Math.floor(i / 3));
      growing.push(ms);
    }
    assert.equal(pages, Math.ceil(n / 75), "an overlapping projection needs no more history");
    const median = (a) => { a.sort((x, y) => x - y); return ((a[4] + a[5]) / 2).toFixed(3); };
    console.log(n, "items, first", first.ms.toFixed(3), "ms, repeat median", median(repeated), "ms, growing median", median(growing), "ms");
  } finally { await adapter.close(); }
}

for (const n of [75, 300, 1200, 3000]) await measure(n);
