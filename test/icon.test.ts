import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { discoverProjectIcon, extractIcoPng, htmlIconHrefs, iconTarget, MAX_ICON_BYTES, ProjectIcons, textPick, toIconDataUri } from "../src/icon.ts";
import { Sent, type View } from "../src/view.ts";
import type { WorkItem } from "../src/contract.ts";

/** Valid minimal 1x1 red PNG (68 bytes). */
const MINI_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
/** Distinct minimal 1x1 blue PNG. */
const BLUE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==",
  "base64",
);

function makeIcoWithPng(png: Buffer, size = 32): Buffer {
  const head = Buffer.alloc(6 + 16);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head[6] = size === 256 ? 0 : size;
  head[7] = size === 256 ? 0 : size;
  head.writeUInt32LE(png.length, 6 + 8);
  head.writeUInt32LE(6 + 16, 6 + 12);
  return Buffer.concat([head, png]);
}

function makeIcoWith32BitBmp(): Buffer {
  // 1x1 32-bit BGRA DIB (height in header = 2*h = 2 for ICO XOR+AND masks).
  const dib = Buffer.alloc(40 + 4 + 4);
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(1, 4);
  dib.writeInt32LE(2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(0, 16);
  dib[40] = 0x10; // B
  dib[41] = 0x80; // G
  dib[42] = 0xf0; // R
  dib[43] = 0xff; // A
  const head = Buffer.alloc(6 + 16);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head[6] = 1;
  head[7] = 1;
  head.writeUInt32LE(dib.length, 6 + 8);
  head.writeUInt32LE(6 + 16, 6 + 12);
  return Buffer.concat([head, dib]);
}

function withDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "10and2-icon-"));
  try {
    // Absolute link targets must start inside the real root. On macOS /tmp itself is a link.
    fn(realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("t3.json iconPath takes precedence over html and default candidates", () => {
  withDir((dir) => {
    mkdirSync(join(dir, "custom"), { recursive: true });
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "custom/brand.png"), BLUE_PNG);
    writeFileSync(join(dir, "public/favicon.png"), MINI_PNG);
    writeFileSync(join(dir, "t3.json"), JSON.stringify({ iconPath: "custom/brand.png" }));
    const found = discoverProjectIcon(dir);
    assert.ok(found);
    assert.equal(found.dataUri, `data:image/png;base64,${BLUE_PNG.toString("base64")}`);
  });
});

test("t3.json refuses path traversal and symlinks escaping the repository root", () => {
  withDir((outer) => {
    const repo = join(outer, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(outer, "secret.png"), BLUE_PNG);
    writeFileSync(join(repo, "t3.json"), JSON.stringify({ iconPath: "../secret.png" }));
    assert.equal(discoverProjectIcon(repo), null);

    symlinkSync(join(outer, "secret.png"), join(repo, "favicon.png"));
    assert.equal(discoverProjectIcon(repo), null);
  });
});

test("a missing icon folder is probed again at expiry and directory links still have to stay inside the root", () => {
  withDir((outer) => {
    let now = 0;
    const icons = new ProjectIcons(() => now);
    const repo = join(outer, "repo"), brand = join(repo, "brand");
    mkdirSync(brand, { recursive: true });
    writeFileSync(join(brand, "favicon.png"), MINI_PNG);
    writeFileSync(join(outer, "favicon.png"), BLUE_PNG);
    assert.equal(icons.forRoot(repo), null);
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outer, join(repo, "public"), kind);
    symlinkSync(brand, join(repo, "assets"), kind);
    now = 5 * 60_000 - 1;
    assert.equal(icons.forRoot(repo), null);
    now++;
    assert.equal(icons.forRoot(repo)?.dataUri, `data:image/png;base64,${MINI_PNG.toString("base64")}`);
  });
});

test("an icon path outside the project is refused by its spelling, before the disk or a network share is touched", () => {
  // On Windows, even looking at \\host\share signs in to that host with the user's account.
  const root = "C:\\Users\\u\\repo";
  for (const p of ["\\\\attacker\\share\\x.png", "//attacker/share/x.png", "/\\attacker\\share\\x.png", "\\\\?\\UNC\\attacker\\share\\x.png", "\\\\.\\pipe\\x", "..\\x.png", "D:\\x.png", "C:\\Users\\u\\repo-other\\x.png"])
    assert.equal(iconTarget(root, p, win32), null, p);
  assert.equal(iconTarget(root, "public/favicon.png", win32), "C:\\Users\\u\\repo\\public\\favicon.png");
  assert.equal(iconTarget(root, "C:\\Users\\u\\repo\\public\\favicon.png", win32), "C:\\Users\\u\\repo\\public\\favicon.png");
  assert.equal(iconTarget("/home/u/repo", "//attacker/share/x.png"), null);
  assert.deepEqual(htmlIconHrefs('<link rel="icon" href="\\\\attacker\\share\\y.png"><link rel=icon href="\\/attacker/y.png"><link rel=icon href="/favicon.png">'), ["/favicon.png"]);
});

test("htmlIconHrefs parses link tags and resolves relative and public paths", () => {
  const hrefs = htmlIconHrefs(`
    <head>
      <link rel="stylesheet" href="/app.css">
      <link href="/img/brand.png?v=2" rel="icon">
      <link rel="apple-touch-icon" href="./touch.png#hash">
      <link rel="icon" href="https://example.com/remote.png">
    </head>
  `);
  assert.deepEqual(hrefs, ["/img/brand.png", "./touch.png"]);

  withDir((dir) => {
    mkdirSync(join(dir, "public/img"), { recursive: true });
    writeFileSync(join(dir, "public/img/brand.png"), BLUE_PNG);
    writeFileSync(join(dir, "index.html"), `<html><head><link rel="icon" href="/img/brand.png?v=1"></head></html>`);
    const found = discoverProjectIcon(dir);
    assert.ok(found);
    assert.equal(found.dataUri, `data:image/png;base64,${BLUE_PNG.toString("base64")}`);
  });
});

test("extracts PNG and 32-bit BMP frames from favicon.ico", () => {
  const icoPng = makeIcoWithPng(MINI_PNG, 64);
  const extracted = extractIcoPng(icoPng);
  assert.ok(extracted);
  assert.deepEqual(extracted, MINI_PNG);

  const icoBmp = makeIcoWith32BitBmp();
  const converted = toIconDataUri(icoBmp);
  assert.ok(converted?.startsWith("data:image/png;base64,"));
  const decoded = Buffer.from(converted!.split(",")[1]!, "base64");
  assert.deepEqual(decoded.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
});

test("skips oversized icon candidates and falls through to smaller fitting favicon", () => {
  withDir((dir) => {
    mkdirSync(join(dir, "assets"), { recursive: true });
    mkdirSync(join(dir, "site/public/assets"), { recursive: true });
    const huge = Buffer.concat([MINI_PNG, Buffer.alloc(MAX_ICON_BYTES + 1024)]);
    writeFileSync(join(dir, "assets/icon.png"), huge);
    writeFileSync(join(dir, "site/public/assets/favicon.png"), MINI_PNG);
    const found = discoverProjectIcon(dir);
    assert.ok(found);
    assert.equal(found.dataUri, `data:image/png;base64,${MINI_PNG.toString("base64")}`);
  });
});

test("oversized config and HTML files cannot override the fallback icon", () => {
  withDir((dir) => {
    const padding = " ".repeat(128 * 1024);
    writeFileSync(join(dir, "brand.png"), BLUE_PNG);
    writeFileSync(join(dir, "favicon.png"), MINI_PNG);
    writeFileSync(join(dir, "t3.json"), padding + JSON.stringify({ iconPath: "brand.png" }));
    writeFileSync(join(dir, "index.html"), padding + '<link rel="icon" href="brand.png">');
    assert.equal(discoverProjectIcon(dir)?.dataUri, `data:image/png;base64,${MINI_PNG.toString("base64")}`);
  });
});

test("an icon under a directory link must still resolve inside a linked checkout", () => {
  withDir((dir) => {
    const repo = join(dir, "real"), checkout = join(dir, "checkout"), assets = join(repo, "images");
    const outside = join(dir, "other");
    mkdirSync(assets, { recursive: true });
    mkdirSync(outside);
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(repo, checkout, kind);
    symlinkSync(outside, join(repo, "public"), kind);
    symlinkSync(assets, join(repo, "app"), kind);
    writeFileSync(join(outside, "favicon.png"), BLUE_PNG);
    writeFileSync(join(assets, "icon.png"), MINI_PNG);
    assert.equal(discoverProjectIcon(checkout)?.dataUri, `data:image/png;base64,${MINI_PNG.toString("base64")}`);
  });
});

test("the work system's own pick comes first, and one that can't be sent falls back to the repository's icon", () => {
  withDir((dir) => {
    const repo = join(dir, "repo"), link = join(dir, "link");
    mkdirSync(join(repo, "art"), { recursive: true });
    symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
    const uri = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
    writeFileSync(join(repo, "favicon.png"), MINI_PNG);
    writeFileSync(join(repo, "art", "AppIcon.png"), BLUE_PNG);
    writeFileSync(join(repo, "art", "icon.svg"), "<svg/>");
    writeFileSync(join(repo, "art", "huge.png"), Buffer.concat([BLUE_PNG, Buffer.alloc(MAX_ICON_BYTES)]));
    writeFileSync(join(dir, "outside.png"), BLUE_PNG);
    assert.equal(discoverProjectIcon(repo, join(repo, "art", "AppIcon.png"))?.dataUri, uri(BLUE_PNG));
    assert.equal(discoverProjectIcon(link, join(link, "art", "AppIcon.png"))?.dataUri, uri(BLUE_PNG), "a root reached through a link");
    for (const pick of [join(repo, "art", "icon.svg"), join(repo, "art", "huge.png"), join(repo, "gone.png"), join(dir, "outside.png")])
      assert.equal(discoverProjectIcon(repo, pick)?.dataUri, uri(MINI_PNG), pick);
    assert.equal(discoverProjectIcon(join(dir, "no-such-folder"), "text:🏁")?.dataUri, "text:🏁");
  });
  assert.equal(textPick(" 🏁 "), "text:🏁");
  assert.equal(textPick("👩‍💻"), "text:👩‍💻", "one emoji of several code points");
  assert.equal(textPick("AB"), "text:AB");
  for (const no of ["", "ABC", "A B", "\u0007", "x".repeat(40), 7, null, undefined]) assert.equal(textPick(no), null, String(no));
});

test("a new pick is looked up at once, and the same one stays cached", () => {
  withDir((dir) => {
    const icons = new ProjectIcons(() => 0);
    writeFileSync(join(dir, "favicon.png"), MINI_PNG);
    const found = icons.forRoot(dir);
    assert.equal(icons.forRoot(dir), found);
    const flag = icons.forRoot(dir, "text:🏁");
    assert.equal(flag?.dataUri, "text:🏁");
    assert.equal(icons.forRoot(dir, "text:🏁"), flag);
    assert.equal(icons.forRoot(dir)?.key, found?.key);
  });
});

test("a partial directory listing never rules out an icon and expiry picks up a new override", () => {
  withDir((dir) => {
    let now = 0;
    const icons = new ProjectIcons(() => now);
    for (let i = 0; i < 40; i++) writeFileSync(join(dir, "a" + i), "");
    writeFileSync(join(dir, "favicon.png"), MINI_PNG);
    assert.equal(icons.forRoot(dir)?.dataUri, `data:image/png;base64,${MINI_PNG.toString("base64")}`);
    writeFileSync(join(dir, "t3.json"), JSON.stringify({ iconPath: "brand.png" }));
    writeFileSync(join(dir, "brand.png"), BLUE_PNG);
    now += 5 * 60_000;
    assert.equal(icons.forRoot(dir)?.dataUri, `data:image/png;base64,${BLUE_PNG.toString("base64")}`);
  });
});

test("ProjectIcons caches lookups and Sent sends icons once on full read and only new ones on deltas", () => {
  let now = 1000;
  const cache = new ProjectIcons(() => now);
  withDir((dir) => {
    writeFileSync(join(dir, "favicon.png"), MINI_PNG);
    const first = cache.forRoot(dir);
    assert.ok(first);
    writeFileSync(join(dir, "favicon.png"), BLUE_PNG);
    assert.equal(cache.forRoot(dir)?.key, first.key, "cached within TTL");
    assert.equal(cache.forRoot(dir + "/.")?.key, first.key, "equivalent paths share the resolved key");
    now += 6 * 60_000;
    assert.notEqual(cache.forRoot(dir)?.key, first.key, "refreshed after TTL");
  });

  const item = (id: string, icon?: string): WorkItem => ({
    id, title: id, group: "g", status: "idle", updatedAt: "2026-12-02T00:00:00Z",
    settled: false, snoozedUntil: null, parentId: null, pendingQuestion: false, ...(icon ? { icon } : {}),
  });
  const base = (items: WorkItem[], icons: Record<string, string>): View => ({
    items, places: [], icons, connections: [], refusals: {}, ceiling: "auto",
  });
  const sent = new Sent();
  const r1 = sent.read(base([item("a", "k1")], { k1: "data:image/png;base64,AAA", unused: "data:image/png;base64,ZZZ" }), null);
  assert.equal(r1.full, true);
  assert.deepEqual(r1.icons, { k1: "data:image/png;base64,AAA" });

  const r2 = sent.read(base([item("a", "k1")], { k1: "data:image/png;base64,AAA" }), r1.rev);
  assert.equal(r2.full, false);
  assert.equal(r2.icons, undefined, "already-sent icon is omitted from delta reads");

  const r3 = sent.read(base([item("a", "k1"), item("b", "k2")], { k1: "data:image/png;base64,AAA", k2: "data:image/png;base64,BBB" }), r2.rev);
  assert.equal(r3.full, false);
  assert.deepEqual(r3.icons, { k2: "data:image/png;base64,BBB" }, "only newly referenced icons go on deltas");
});
