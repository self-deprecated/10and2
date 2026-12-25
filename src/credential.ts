// The device credential (contracts §2), kept in the OS secret store: the macOS Keychain, or libsecret on Linux, with a
// 0600 file where neither works (a headless server). On Windows it's in that file encrypted for the Windows account
// (DPAPI, through Windows PowerShell), or plain where PowerShell can't (Constrained Language Mode), as the profile's own
// permissions keep it to the user. The secret goes to those tools on stdin, never on a command line another user could
// read, and it's never printed or logged.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, win32 } from "node:path";
import { envVar, spawnCommand, which } from "./command.ts";
import { managed } from "./managed.ts";
import { appName, configDirectory } from "./paths.ts";
import { replaceFile } from "./util.ts";

export type Store = "keychain" | "libsecret" | "dpapi" | "file";
const NO_PLAINTEXT = "Your organization requires the OS credential store. Unlock or enable it and run 10and2 setup again.";

/** Runs a command with input on stdin; resolves with stdout, or null when it fails or isn't installed. */
export type Runner = (command: string, args: string[], input?: string) => Promise<string | null>;
/**
 * `run`, but given up (null, and the command stopped) after `ms`: a `secret-tool lookup` asked while the keyring is
 * locked can wait for an unlock prompt that never comes, long after the keyring opens, and a service waiting for its
 * key asks again instead.
 */
export const runWithin = (ms: number | undefined, stop?: AbortSignal): Runner => (command, args, input) => run(command, args, input, ms, stop);
export const run = (command: string, args: string[], input?: string, ms?: number, stop?: AbortSignal) => new Promise<string | null>((resolve) => {
  if (stop?.aborted) { resolve(null); return; }
  // One that isn't installed is null, and never a program of that name in the current folder, where Windows looks first.
  if (process.platform === "win32" && !which(command)) { resolve(null); return; }
  let child: ReturnType<typeof spawnCommand>;
  try { child = spawnCommand(command, args, { stdio: ["pipe", "pipe", "ignore"] }); } catch { resolve(null); return; }
  const done = (value: string | null) => {
    clearTimeout(timer);
    stop?.removeEventListener("abort", cancel);
    resolve(value);
  };
  const cancel = () => {
    // The service only stops its main process (agent sessions must survive it). An exit handler can't wait for
    // a grace period, and a helper stuck on the keyring may ignore SIGTERM. Stop just this helper and its pipes.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.unref();
    done(null);
  };
  const timer = ms === undefined ? undefined : setTimeout(cancel, ms);
  stop?.addEventListener("abort", cancel, { once: true });
  let out = "";
  child.stdout?.on("data", (d) => { out += d; });
  child.on("error", () => done(null));
  child.on("close", (code) => done(code === 0 ? out : null));
  child.stdin?.on("error", () => {});
  child.stdin?.end(input ?? "");
});

/** A paired device's credential names its user and device: `dc1.<base64url(user id)>.<deviceId>.<secret>`. */
export function parseCredential(credential: string): { userId: string; deviceId: string } | null {
  const parts = credential.split(".");
  if (parts.length !== 4 || parts[0] !== "dc1") return null;
  try {
    const userId = Buffer.from(parts[1], "base64url").toString("utf8");
    return /^user_[A-Za-z0-9]{1,64}$/.test(userId) && /^[A-Za-z0-9_-]{16,}$/.test(parts[2]) ? { userId, deviceId: parts[2] } : null;
  } catch { return null; }
}

/** What `security -i` reads as one word, as it is: no space, quote, backslash or control character. */
const ONE_WORD = /^[!#-&(-[\]-~]+$/;
const inProfile = (dir: string, profile: string) => { const rel = relative(profile, dir); return !!rel && !rel.startsWith("..") && !isAbsolute(rel); };

/** How an encrypted value is kept in credentials.json; a credential or token never has a ":" in it. */
const DPAPI = "dpapi:";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * The PowerShell that encrypts (Protect) or decrypts (Unprotect) for this Windows account. Both read base64 on stdin and
 * write base64, so neither the secret's bytes nor the console's code page can be mangled on the way, and fail with
 * exit 1 (as they do where .NET calls aren't allowed: Constrained Language Mode). Protect decrypts what it made again
 * and fails unless it's what it was given: one start of PowerShell, which takes seconds, rather than two.
 */
const script = (fn: "Protect" | "Unprotect") => [
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
  "try { Add-Type -AssemblyName System.Security",
  "$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  `$out = [Security.Cryptography.ProtectedData]::${fn}($data, $null, 'CurrentUser')`,
  ...(fn === "Protect" ? ["if ([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($out, $null, 'CurrentUser')) -cne [Convert]::ToBase64String($data)) { exit 1 }"] : []),
  "[Console]::Out.Write([Convert]::ToBase64String($out))",
  "exit 0 } catch { exit 1 }",
].join("; ");
/** Windows PowerShell (5.1, on every Windows) by its own path: never another `powershell` on PATH or in the current folder. */
export const powershellPath = (env: NodeJS.ProcessEnv) => win32.join(envVar(env, "SystemRoot") || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
/** Its arguments: a fixed script, encoded as PowerShell takes one (base64 of UTF-16LE), with nothing of the secret in it. */
export const powershellArgs = (fn: "Protect" | "Unprotect") => ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script(fn), "utf16le").toString("base64")];

export class Credentials {
  private readonly runner: Runner;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  constructor(opts: { runner?: Runner; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}) {
    this.runner = opts.runner ?? run;
    this.platform = opts.platform ?? process.platform;
    this.env = opts.env ?? process.env;
  }
  private get service() { return `${appName(this.env)}-connector`; }
  private get requiresEncryption() {
    const config = managed(this.env);
    return config && config.requireKeychain !== false;
  }
  private get file() { return join(configDirectory(this.env), "credentials.json"); }
  /** `TENANDTWO_CREDENTIAL_STORE=file` skips the OS store (tests, or a machine whose keyring can't be unlocked). */
  private get osStore(): Store | null {
    if (this.env.TENANDTWO_CREDENTIAL_STORE === "file") return null;
    return this.platform === "darwin" ? "keychain" : this.platform === "linux" ? "libsecret" : this.platform === "win32" ? "dpapi" : null;
  }

  /** Exercise the mandatory store before asking anyone to approve a new device. A separate
   * account keeps the probe away from a real key, even when two setups overlap. */
  async preflight(): Promise<void> {
    if (!this.requiresEncryption) return;
    const probe = randomUUID();
    if (this.osStore === "dpapi") {
      if (!await this.dpapi("Protect", Buffer.from(probe).toString("base64"))) throw new Error(NO_PLAINTEXT);
      return;
    }
    if (!this.osStore) throw new Error(NO_PLAINTEXT);
    const account = `https://${probe}.invalid`;
    try { await this.save(account, probe); }
    finally { await this.delete(account); }
  }

  /** Saves the credential for a brain origin, in the OS store if it takes it, else the private file. */
  async save(origin: string, secret: string): Promise<Store> {
    const store = this.osStore;
    if (store === "keychain") {
      // `security -i` reads its command from stdin, so the secret never appears in the process list. It splits that
      // line into words itself, so a key it would read as more than one (a space, a quote, a new line) never goes there.
      if (ONE_WORD.test(secret) && ONE_WORD.test(origin) && await this.runner("security", ["-i"], `add-generic-password -U -s ${this.service} -a ${origin} -w ${secret}\n`) !== null && await this.loadOs(origin) === secret) return this.kept(origin, "keychain");
    } else if (store === "libsecret") {
      if (await this.runner("secret-tool", ["store", `--label=10and2 connector (${origin})`, "service", this.service, "account", origin], secret) !== null && await this.loadOs(origin) === secret) return this.kept(origin, "libsecret");
    }
    // Encrypted only once it's known to decrypt again (Protect checks): else the plain file, rather than a key that can't be read.
    const blob = store === "dpapi" ? await this.dpapi("Protect", Buffer.from(secret, "utf8").toString("base64")) : null;
    if (!blob && this.requiresEncryption) throw new Error(NO_PLAINTEXT);
    // Windows has no file modes: plain, the key is private only where the user's own folder keeps it so. Pointed
    // elsewhere (XDG_CONFIG_HOME on a shared folder), it isn't kept plainly unless asked for by name.
    if (store === "dpapi" && !blob && !inProfile(configDirectory(this.env), envVar(this.env, "USERPROFILE") || homedir()))
      throw new Error(`Windows couldn't encrypt the key, and ${configDirectory(this.env)} is outside your user folder, so it isn't kept there. Unset XDG_CONFIG_HOME, or set TENANDTWO_CREDENTIAL_STORE=file to keep it there anyway.`);
    const all = this.readFile();
    all[origin] = blob ? `${DPAPI}${blob}` : secret;
    this.writeFile(all);
    return blob ? "dpapi" : "file";
  }

  /** The credential for a brain origin; null when there's none, or one this Windows account can't decrypt. */
  async load(origin: string): Promise<{ secret: string; store: Store } | null> {
    const os = await this.loadOs(origin);
    if (os) return { secret: os, store: this.osStore! };
    const file = this.readFile()[origin];
    if (!file) return null;
    if (!file.startsWith(DPAPI)) {
      if (this.requiresEncryption) throw new Error(NO_PLAINTEXT);
      return { secret: file, store: "file" };
    }
    const secret = this.platform === "win32" ? await this.unprotect(file.slice(DPAPI.length)) : null;
    return secret ? { secret, store: "dpapi" } : null;
  }

  /** Whether the file holds a key for the origin, readable or not. */
  stored(origin: string): boolean { return origin in this.readFile(); }

  async delete(origin: string): Promise<void> {
    if (this.osStore === "keychain") await this.runner("security", ["delete-generic-password", "-s", this.service, "-a", origin]);
    if (this.osStore === "libsecret") await this.runner("secret-tool", ["clear", "service", this.service, "account", origin]);
    this.forget(origin);
  }

  /** In the OS store now: a copy kept plainly while it was locked goes, so the key isn't left in the file too. */
  private kept(origin: string, store: Store): Store {
    this.forget(origin);
    return store;
  }
  private forget(origin: string) {
    const all = this.readFile();
    if (origin in all) { delete all[origin]; this.writeFile(all); }
  }

  private async loadOs(origin: string): Promise<string | null> {
    const out = this.osStore === "keychain" ? await this.runner("security", ["find-generic-password", "-s", this.service, "-a", origin, "-w"])
      : this.osStore === "libsecret" ? await this.runner("secret-tool", ["lookup", "service", this.service, "account", origin]) : null;
    const secret = out?.trim();
    return secret ? secret : null;
  }
  /** DPAPI through Windows PowerShell: base64 in, base64 out, or null when it couldn't. */
  private async dpapi(fn: "Protect" | "Unprotect", base64: string): Promise<string | null> {
    if (!BASE64.test(base64)) return null;
    const out = (await this.runner(powershellPath(this.env), powershellArgs(fn), base64))?.trim();
    return out && BASE64.test(out) ? out : null;
  }
  private async unprotect(blob: string): Promise<string | null> {
    const out = await this.dpapi("Unprotect", blob);
    return out ? Buffer.from(out, "base64").toString("utf8") || null : null;
  }
  private readFile(): Record<string, string> {
    if (!existsSync(this.file)) return {};
    const st = statSync(this.file);
    // Windows has no such modes (Node reports 0666 for every file): the profile's own permissions keep it private there.
    // It's the file system's, so it's this computer's system, whichever store is in use.
    if (!st.isFile() || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) throw new Error(`${this.file} must be a regular file only you can read (mode 0600).`);
    try { const v = JSON.parse(readFileSync(this.file, "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
  }
  private writeFile(all: Record<string, string>) {
    // The mode is only a new folder's: one already there keeps its own until it's set.
    mkdirSync(configDirectory(this.env), { recursive: true, mode: 0o700 });
    chmodSync(configDirectory(this.env), 0o700);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    replaceFile(tmp, this.file);
  }
}
