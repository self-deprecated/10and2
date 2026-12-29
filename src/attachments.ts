// Files the user sends with a message (docs/launch/attachments.md): their bytes, on this computer only, from the brain's
// `put_attachment` until the message that names them has gone, or a day. Each is kept by the SHA-256 of its bytes, so
// the same file sent again is the same one, a name never becomes a path, and what's handed on is what the phone sent.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ATTACHMENT_BYTES, isAttachmentId, type Attachment } from "./contract.ts";
import { stateDirectory } from "./paths.ts";

/** How long a file waits for its message: an unsure send may be tried again hours later. */
const KEPT_MS = 24 * 3_600_000;
/** The most kept at once: past either, the oldest go. One still arriving counts as the largest it could be. */
const KEPT_BYTES = 200 << 20;
const KEPT_FILES = 100;

export class Attachments {
  private readonly directory: string;
  private readonly now: () => number;

  /** `pairing`: the account's connection they came over. Another's are dropped: they were never this one's to send. */
  constructor(pairing: string, root = join(stateDirectory(), "attachments"), now = () => Date.now()) {
    const own = createHash("sha256").update(pairing).digest("hex").slice(0, 32);
    this.directory = join(root, own);
    this.now = now;
    for (const name of names(root)) if (name !== own) rmSync(join(root, name), { recursive: true, force: true });
    this.sweep();
  }

  /** Disconnected from its account: nothing of it stays. */
  forget() { rmSync(this.directory, { recursive: true, force: true }); }

  /**
   * One stretch of file `id`, from `offset`: how much of it is here now. A stretch that doesn't start there changes
   * nothing, so the sender goes on from the answer, whatever was lost or sent twice. All here, it's checked against its id.
   */
  put(id: string, size: number, offset: number, data: Uint8Array): number {
    if (!isAttachmentId(id) || !Number.isInteger(size) || size < 1 || size > ATTACHMENT_BYTES) throw new Error("That file can't be taken.");
    if (!data.byteLength) throw new Error("That file is empty.");
    const whole = join(this.directory, id), part = `${whole}.part`;
    if (this.has(id, size)) {
      // Wanted again, so its day starts again.
      const now = new Date(this.now());
      utimesSync(whole, now, now);
      return size;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // From the start: a part another size's sender left is no start of this one.
    if (offset === 0) { rmSync(part, { force: true }); this.sweep(ATTACHMENT_BYTES); }
    const have = stat(part)?.size ?? 0;
    if (offset !== have) return have;
    if (offset + data.byteLength > size) throw new Error("That file is longer than it said.");
    writeFileSync(part, data, { flag: "a", mode: 0o600 });
    if (offset + data.byteLength < size) return offset + data.byteLength;
    if (createHash("sha256").update(readFileSync(part)).digest("hex") !== id) {
      rmSync(part, { force: true });
      throw new Error("That file didn't arrive as it was sent.");
    }
    renameSync(part, whole);
    return size;
  }

  async read(id: string): Promise<Uint8Array | null> {
    return this.has(id) ? readFileSync(join(this.directory, id)) : null;
  }

  /** Here whole, and not a day old. */
  private has(id: string, size?: number): boolean {
    if (!isAttachmentId(id)) return false;
    const s = stat(join(this.directory, id));
    return !!s && this.now() - s.mtimeMs <= KEPT_MS && (size === undefined || s.size === size);
  }

  /** The first of `files` that isn't here. */
  missing(files: readonly Attachment[]): Attachment | undefined {
    return files.find((f) => !this.has(f.id, f.size));
  }

  /** Drops what's a day old, then the oldest until `room` more fits. */
  sweep(room = 0) {
    const files = names(this.directory).flatMap((name) => { const s = stat(join(this.directory, name)); return s ? [{ name, at: s.mtimeMs, size: name.endsWith(".part") ? ATTACHMENT_BYTES : s.size }] : []; })
      .sort((a, b) => b.at - a.at);
    let total = room, count = room ? 1 : 0;
    for (const f of files) {
      total += f.size; count++;
      if (this.now() - f.at > KEPT_MS || total > KEPT_BYTES || count > KEPT_FILES) rmSync(join(this.directory, f.name), { force: true });
    }
  }
}

const stat = (path: string) => { try { return statSync(path); } catch { return null; } };
const names = (directory: string): string[] => { try { return readdirSync(directory); } catch { return []; } };
