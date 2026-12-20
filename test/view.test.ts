import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeRead, Sent, type View } from "../src/view.ts";
import { WORK_URI } from "../src/protocol.ts";
import { redactOutbound } from "../src/redact.ts";
import { item } from "./fakes.ts";
import { createHash } from "node:crypto";

const view = (items = [item("a"), item("b")], over: Partial<View> = {}): View => ({ items, places: [], connections: [{ prefix: "", name: "t3", connected: true }], refusals: {}, ceiling: "auto", ...over });

test("a read is a delta only since the last rev this link was given; anything else is the whole view", () => {
  const sent = new Sent();
  const first = sent.read(view(), null);
  assert.equal(first.full, true);
  assert.deepEqual(first.items.map((i) => i.id), ["a", "b"]);
  const delta = sent.read(view([{ ...item("a"), updatedAt: "2099-01-01T00:00:00Z" }, item("c")]), first.rev);
  assert.equal(delta.full, false);
  assert.deepEqual(delta.items.map((i) => i.id), ["a", "c"]);
  assert.deepEqual(delta.removed, ["b"]);
  // An older rev (the brain missed a read, or restored a stale one) gets the whole view.
  const again = sent.read(view(), first.rev);
  assert.equal(again.full, true);
  assert.deepEqual(again.removed, []);
  // Revs from another connector run never match.
  assert.equal(new Sent().read(view(), again.rev).full, true);
});

test("the brain is told to read when something it diffs on changed, not for updatedAt alone", () => {
  const sent = new Sent();
  assert.deepEqual(sent.changed(view()), { any: true, urgent: false }, "nothing read yet");
  sent.read(view(), null);
  assert.deepEqual(sent.changed(view()), { any: false, urgent: false });
  assert.equal(sent.changed(view([{ ...item("a"), updatedAt: "2099-01-01T00:00:00Z" }, item("b")])).any, false);
  assert.equal(sent.changed(view([{ ...item("a"), status: "running" }, item("b")])).any, true);
  assert.equal(sent.changed(view([item("a")])).any, true, "an item went");
  assert.equal(sent.changed(view(undefined, { refusals: { a: { follow_up: "busy" } } })).any, true);
  assert.equal(sent.changed(view(undefined, { ceiling: "full-access" })).any, true);
  assert.deepEqual(sent.changed(view([{ ...item("a"), pendingQuestion: true, questionId: "q" }, item("b")])), { any: true, urgent: true });
});

test("membership changes travel as quiet deltas unless the same thread also has news", () => {
  const sent = new Sent();
  const a = item("a");
  sent.read(view([a]), null);
  const group = { id: "g", name: "Launch" };
  for (const threadGroup of [group, { ...group, name: "Ship" }, null, undefined]) {
    const next = view([{ ...a, threadGroup }]);
    assert.deepEqual(sent.changed(next), { any: true, urgent: false });
    const delta = sent.read(next, sent.rev);
    assert.deepEqual(delta.items, next.items);
    assert.deepEqual(delta.groupOnly, ["a"]);
    assert.equal(sent.changed(structuredClone(next)).any, false);
  }
  sent.touch(["a"]);
  assert.equal(sent.read(view([{ ...a, threadGroup: group }]), sent.rev).groupOnly, undefined);
  const asked = view([{ ...a, threadGroup: null, pendingQuestion: true }]);
  assert.deepEqual(sent.changed(asked), { any: true, urgent: true });
  assert.equal(sent.read(asked, sent.rev).groupOnly, undefined);
  sent.read(view([]), null);
  assert.equal(sent.changed(view([], { connections: [{ prefix: "", name: "t3", connected: true, threadGroups: { enabled: true, canEdit: false } }] })).any, true);
});

test("repeated group names travel once per message without changing the saved rows or merging disagreements", () => {
  const sent = new Sent();
  const group = { id: "shared", name: "界".repeat(80) };
  const other = { ...group, name: "Ship" };
  const rows = [item("x", { threadGroup: null }), item("a", { threadGroup: group }), item("b", { threadGroup: other }),
    item("c", { threadGroup: { ...group } }), item("d", { threadGroup: other }), item("old")];
  const full = sent.read(view(rows), null);
  assert.deepEqual(full.items.map((i) => i.threadGroupFrom), [undefined, undefined, undefined, 1, 2, undefined]);
  assert.deepEqual(full.items.map((i) => i.threadGroup), [null, group, other, undefined, undefined, undefined]);
  assert.equal(sent.changed(view(rows)).any, false);
  assert.deepEqual(rows[3]!.threadGroup, group);
  const renamed = rows.map((row) => row.threadGroup?.name === other.name ? { ...row, threadGroup: group } : row);
  const delta = sent.read(view(renamed), sent.rev);
  assert.deepEqual(delta.items.map((i) => [i.id, i.threadGroup, i.threadGroupFrom]), [["b", group, undefined], ["d", undefined, 0]]);
  assert.deepEqual(delta.groupOnly, ["b", "d"]);
});

test("the encoded response saves space without changing group references, schedule guards or saved rows", () => {
  const blank = { lastRunAt: null, questionId: null, visitedAt: null, wroteAt: null, createdAt: null };
  const threadGroup = { id: "shared", name: "Launch" };
  const rows = ["a", "b"].map((id) => Object.freeze(item(id, { ...blank, threadGroup })));
  const snapshot = view(rows, { schedules: [{ id: "s", state: "waiting", after: { lastRunAt: null, questionId: null } }] });
  const sent = new Sent();
  const read = sent.read(snapshot, null);
  const bytes = (text: string) => Buffer.byteLength(JSON.stringify({
    jsonrpc: "2.0", id: 3, result: { contents: [{ uri: WORK_URI, mimeType: "application/json", text }] },
  }));
  const before = JSON.stringify(read);
  const encoded = encodeRead(read);
  assert.ok(bytes(before) - bytes(encoded) > 80 * rows.length);
  assert.deepEqual(JSON.parse(encoded), { ...read, items: [item("a", { threadGroup }), { ...item("b"), threadGroupFrom: 0 }] });
  assert.equal(JSON.stringify(read), before);
  assert.deepEqual(sent.read(structuredClone(snapshot), sent.rev).items, []);
});

test("the wire copy masks every field like the general redactor and leaves the saved rows intact", () => {
  const text = "token=example74628";
  const group = Object.freeze({ id: "shared", name: text });
  const rows = [text, "b"].map((id) => Object.freeze({
    ...item(id, { title: text, group: text, threadGroup: group, visitedAt: null }),
    // Unknown fields and nested display text on a future adapter must still be masked.
    extra: { choices: [text], text },
  }));
  const read = new Sent().read(view(rows, {
    limitedProjects: true, places: [{ id: text, name: text, activeAt: null }],
  }), null);
  const before = JSON.stringify(read);
  const expected = redactOutbound({ ...read, items: read.items.map((row) => ({ ...row, visitedAt: undefined })) });
  const encoded = encodeRead(read);
  assert.equal(encoded, JSON.stringify(expected));
  const wire = JSON.parse(encoded);
  assert.equal(wire.items[0].id, text);
  assert.equal(wire.items[0].extra.text, "token=[REDACTED]");
  assert.equal(wire.items[0].threadGroup.redacted, true);
  assert.equal(wire.items[1].threadGroupFrom, 0);
  assert.equal(wire.places[0].name, "token=[REDACTED]");
  assert.equal(JSON.stringify(read), before);
});

test("fresh provider copies alongside shared rows preserve reply touches, urgency and equal-length moves", () => {
  const sent = new Sent();
  const shared = Array.from({ length: 300 }, (_, k) => Object.freeze(item(String(k))));
  const other = () => Array.from({ length: 60 }, (_, k) => item("other:" + k));
  sent.read(view([...shared, ...other()]), null);
  const changed = [...shared, ...other()];
  changed[320] = item("other:20", { pendingQuestion: true, questionId: "ask" });
  assert.equal(sent.changed(view(changed)).urgent, true);
  sent.touch(["7"]);
  assert.deepEqual(sent.read(view(changed), sent.rev).items.map((i) => i.id), ["7", "other:20"]);
  const moved = changed.slice();
  moved.splice(2, 1);
  moved.push(item("new"));
  const delta = sent.read(view(moved), sent.rev);
  assert.deepEqual(delta.removed, ["2"]);
  assert.deepEqual(delta.items.map((i) => i.id), ["new"]);
});

test("ids a work system announced are in the next delta even when no listed field changed", () => {
  const sent = new Sent();
  const first = sent.read(view(), null);
  sent.touch(["b"]);
  assert.equal(sent.changed(view()).any, true);
  assert.deepEqual(sent.read(view(), first.rev).items.map((i) => i.id), ["b"]);
});

test("places go with their models packed: each list once, in `catalogs`, under a key that changes only with it", async () => {
  const { pack } = await import("../src/view.ts");
  const claude = [{ id: "opus", name: "Claude Opus 5.5" }, { id: "sonnet", name: "Claude Sonnet 5.5" }];
  const places = [
    { id: "claude:a", name: "a", activeAt: null, models: claude },
    { id: "claude:b", name: "b", activeAt: null, folder: "x/b", models: [...claude] },
    { id: "pi:c", name: "c", activeAt: null, models: [] },
    { id: "d", name: "d", activeAt: null },
  ];
  const wire = pack(places);
  const key = createHash("sha256").update(JSON.stringify(claude)).digest("hex").slice(0, 12);
  assert.deepEqual(wire, {
    places: [{ id: "claude:a", name: "a", activeAt: null, catalog: key }, { id: "claude:b", name: "b", activeAt: null, folder: "x/b", catalog: key },
      { id: "pi:c", name: "c", activeAt: null }, { id: "d", name: "d", activeAt: null }],
    catalogs: { [key]: claude },
  });
  assert.notEqual(pack([{ ...places[0]!, models: claude.slice(1) }]).places[0]!.catalog, key, "another list, another key");
  // T3's models carry their provider, as given, and a list that differs only in a provider (renamed in T3) is another.
  const t3 = (provider: string) => pack([{ id: "p", name: "p", activeAt: null, models: [{ id: "claude-proxy:opus", name: "Claude Opus 5.5", provider }] }]);
  assert.deepEqual(Object.values(t3("Claude Proxy").catalogs), [[{ id: "claude-proxy:opus", name: "Claude Opus 5.5", provider: "Claude Proxy" }]]);
  assert.notEqual(t3("Work Proxy").places[0]!.catalog, t3("Claude Proxy").places[0]!.catalog);
  assert.deepEqual(pack([]), { places: [], catalogs: {} });

  // As the link reads it: no models on a place, the catalogs beside them, and a change in any list is a change.
  const sent = new Sent();
  const read = sent.read(view(undefined, { places }), null);
  assert.deepEqual([read.places, read.catalogs], [wire.places, wire.catalogs]);
  assert.equal(sent.changed(view(undefined, { places })).any, false);
  assert.equal(sent.changed(view(undefined, { places: [places[0]!, { ...places[1]!, models: claude.slice(0, 1) }, places[2]!, places[3]!] })).any, true);
  assert.deepEqual(new Sent().read(view(), null).catalogs, {}, "always there, empty when nothing offers a model");
});

test("a frozen place with mutable models never reuses a stale catalog or misses a notification", () => {
  const models = [{ id: "m", name: "One", provider: "A" }];
  const p = Object.freeze({ id: "p", name: "Here", activeAt: null, models });
  const current = view(undefined, { places: [p] });
  const sent = new Sent();
  const first = sent.read(current, null);
  models.push({ id: "n", name: "Two", provider: "A" });
  assert.equal(sent.changed(current).any, true);
  Object.freeze(models);
  const second = sent.read(current, sent.rev);
  assert.notEqual(second.places[0]?.catalog, first.places[0]?.catalog);
  models[0]!.provider = "B";
  assert.equal(sent.changed(current).any, true);
  const third = sent.read(current, sent.rev);
  assert.notEqual(third.places[0]?.catalog, second.places[0]?.catalog);
  assert.equal(sent.changed(current).any, false);
  const fresh = new Sent().read(structuredClone(current), null);
  assert.deepEqual([third.places, third.catalogs], [fresh.places, fresh.catalogs]);
});

test("you writing in a thread yourself (typed, the engine's stage 3.9) tells the brain to read, not urgently", () => {
  const sent = new Sent();
  sent.read(view(), null);
  assert.deepEqual(sent.changed(view([{ ...item("a"), typed: { at: "2026-11-14T03:00:00.000Z", desk: "2026-11-14T03:00:00.000Z" } }, item("b")])), { any: true, urgent: false });
});

test("structural diffing in Sent.changed and Sent.read matches JSON semantics without false positives or misses", () => {
  const sent = new Sent();
  const baseA = { ...item("a"), typed: { at: "2026-12-01T00:00:00Z", desk: null }, gate: { command: "rm -rf /tmp/x", matched: "rm *", since: "2026-12-01T00:00:00Z" } };
  const first = sent.read(view([baseA, item("b")]), null);

  // Undefined optional fields compare equal to omitted keys (matching JSON.stringify).
  const equivA = { ...baseA, icon: undefined, questionKind: undefined };
  assert.deepEqual(sent.changed(view([equivA, item("b")])), { any: false, urgent: false });
  assert.deepEqual(sent.read(view([equivA, item("b")]), first.rev).items, []);

  // Nested typed.desk change triggers changed() and delta read.
  const typedDesk = { ...baseA, typed: { at: "2026-12-01T00:00:00Z", desk: "2026-12-01T00:00:00Z" } };
  assert.deepEqual(sent.changed(view([typedDesk, item("b")])), { any: true, urgent: false });
  const r2 = sent.read(view([typedDesk, item("b")]), sent.rev);
  assert.deepEqual(r2.items.map((i) => i.id), ["a"]);

  // Nested gate change is detected in delta read even when updatedAt didn't change.
  const gateChanged = { ...typedDesk, gate: { ...typedDesk.gate, command: "rm -rf /tmp/y" } };
  const r3 = sent.read(view([gateChanged, item("b")]), r2.rev);
  assert.deepEqual(r3.items.map((i) => i.id), ["a"]);
});

test("reordered shared rows stay out of deltas, with a touch, a new question and a same-size replacement", () => {
  const sent = new Sent();
  const a = item("a"), b = item("b"), c = item("c", { pendingQuestion: true, questionId: "q" });
  sent.read(view([a, b, c]), null);
  const moved = view([c, a, b]);
  assert.deepEqual(sent.changed(moved), { any: false, urgent: false });
  sent.touch(["a"]);
  assert.deepEqual(sent.read(moved, sent.rev).items, [a]);
  const d = item("d", { pendingQuestion: true, questionId: "q" });
  const next = view([a, d, b]);
  assert.deepEqual(sent.changed(next), { any: true, urgent: true });
  const delta = sent.read(next, sent.rev);
  assert.deepEqual(delta.items, [d]);
  assert.deepEqual(delta.removed, ["c"]);
  assert.deepEqual(sent.read(view([]), sent.rev).removed, ["a", "d", "b"]);
});

test("the setup hint follows folder restrictions, including a settings-only delta", () => {
  const sent = new Sent();
  const limited = view([], { limitedProjects: true });
  assert.equal(sent.read(limited, null).limitedProjects, true);
  assert.equal(sent.changed(limited).any, false);
  assert.equal(sent.changed(view([])).any, true);
  const open = sent.read(view([]), sent.rev);
  assert.equal(open.full, false);
  assert.equal(open.limitedProjects, undefined);
  assert.equal(sent.read(limited, open.rev).limitedProjects, true);
});
