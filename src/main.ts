#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// 10and2: the connector. Credentials and backend code live here, on the machine doing the work; the brain holds only
// a hash of this machine's credential.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Credentials, parseCredential, run as runCommand, runWithin, type Store } from "./credential.ts";
import { hookLauncher } from "./command.ts";
import { Ledger, ledgerHeld } from "./ledger.ts";
import { Link } from "./link.ts";
import { createAdapters } from "@self-deprecated/switchyard";
import { Attachments } from "./attachments.ts";
import { Expired, linkUrl, originOf, pair } from "./pair.ts";
import { checkReply } from "./setup-check.ts";
import { managed, requireOrigin } from "./managed.ts";
import { appName, configDirectory, databasePath, hookSocket, inMacApp, MAC_APP, stateDirectory } from "./paths.ts";
import { addMachine, brainDb, brainEnvPath, brainOrigin, brainPort, DEFAULT_PORT, machines, readBrainEnv, removeMachine, validName, writeBrainEnv } from "./brain.ts";
import { AGENTS, type Agent, allows, answers, BUILDERS, type BuilderAgent, DEFAULT_POLL_SECONDS, DEFAULT_SETTLED_DAYS, defaultPolicyPath, DOCUMENT_MODES, type DocumentAccess, expandPath, isBuilder, loadPolicy, MAX_POLL_SECONDS, MAX_SETTLED_DAYS, orgGuardPath, parsePolicy, type Policy, REACH_MODES, type ReachAccess, reachOf, readGuard, readSettings, rulesOf, type SettledDays, validBase, validPollSeconds, validSettledDays, visible } from "./policy.ts";
import { AGENT_INSTRUCTIONS, callSignalsIpc, parseDurationMs, parseSignalArgs, runMcpServer, Signals } from "./signals.ts";
import type { HeldSummary } from "./gate.ts";
import { cursorCliWarning, describeFound, detect, NAMES, ORDER, type Found } from "./agents.ts";
import { folderOf } from "./work.ts";
import { versionWarning } from "./versions.ts";
import { applyChoice, applyFlags, applyGiven, capsFor, CAP_SHORT, CEILING_LABEL, chooseDocuments, chooseInteractively, chooseWaiting, choiceOf, DOCUMENTS_LABEL, effectiveCaps, openSessionsNote, RULES_LABEL, startingChoice, summary, WAIT_WORDS, waitKinds, type Choice } from "./choose.ts";
import { VERSION } from "./protocol.ts";
import { named, nameCommands } from "./wording.ts";
import { proxyAdvice, useSystemNetwork } from "./net.ts";
import { BRAIN, checkout, connectorJob, connectorRunning, launchFor, NO_SYSTEMD, Service, temporary, type ServiceState } from "./service.ts";
import { pidState } from "./claude/registry.ts";
import { loginService, stopLikeSigterm } from "./supervisor.ts";
import { hooksStatus, hooksUnavailable, installHooks, refreshGate, runHook, uninstallHooks } from "./claude/index.ts";
import type { Older } from "./contract.ts";
import { BuilderAdapter } from "./builders/adapter.ts";
import { builderFor, SERVERS } from "./builders/index.ts";
import { login as builderLogin, revoke as builderRevoke, TokenStore } from "./builders/oauth.ts";
import { installPiExtension, piAgentDir, piExtensionStatus, uninstallPiExtension } from "./pi/extension.ts";
import { runPiTurn } from "./pi/turn.ts";
import { runAcpTurn } from "./acp/turn.ts";
import { runCodexTurn } from "./codex/turn.ts";
import { runGrokTurn } from "./cursor/turn.ts";
import { copilotDir } from "./copilot/source.ts";
import { copilotExtensionStatus, installCopilotExtension, uninstallCopilotExtension, updateCopilotExtension } from "./copilot/extension.ts";
import { cursorDataDir } from "./cursor/paths.ts";
import { cursorHookStatus, installCursorHook, uninstallCursorHook } from "./cursor/editor.ts";
import { installOpenCodePlugin, openCodePluginStatus, uninstallOpenCodePlugin } from "./opencode/index.ts";
import { describe, maskedEmail, replaceFile } from "./util.ts";
import { openBrowser, opener } from "./browser.ts";
import { cancelWaiting, deviceOf, Schedules } from "./schedules.ts";
import { shownClock } from "../brain/src/zone.ts";
import { accent, ago, ask, bad, bold, Cancelled, cmd, confirm, dim, keys, mark, note, ok, say, secret, spinner, warn } from "./ui.ts";

const DEFAULT_ORIGIN = "https://10and2.selfdep.com";
/** Said once setup is done (and in the README): a computer asleep is offline. */
const AWAKE = "Keep this computer awake while you drive: closing a laptop's lid sleeps it, and takes it offline.";
/** The hosted 10 & 2 service's own addresses (production and staging). */
const SERVICE = [DEFAULT_ORIGIN, "https://10and2-stg.selfdep.com"];
/** Someone running their own brain needs to know which key to make (Jordan, 5 Nov: the CLI may say OpenAI). */
const OWN_KEY = "your OpenAI key"; // provider-name-ok: see above
const localAgentsList = () => ORDER.filter((a) => !isBuilder(a)).map((a) => NAMES[a]).join(", ");
const builderAgentsList = () => ORDER.filter((a) => isBuilder(a)).map((a) => NAMES[a]).join(", ");
const REACH_TEXT: Record<ReachAccess, string> = {
  off: "No agent messages",
  notify: "Updates only",
  ask: "Updates and questions",
  call: "Updates, questions and call requests",
};
const callSetting = (reach: ReachAccess) => reach === "call" ? "on" : "off";
const ringSettings = "On your phone, check Settings → Calls → Ring Me Back. A matching rule or watch is also required.";

const usage = () => `${bold("10and2")} ${VERSION} ${dim("·")} connects this computer's coding agents (${localAgentsList()}) and app builders (${builderAgentsList()}) to 10 & 2

  ${cmd("10and2 setup")}     connect this computer (opens your browser to approve it)
  ${cmd("10and2 status")}    whether it's connected, and what 10 & 2 can see and do here
  ${cmd("10and2 check")}     check that 10 & 2 can read one reply here (hosted accounts only, read only, no minutes)
  ${cmd("10and2 whoami")}    which 10 & 2 account it's signed in to
  ${cmd("10and2 agents")}    choose which coding agents to connect, and what 10 & 2 may do
  ${cmd("10and2 project")}   register a new project folder so it shows up on your phone (add, list, remove)
  ${cmd("10and2 features")}  list agent calls, linked documents and local checks
  ${cmd("10and2 features calls [on|off]")}  show or change whether agents here may request a call
  ${cmd("10and2 features reach [off|notify|ask|call]")}  choose what agents here may send
  ${cmd("10and2 features documents [on|off|project|all]")}  choose which linked documents to read
  ${cmd("10and2 features poll [seconds|default]")}  show or set how often to check for missed updates (default ${DEFAULT_POLL_SECONDS} seconds)
  ${cmd("10and2 revoke")}    disconnect this computer
  ${cmd("10and2 uninstall")} remove everything 10and2 added to this computer

For agents & scripts
  ${cmd("10and2 ask \"<question>\"")}   ask the user (add --call to request a ring)
  ${cmd("10and2 tell \"<one line>\"")}  send a one-line update (never rings)
  ${cmd("10and2 done \"<one line>\"")}  declare multi-step work finished (--yours, --held, --read, --call)
  ${cmd("10and2 wait <id>")}          wait for an --async ask
  ${cmd("10and2 cancel <id>")}        withdraw an open ask
  ${cmd("10and2 mcp")}                stdio MCP server over the local connector socket
  ${cmd("10and2 instructions")}       print short agent instructions for AGENTS.md / CLAUDE.md

More
  ${cmd("10and2 autostart on|off|status")}     start at login
  ${cmd("10and2 hooks install|uninstall|status")}  10 & 2 answers Claude Code's questions; updates are instant
  ${cmd("10and2 pi install|uninstall|status")}     10 & 2 reaches the Pi sessions you have open
  ${cmd("10and2 opencode install|uninstall|status")}  10 & 2 reaches the OpenCode sessions you have open
  ${cmd("10and2 copilot install|uninstall|status")}   10 & 2 reaches the Copilot CLI sessions you have open
  ${cmd("10and2 cursor install|uninstall|status")}    10 & 2 reaches the chats in the Cursor editor
  ${cmd("10and2 lovable login|logout|status")}      10 & 2 reaches your Lovable projects (signs in through your browser)
  ${cmd("10and2 v0 login|logout|status")}           10 & 2 reaches your v0 chats (signs in through your browser)
  ${cmd("10and2 run")}                         run in this terminal instead of at login
  ${cmd("10and2 token")}                       a token, for a brain you configure by hand

Setup options: --name=<what 10 & 2 calls it>  --worktree-base=<branch, or HEAD>  --documents=off|project|all  --yes  --no-autostart  --brain=<url>  --token (a brain of your own)
Choosing without a terminal: --agents=claude,pi  --off=codex  --read-only  --no-steer  --no-answer  --no-start  --no-follow-up  --no-tidy  --later=off|send|start  (--no-steer=codex: that agent only)
Settings: ${defaultPolicyPath()}

Your own brain ${dim(`(instead of your 10 & 2 account: ${OWN_KEY}, your computer)`)}
  ${cmd("10and2 brain setup")}                 run 10 & 2's brain on this computer ${dim("(--port=8790)")}
  ${cmd("10and2 brain status")}                whether it's running, and which computers it accepts
  ${cmd("10and2 brain add <name> <hash>")}     accept another computer ${dim("(set up there with --brain=<address> --token)")}
  ${cmd("10and2 brain remove <name>")}         stop accepting a computer
  ${cmd("10and2 brain autostart on|off|status")}
  ${cmd("10and2 brain run")}                   run it in this terminal instead of at login`;

const argv = process.argv.slice(2);
const flags = new Map(argv.filter((a) => a.startsWith("--")).map((a) => { const [k, ...v] = a.slice(2).split("="); return [k, v.length ? v.join("=") : "true"] as const; }));
const positional = argv.filter((a) => !a.startsWith("--"));
const [command, sub] = positional;
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
/** Why Claude Code's hooks can't be added here, or null (`hooksUnavailable`). */
const noHooks = () => { const why = hooksUnavailable(claudeDir()); return why && named(why); };
/** Adds Claude Code's hooks, or says why it can't. `gate`: with the one that holds a command on the list. */
const addHooks = async (gate = (readGuard() ?? ["?"]).length > 0) => {
  const why = noHooks();
  if (why) throw new Error(why);
  await installHooks(claudeDir(), hookCommand(), gate);
};
const statusFile = () => join(stateDirectory(), "status.json");
const fail = (s: string, code = 1) => { console.error(s); process.exitCode = code; };
/** The default account's host is left out of what's shown: it's the only one most people ever use. */
const hostOf = (origin: string) => new URL(origin).host;
/**
 * A key from pairing with a 10 & 2 account; a brain of your own takes a plain token instead (`--token`, `brain setup`).
 * Without a key (revoked, or one this account can't read), the address says which.
 */
const paired = (origin: string, secret?: string) => secret === undefined ? (managed()?.brain === origin || SERVICE.includes(origin)) : parseCredential(secret) !== null;
/** What this computer is connected to, given its key when there is one. */
const account = (origin: string, secret?: string) => !paired(origin, secret) ? `your brain at ${hostOf(origin)}`
  : origin === DEFAULT_ORIGIN ? "your 10 & 2 account" : `your 10 & 2 account at ${hostOf(origin)}`;

// `--help` or `-h` anywhere only prints the help: `10and2 setup --help` must never start a pairing.
const wantsHelp = command !== "hook" && (flags.has("help") || argv.includes("-h"));

/** The flags that choose agents and permissions without a terminal (choose.ts `applyFlags`). */
const CHOOSING = ["agents", "off", "no-steer", "no-answer", "no-start", "no-follow-up", "no-tidy", "read-only", "later", "documents"];
/** What each command takes after its name: at most how many words, and which flags. */
const TAKES: Record<string, { words: number; flags: string[] }> = {
  setup: { words: 0, flags: ["brain", "token", "name", "worktree-base", "yes", "no-autostart", "events", "choice", ...CHOOSING] },
  agents: { words: 0, flags: ["yes", "worktree-base", "events", "choice", ...CHOOSING] },
  app: { words: 1, flags: [] },
  project: { words: 2, flags: [] },
  features: { words: 2, flags: ["yes"] },
  run: { words: 0, flags: ["wait-for-credential", "fatal-exit", "service-name"] },
  status: { words: 0, flags: ["verbose"] },
  check: { words: 0, flags: [] },
  whoami: { words: 0, flags: [] },
  revoke: { words: 0, flags: ["yes"] },
  uninstall: { words: 0, flags: ["yes"] },
  autostart: { words: 1, flags: [] },
  hooks: { words: 1, flags: [] },
  pi: { words: 1, flags: [] },
  opencode: { words: 1, flags: [] },
  copilot: { words: 1, flags: [] },
  cursor: { words: 1, flags: [] },
  lovable: { words: 1, flags: ["yes"] },
  v0: { words: 1, flags: ["yes"] },
  "pi-turn": { words: 0, flags: [] },
  "acp-turn": { words: 0, flags: [] },
  "codex-turn": { words: 0, flags: [] },
  "grok-turn": { words: 0, flags: [] },
  "login-service": { words: 1, flags: ["managed-config", "service-name"] },
  brain: { words: 3, flags: ["port", "code", "name", "yes", "no-autostart", ...CHOOSING] },
  token: { words: 0, flags: [] },
};

/**
 * An argument the command wouldn't read, said before it does anything: `10and2 setup 10and2-stg.selfdep.com` once
 * paired with the default address, the word ignored. `hook` is Claude Code's and stays silent.
 */
function unread(): string | null {
  const takes = TAKES[command ?? ""];
  if (!takes || wantsHelp) return null;
  const word = positional[1 + takes.words];
  if (word !== undefined) {
    if (command === "setup") return `${cmd("10and2 setup")} doesn't take "${word}". To connect to 10 & 2 at another address: ${cmd(`10and2 setup --brain=${word}`)}`;
    return `${cmd(`10and2 ${command}`)} doesn't take "${word}". ${cmd("10and2 help")} lists what each command takes.`;
  }
  const flag = [...flags.keys()].find((f) => !takes.flags.includes(f));
  return flag === undefined ? null : `${cmd(`10and2 ${command}`)} has no ${cmd(`--${flag}`)}. ${cmd("10and2 help")} lists what each command takes.`;
}

/**
 * `--events`: 10 & 2 Connect runs this (mac/Sources/Connector.swift). Standard output is then only events, one JSON
 * object a line, and what a person would read at a terminal goes to standard error.
 */
const events = flags.has("events");
if (events) console.log = console.error;
const emit = (event: string, more: object = {}) => { if (events) process.stdout.write(JSON.stringify({ event, ...more }) + "\n"); };

// Claude Code's hooks, Pi's, Codex's and Grok Build's turns and local agent CLI commands talk only to this computer, and start often.
const SIGNAL_COMMANDS = new Set(["ask", "tell", "done", "wait", "cancel", "mcp", "instructions"]);
if (!["hook", "pi-turn", "codex-turn", "grok-turn", ...SIGNAL_COMMANDS].includes(command ?? "")) useSystemNetwork();

try {
  if (command === "login-service" && sub === "connector" && flags.has("managed-config")) {
    process.env.TENANDTWO_MANAGED_CONFIG = Buffer.from(flags.get("managed-config")!, "base64url").toString();
  }
  const config = managed();
  if ((command === "run" || command === "login-service") && flags.has("service-name") && flags.get("service-name") !== appName()) {
    // Exit successfully so the service manager leaves the other installation alone.
    console.log("The login service belongs to a different 10 & 2 installation. Run 10and2 setup for this installation.");
    process.exit(0);
  }
  if (config) {
    if (command === "brain" || (command === "login-service" && sub === "brain") || command === "token") throw new Error("Your organization requires pairing with its server.");
    if (process.env.TENANDTWO_TOKEN !== undefined) throw new Error("TENANDTWO_TOKEN is disabled by your organization.");
    // wait and cancel use --token for a local signal owner, never for a brain.
    if (flags.has("token") && command !== "wait" && command !== "cancel") throw new Error("--token is disabled by your organization.");
    for (const arg of argv) if (arg.startsWith("--brain=")) {
      const given = arg.slice("--brain=".length);
      requireOrigin(config, given.includes("://") ? given : `https://${given}`);
    }
    if (command === "status" || command === "whoami" || command === "check") say(`Managed by ${config.orgName ?? hostOf(config.brain)}`);
  }
  if (!wantsHelp && command && SIGNAL_COMMANDS.has(command)) {
    await runSignalCommand(command, argv.slice(1));
  } else {
  const refused = unread();
  if (refused) { fail(`${mark.bad} ${refused}`, 64); process.exit(); }
  switch (wantsHelp ? "help" : command) {
    case "setup": await setup(); break;
    case "agents": await agentsCommand(); break;
    case "app": await appState(); break; // 10 & 2 Connect runs this
    case "project": await projectCommand(); break;
    case "features": await featuresCommand(); break;
    case "run": await runConnector(); break;
    case "status": await status(); break;
    case "check": await setupCheck(); break;
    case "whoami": await whoami(); break;
    case "revoke": await revoke(); break;
    case "uninstall": await uninstall(); break;
    case "autostart": await autostart(); break;
    case "hook": await runHook(argv); break; // Claude Code runs this (bin/10and2.js loads hook.ts's bundle for it); it must stay silent
    case "hooks": await hooks(); break;
    case "pi": piCommand(); break;
    case "opencode": await openCodeCommand(); break;
    case "copilot": copilotCommand(); break;
    case "cursor": cursorCommand(); break;
    case "lovable": case "v0": await builderCommand(command as BuilderAgent); break;
    case "pi-turn": process.exitCode = await runPiTurn(); break; // the connector runs this; it must stay silent
    case "acp-turn": process.exitCode = await runAcpTurn(); break; // the connector runs this; it must stay silent
    case "codex-turn": process.exitCode = await runCodexTurn(); break; // the connector runs this; it must stay silent
    case "grok-turn": process.exitCode = await runGrokTurn(); break; // the connector runs this; it must stay silent
    // Windows runs this at login (service.ts runEntry); it must stay silent.
    case "login-service": {
      const job = [connectorJob(), BRAIN].find((j) => j.name === sub);
      if (job) await loginService(job); else process.exitCode = 64;
      break;
    }
    case "brain": await brain(); break;
    case "token": {
      const token = randomBytes(32).toString("base64url");
      say(`TENANDTWO_TOKEN=${token}\ntokenSha256=${sha256(token)}`);
      break;
    }
    case "version": case "-v": say(VERSION); break;
    case undefined: case "help": case "-h":
      if (flags.has("version")) say(VERSION);
      else if (command === undefined && !flags.has("help") && !readPolicyFile()) say(`${usage()}\n\nNot connected yet: start with ${cmd("10and2 setup")}.`);
      else say(usage());
      break;
    default: fail(`There's no "${command}" command. ${cmd("10and2 help")} lists them.`, 64);
  }
  }
} catch (e) {
  emit("error", { text: e instanceof Cancelled ? "Cancelled." : describe(e), ...(e instanceof Cancelled ? { cancelled: true } : {}) });
  if (e instanceof Cancelled) fail("Cancelled.", 130);
  else fail(`${mark.bad} ${describe(e)}`);
}

function readPolicyFile(): any | null {
  const path = defaultPolicyPath();
  if (!existsSync(path)) return null;
  let raw;
  try { raw = JSON.parse(readSettings(path)); } catch { throw new Error(`${path} isn't JSON; fix or remove it, then run setup again.`); }
  const config = managed();
  if (config && raw?.brain && command !== "setup") requireOrigin(config, raw.brain);
  return raw;
}
function writePrivate(path: string, text: string) {
  // The mode is only a new folder's: one already there keeps its own until it's set.
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  chmodSync(join(path, ".."), 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  replaceFile(tmp, path);
}
function where(s: Store) {
  const file = join(configDirectory(), "credentials.json");
  return s === "keychain" ? "your login Keychain" : s === "libsecret" ? "your keyring (libsecret)" : s === "dpapi" ? `${file} (encrypted for your Windows account)` : `${file} (only you can read it)`;
}
/**
 * Said when a job set to start at login wasn't (re)started now, from a terminal run as administrator: one that already
 * runs keeps running as it was. `again` (re)starts it. Signing in again is said first: with the built-in Administrator
 * account, or UAC off, every terminal runs as one.
 */
function startsAtSignIn(s: ServiceState, ...again: string[]) {
  const sooner = `sign out and back in, or run ${words(again.map(cmd))} in a terminal that isn't run as administrator.`;
  if (s.running) warn(`Starts at login, and keeps running as it was until your next sign-in: this terminal runs as administrator. To restart it sooner, ${sooner}`);
  else warn(`Starts at your next sign-in, not now: this terminal runs as administrator. To start it sooner, ${sooner}`);
}

async function setup() {
  const existing = readPolicyFile();
  const given = flags.get("brain");
  // A brain of your own has no website to approve this computer on: it accepts a token's hash instead.
  const byToken = flags.has("token");
  if (byToken && !given) throw new Error(`${cmd("--token")} is for a brain you run yourself: give its address too, ${cmd("--brain=https://…")}.`);
  const origin = managed()?.brain ?? (given ? originOf(given.includes("://") ? given : `https://${given}`) : existing?.brain ? originOf(existing.brain) : DEFAULT_ORIGIN);
  if (!byToken && !flags.has("no-autostart") && temporary(launch())) {
    const again = "10and2 setup" + (given && !managed() ? ` --brain=${origin}` : "");
    throw new Error(`This temporary copy can't start at login. Install 10and2 with ${cmd("npm i -g 10and2")} or your organization's installer. Then run ${cmd(again)}.`);
  }
  const creds = new Credentials({ runner: managed() ? runWithin(30_000) : undefined });
  const had = await creds.load(origin);
  if (had && readStatus()?.fatal) {
    // Its key is still here, but 10 & 2 refused it (revoked on the website, or set up again elsewhere): forgetting it
    // is what connects it again.
    bad(`This computer was disconnected from ${account(origin, had.secret)}${readStatus()?.error ? ` (${readStatus().error})` : ""}.`);
    say(`  To connect it again: ${cmd("10and2 revoke")}, then ${cmd("10and2 setup")}.`);
    process.exitCode = 1;
    return;
  }
  if (had) {
    say(`This computer already has a key for ${account(origin, had.secret)}.\n`);
    const st = readStatus();
    if (paired(origin, had.secret) && !flags.has("no-autostart")) {
      if (!existing?.brain || originOf(existing.brain) !== origin) {
        throw new Error(`The saved settings don't match this key. Restore ${defaultPolicyPath()} before starting this connection.`);
      }
      // Keep the pairing if installing its service failed. An old personal service can
      // own a working managed link, so migrate it even if status currently says linked.
      if (!running(st) || await new Service().needsMigration()) await startConnector(origin, had.secret, false);
      else if (!st.linked) process.exitCode = 1;
    }
    await status();
    say(`\n${cmd("10and2 agents")} changes agents and permissions; ${cmd("10and2 features")} toggles opt-in features; ${cmd("10and2 revoke")} disconnects it.`);
    return;
  }

  say(`${bold("10 & 2")} ${dim("·")} connect this computer\n`);
  const proxy = proxyAdvice();
  if (proxy) warn(proxy);
  const { found, choice } = await chooseAgents("10and2 setup", existing);
  const policy = withDocuments(withWaiting(await policyFor(origin, existing, choice), await waitingFor(existing, choice, found)), await documentsFor(existing));
  const name = await machineName();
  if (byToken && !validName(name)) throw new Error(`Your brain can't call it "${name}": start with a letter or digit (${cmd("--name=")}).`);
  await creds.preflight();
  say();
  const approval = byToken ? null : await approve(origin, name);
  const credential = approval?.credential ?? randomBytes(32).toString("base64url");
  // Seconds on Windows, where it's encrypted through PowerShell.
  const saving = spinner("Saving its key");
  let store: Store;
  try {
    store = await creds.save(origin, credential);
    writePrivate(defaultPolicyPath(), JSON.stringify(policy, null, 2) + "\n");
  } catch (e) {
    saving.clear();
    // The store can lock after the preflight. This approval has already created a device.
    // Revoke only its new key, without touching another setup's service or pairing.
    if (!byToken) {
      const removed = await revokePairing(origin, credential).catch(() => null);
      if (!removed?.ok) warn(`Couldn't confirm removal. Remove ${name} on your account page before trying again.`);
    }
    try {
      if ((await creds.load(origin))?.secret === credential) await creds.delete(origin);
    } catch { warn("Couldn't clear the new key. Check your credential store before trying again."); }
    throw e;
  }
  saving.clear();
  emit("approved");
  if (byToken) {
    ok(`Made its key ${dim(`· in ${store === "file" ? "a file only you can read" : where(store)}`)}`);
    say(`\n  On your brain's computer, run this so it accepts this one:`);
    say(`    ${cmd(`10and2 brain add ${name} ${sha256(credential)}`)}\n`);
  } else ok(`Approved ${dim(`· its key is in ${store === "file" ? "a file only you can read" : where(store)}`)}`);
  await offerHelpers(choice);

  await startConnector(origin, credential, byToken);
  if (managed() || readStatus()?.effective) note(`Run ${cmd(temporary(launch()) ? "npx 10and2 status" : "10and2 status")} while connected to see what your organization allows.`);
  else canDo(policy, choice, found);
  if (approval && !temporary(launch())) offerCheck(origin, approval.page);
  note(dim(AWAKE));
}

async function startConnector(origin: string, credential: string, byToken: boolean) {
  const service = new Service();
  const login = await startAtLogin(service, "Keep it connected, starting at login?", "10and2 autostart on");
  // From a terminal run as administrator, one already running isn't restarted with the new key: nothing to wait for.
  const started = login?.running === true && !login.elevated;
  // A brain of your own accepts this computer only once it's been added there.
  if (started && !byToken) await connected(origin, credential);
  else if (started) note(`It connects once your brain accepts it; ${cmd("10and2 status")} says when.`);
  // From a terminal run as administrator, startAtLogin has said when it starts, and how to start it sooner.
  else if (!login?.elevated) {
    const l = launch();
    if (temporary(l)) note(`Keep ${cmd("npx 10and2 run")} open in a terminal to connect.`);
    else if (service.unavailable(l)) note(`Keep ${cmd("10and2 run")} open in a terminal to connect.`);
    else note(`To connect, keep ${cmd("10and2 run")} open in a terminal or run ${cmd("10and2 autostart on")}.`);
  }
}

/**
 * Which coding agents are here, which of them to connect, and what Driver may do with them: the two screens at a
 * terminal (docs/launch/mockups/connector-setup), else everything found and allowed, narrowed by flags. Refuses when no
 * agent is found or every one is switched off, since there'd be nothing to connect.
 */
async function chooseAgents(again: string, existing: any | null): Promise<{ found: Found[]; choice: Choice }> {
  const found = await detect();
  const cursorMissing = cursorCliWarning();
  if (!found.some((f) => f.installed)) {
    if (cursorMissing) warn(cursorMissing);
    const locals = ORDER.filter((a) => !isBuilder(a)).map((a) => NAMES[a]);
    const localText = `${locals.slice(0, -1).join(", ")} or ${locals[locals.length - 1]}`;
    const builderLogins = BUILDERS.map((a) => cmd(`10and2 ${a} login`)).join(" or ");
    throw new Error(`No coding agent 10 & 2 works with is on this computer (${localText}), and neither Lovable nor v0 is signed in. Install a coding agent, or run ${builderLogins}, then run ${cmd(again)} again.`);
  }
  const starting = startingChoice(existing, found);
  let choice = applyFlags(flags.has("choice") ? applyGiven(starting, flags.get("choice")!, found) : starting, flags, found);
  if (!flags.has("yes") && process.stdin.isTTY && process.stdout.isTTY) choice = await chooseInteractively(found, choice);
  else {
    // Git Bash's own window (mintty) gives a program pipes, not a terminal, so nothing can be asked there.
    if (!flags.has("yes") && process.platform === "win32" && process.env.MSYSTEM) warn(`Git Bash can't show the choices here, so the defaults apply. To choose, run ${cmd(again)} in PowerShell or Windows Terminal.`);
    for (const f of found) (f.installed && choice.on[f.agent] ? ok : note)(f.installed && choice.on[f.agent] ? `${f.name} ${dim(`· ${describeFound(f)}`)}` : dim(`${f.name} ${f.installed ? "· off" : f.hint ? `· ${f.hint}` : "not found"}`));
  }
  if (!AGENTS.some((a) => choice.on[a])) throw new Error(`Every coding agent is switched off, so there's nothing to connect. Run ${cmd(again)} again and switch one on.`);
  warnOld(found.filter((f) => choice.on[f.agent]));
  const cursorWarn = cursorCliWarning(process.env, choice.on.cursor);
  if (cursorWarn) warn(cursorWarn);
  return { found, choice };
}

/** An agent older than what Driver needs, and how to update it (versions.ts). */
function warnOld(found: Found[]) {
  for (const f of found) {
    const w = f.installed ? versionWarning(f.agent, f.name, f.version) : null;
    if (w) warn(w.replace(/: (\S.*)$/, (_, c: string) => `: ${cmd(c)}`));
  }
}

/**
 * A policy the user already has is kept, pointed at this brain; a new one lets 10 & 2 see and do everything the spoken
 * readback and "yes" allow, which is what setup promised. Either way, with T3 Code, where its new worktrees start is
 * asked when the policy doesn't say. Written once the computer is approved.
 */
async function policyFor(origin: string, existing: any, choice: Choice) {
  const policy: any = applyChoice(existing ? { ...existing, brain: linkUrl(origin) } : { brain: linkUrl(origin), projects: "*" }, choice);
  if (choice.on.t3 && policy.worktreeBase === undefined) policy.worktreeBase = await worktreeBase();
  parsePolicy(JSON.stringify(policy));
  return policy;
}

/**
 * Commands that wait (docs/launch/engine.md §11 stage 4; Fable's 4-H1): which commands an agent waits on until the user
 * lets them run from the phone. Asked at a terminal with Claude Code on (the only agent that holds one, with T3 Code's
 * Claude threads); otherwise the list stays as it is, so nothing is ever added without its owner choosing it here.
 */
async function waitingFor(raw: any, choice: Choice, found: Found[]): Promise<string[] | undefined> {
  const current: string[] | null = Array.isArray(raw?.guard) ? raw.guard : null;
  if (!choice.on.claude || flags.has("yes") || !process.stdin.isTTY || !process.stdout.isTTY) return current ?? undefined;
  const guard = await chooseWaiting(current, choice.on);
  if (guard.length) note(dim(WAIT_WORDS.phone));
  const open = guard.length ? openSessionsNote(found.find((f) => f.agent === "claude")?.version ?? null) : null;
  if (open) note(dim(open));
  return guard;
}
/** The policy with its list as chosen; none chosen (never asked) leaves the file without one. */
function withWaiting(policy: any, guard: string[] | undefined) {
  const out = { ...policy };
  if (guard) out.guard = guard; else delete out.guard;
  return out;
}

/**
 * Linked documents: opt-in reading of prose docs linked by agent replies (plans, design docs). Asked on its own
 * screen at a terminal in `setup` and `agents` (with an explanation and example); off unless chosen or passed via `--documents`.
 */
async function documentsFor(raw: any): Promise<DocumentAccess | undefined> {
  if (flags.has("documents")) {
    const v = flags.get("documents")!;
    if (!DOCUMENT_MODES.includes(v as DocumentAccess)) throw new Error(`--documents takes ${DOCUMENT_MODES.join(", ")}.`);
    return v as DocumentAccess;
  }
  const current: DocumentAccess | null = DOCUMENT_MODES.includes(raw?.documents) ? raw.documents : null;
  if (flags.has("yes") || !process.stdin.isTTY || !process.stdout.isTTY) return current ?? undefined;
  return chooseDocuments(current);
}
function withDocuments(policy: any, documents: DocumentAccess | undefined) {
  const out = { ...policy };
  if (documents !== undefined) out.documents = documents; else delete out.documents;
  return out;
}

/** A branch fetched from origin by default: a checkout left on older work would otherwise start every new thread stale. */
async function worktreeBase() {
  const wanted = flags.get("worktree-base") ?? (flags.has("yes") ? "main"
    : await ask(`New T3 Code worktrees start from the latest of which branch on origin? ${dim(`(${bold("HEAD")}: whatever each project's checkout is on)`)}`, "main"));
  if (!validBase(wanted)) throw new Error(`"${wanted}" isn't a branch name; give one, such as ${cmd("main")}, or ${cmd("HEAD")}.`);
  return wanted;
}
function baseText(base: string) {
  return base === "HEAD" ? "whatever the project's checkout is on" : `the latest ${base} on origin`;
}

async function machineName() {
  const wanted = flags.get("name") ?? (flags.has("yes") ? defaultName() : await ask("What should 10 & 2 call this computer?", defaultName()));
  // 10 & 2 keeps a machine's name to one word (it's part of every thread's id); say so rather than change it quietly.
  const name = oneWord(wanted);
  if (name !== wanted) say(`    ${dim(`It'll be ${bold(name)}: one word, so it can name your threads.`)}`);
  return name;
}

/**
 * Offers to start a job at login (unless --no-autostart; --yes accepts): what installing it gave, or null when it wasn't installed.
 * `again` are the commands that start it now (and whatever is installed after it) when a terminal run as administrator didn't.
 */
async function startAtLogin(service: Service, question: string, ...again: string[]): Promise<ServiceState | null> {
  if (flags.has("no-autostart") || !service.supported) return null;
  const l = launch();
  const why = service.unavailable(l);
  // On Linux without a service manager, pairing is complete and the user runs it
  // in a terminal. A failed install on a supported machine still fails setup.
  if (why) { warn(why); if (why !== NO_SYSTEMD) process.exitCode = 1; return null; }
  if (!flags.has("yes") && !await confirm(question, true)) return null;
  // Paired by now: a service that can't be set up is said, and setup goes on.
  let s: ServiceState;
  try { s = await service.install(l); } catch (e) { warn(describe(e)); process.exitCode = 1; return null; }
  if (s.elevated) startsAtSignIn(s, ...again);
  else if (s.running) ok("Starts at login");
  else { warn(`Installed at ${s.where}, but it isn't running: see ${s.logs}`); process.exitCode = 1; }
  if (s.note) note(s.note);
  return s;
}

function canDo(policy: any, choice: Choice, found: Found[]) {
  say();
  for (const line of summary(choice, found)) say(`  ${line}`);
  if (policy.projects !== "*") say(`  It sees ${seesText(policy)}.`);
  if (choice.on.t3 && choice.caps.start_work) say(`  New T3 Code worktrees start from ${baseText(policy.worktreeBase ?? "HEAD")}.`);
  if (policy.documents && policy.documents !== "off") say(`  Linked documents: ${DOCUMENTS_LABEL[policy.documents as DocumentAccess]}.`);
  if (choice.caps.steer && AGENTS.some((a) => choice.on[a] && a !== "t3" && !isBuilder(a))) say(`  ${dim("Messages reach a session open in a terminal between its steps, or as its next turn.")}`);
  say(`  ${dim(`${cmd("10and2 agents")} changes this.`)}`);
}

/**
 * `10and2 agents`: the same two screens as setup, on this computer's settings, without pairing again; saved, and the
 * connector restarted if it runs at login so the change applies at once.
 */
async function agentsCommand() {
  const raw = readPolicyFile();
  if (!raw) throw new Error(`This computer isn't set up yet: ${cmd("10and2 setup")} connects it.`);
  const { found, choice } = await chooseAgents("10and2 agents", raw);
  const next: any = withDocuments(withWaiting(applyChoice(raw, choice), await waitingFor(raw, choice, found)), await documentsFor(raw));
  if (choice.on.t3 && next.worktreeBase === undefined) next.worktreeBase = await worktreeBase();
  parsePolicy(JSON.stringify(next));
  writePrivate(defaultPolicyPath(), JSON.stringify(next, null, 2) + "\n");
  ok(`Saved ${dim(`· ${defaultPolicyPath()}`)}`);
  await offerHelpers(choice);
  say();
  if (managed() || readStatus()?.effective) note(`These are your local choices. ${cmd("10and2 status")} shows what your organization allows.`);
  for (const line of summary(choice, found)) say(`  ${line}`);
  if (next.documents && next.documents !== "off") say(`  Linked documents: ${DOCUMENTS_LABEL[next.documents as DocumentAccess]}.`);
  const service = new Service();
  if (service.supported && (await service.state()).running) { await service.restart(); ok("The connector restarted with it"); }
  else note(dim(`It applies when the connector next starts (${cmd("10and2 run")}, or ${cmd("10and2 autostart on")}).`));
}

/**
 * `10and2 project [add [path] | remove [path] | list]`: explicitly register project folders so brand-new or empty
 * git/jj folders show up under New thread on the phone before any agent session has run in them.
 */
async function projectCommand() {
  const raw = readPolicyFile();
  if (!raw) throw new Error(`This computer isn't set up yet: ${cmd("10and2 setup")} connects it.`);
  const policy = parsePolicy(JSON.stringify(raw));
  const action = sub ?? "list";
  const existing: string[] = Array.isArray(raw.registeredProjects) ? [...raw.registeredProjects] : [];
  const keyOf = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  const restartOrNote = async () => {
    const service = new Service();
    if (service.supported && (await service.state()).running) { await service.restart(); ok("The connector restarted with it"); }
    else note(dim(`It applies when the connector next starts (${cmd("10and2 run")}, or ${cmd("10and2 autostart on")}).`));
  };
  if (action === "list") {
    if (!existing.length) {
      say(`No registered projects yet. Run ${cmd("10and2 project add [path]")} inside a project folder so it shows up under New thread on your phone.`);
      return;
    }
    say("Registered projects");
    for (const entry of existing) {
      const resolved = resolvePath(expandPath(entry));
      let state = "";
      try {
        if (!statSync(resolved).isDirectory()) state = ` ${dim("(not a folder)")}`;
        else if (!visible(policy, resolved)) state = ` ${dim("(outside visible projects)")}`;
      } catch { state = ` ${dim("(missing)")}`; }
      note(`${bold(basename(resolved))} ${dim(`· ${entry}`)}${state}`);
    }
    return;
  }
  if (action === "add") {
    const input = positional[2]?.trim() || process.cwd();
    const resolved = resolvePath(expandPath(input));
    if (!existsSync(resolved)) throw new Error(`Folder "${resolved}" doesn't exist.`);
    if (!statSync(resolved).isDirectory()) throw new Error(`"${resolved}" isn't a folder.`);
    const dir = realpathSync(resolved);
    if (!visible(policy, dir)) throw new Error(`"${dir}" is outside the folders 10 & 2 may see (${defaultPolicyPath()}). Add it to "projects" there, or set "projects" to "*".`);
    const already = existing.some((p) => keyOf(realpathOr(resolvePath(expandPath(p)))) === keyOf(dir));
    if (already) {
      ok(`${bold(basename(dir))} is already registered ${dim(`· ${dir}`)}`);
      note(`It appears as ${bold(basename(dir))} (${folderOf(dir)}) under New thread on your phone.`);
      return;
    }
    const next = { ...raw, registeredProjects: [...existing, dir] };
    parsePolicy(JSON.stringify(next));
    writePrivate(defaultPolicyPath(), JSON.stringify(next, null, 2) + "\n");
    ok(`Added ${bold(basename(dir))} ${dim(`· ${dir}`)}`);
    note(`It will appear as ${bold(basename(dir))} (${folderOf(dir)}) under New thread on your phone.`);
    if (!policy.actions.includes("start_work")) warn(`Starting new work is currently off on this computer. Run ${cmd("10and2 agents")} to allow starting new work.`);
    await restartOrNote();
    return;
  }
  if (action === "remove") {
    const input = positional[2]?.trim() || process.cwd();
    const resolved = resolvePath(expandPath(input));
    const targetReal = realpathOr(resolved);
    const idx = existing.findIndex((p) => {
      const exp = resolvePath(expandPath(p));
      const realP = realpathOr(exp);
      return keyOf(p) === keyOf(input) || keyOf(exp) === keyOf(resolved) || keyOf(realP) === keyOf(targetReal);
    });
    if (idx < 0) throw new Error(`"${input}" isn't a registered project. ${cmd("10and2 project list")} shows them.`);
    const [removed] = existing.splice(idx, 1);
    const next = { ...raw };
    if (existing.length) next.registeredProjects = existing;
    else delete next.registeredProjects;
    parsePolicy(JSON.stringify(next));
    writePrivate(defaultPolicyPath(), JSON.stringify(next, null, 2) + "\n");
    ok(`Removed ${bold(basename(removed!))} ${dim(`· ${removed}`)}`);
    await restartOrNote();
    return;
  }
  throw new Error(`${cmd("10and2 project")} takes add, remove or list.`);
}

/** Change one setting without running setup again. Restart a running login service so it picks up the change. */
async function saveFeature(next: object, message: string) {
  parsePolicy(JSON.stringify(next));
  writePrivate(defaultPolicyPath(), JSON.stringify(next, null, 2) + "\n");
  ok(`${message} ${dim(`· saved ${defaultPolicyPath()}`)}`);
  const service = new Service();
  if (service.supported && (await service.state()).running) {
    if (await service.restart()) ok("The connector restarted with it");
    else warn(`The login service didn't confirm a restart. Run ${cmd("10and2 autostart on")} to apply the saved setting.`);
  } else note(dim(`It applies when the connector next starts (${cmd("10and2 run")}, or ${cmd("10and2 autostart on")}).`));
}

function pollText(seconds = DEFAULT_POLL_SECONDS) {
  return `every ${plural(seconds, "second")}`;
}

function settledText(days: SettledDays = DEFAULT_SETTLED_DAYS) {
  return days === "all" ? "however old" : `active in the last ${plural(days, "day")}`;
}

/** Show the saved choice separately when a running service has a different limit. */
function agentCalls(saved: ReachAccess, running: { reach?: unknown; cliReady?: boolean; orgReachLimited?: boolean } | null, list = false) {
  const active = REACH_MODES.find((mode) => mode === running?.reach) ?? saved;
  const value = active !== "off" && running?.cliReady === false ? "unavailable" : callSetting(active);
  if (list) note(`${"calls".padEnd(12)} ${value}  Agent calls from this computer (ask --call, done --call)`);
  else note(`Agent calls  ${value} locally · ${cmd("10and2 features calls")}`);
  if (active !== saved) note(`Running with reach ${active}${running?.orgReachLimited ? " under your organization's policy" : ""}. Saved here: ${saved}.`);
}

/** `10and2 features [list | <feature> [value]]` */
async function featuresCommand() {
  const raw = readPolicyFile();
  if (!raw) throw new Error(`This computer isn't set up yet: ${cmd("10and2 setup")} connects it.`);
  const [, feat, val] = positional;
  // Validate the replacement so even a bad hand-edited interval can be reset from the CLI.
  if (feat === "poll") {
    const next = { ...raw };
    if (val === "default") delete next.pollSeconds;
    else if (val !== undefined) {
      const seconds = Number(val);
      if (!/^\d+$/.test(val) || !validPollSeconds(seconds)) {
        throw new Error(`${cmd("10and2 features poll")} takes a whole number of seconds from 1 to ${MAX_POLL_SECONDS}, or default.`);
      }
      next.pollSeconds = seconds;
    }
    if (next.pollSeconds !== raw.pollSeconds) return saveFeature(next, `Local checks set to run ${pollText(next.pollSeconds)}`);
    const policy = parsePolicy(JSON.stringify(raw));
    say(`Local checks for missed updates are set to run ${pollText(policy.pollSeconds)}${raw.pollSeconds === undefined ? " (default)" : ""}.`);
    return;
  }
  // How far back settled threads go (docs/launch/connector-threads.md). Open threads don't depend on it.
  if (feat === "settled") {
    const next = { ...raw };
    if (val === "default") delete next.settledDays;
    else if (val !== undefined) {
      const days = val === "all" ? val : /^\d+$/.test(val) ? Number(val) : NaN;
      if (!validSettledDays(days)) throw new Error(`${cmd("10and2 features settled")} takes a whole number of days from 1 to ${MAX_SETTLED_DAYS}, all or default.`);
      next.settledDays = days;
    }
    if (next.settledDays !== raw.settledDays) return saveFeature(next, `10 & 2 sees open threads, and settled ones ${settledText(next.settledDays)}`);
    const policy = parsePolicy(JSON.stringify(raw));
    say(`10 & 2 sees open threads, and settled ones ${settledText(policy.settledDays)}${raw.settledDays === undefined ? " (default)" : ""}.`);
    note("A message, a reply or opening a thread in T3 Code counts as activity, so an old thread comes back when you use it.");
    if (AGENTS.some((a) => a !== "t3" && policy[a])) note("Sessions outside T3 Code go back 14 days at most.");
    return;
  }
  const policy = parsePolicy(JSON.stringify(raw));
  const reach = reachOf(policy);
  const showList = (all = true) => {
    const st = readStatus();
    const active = running(st) ? st : null;
    say(all ? "Features" : "Agent calls");
    agentCalls(reach, active, true);
    note(`${"reach".padEnd(12)} ${reach}  ${REACH_TEXT[reach]} (saved on this computer)`);
    if (all) {
      const saved = policy.documents ?? "off";
      const effective: Policy | undefined = active?.linked && active.brain === originOf(policy.brain) ? active.effective : undefined;
      const mode = effective ? effective.documents ?? "off" : saved;
      note(`${"documents".padEnd(12)} ${mode === "off" ? dim("off") : `on (${DOCUMENTS_LABEL[mode]})`}  Read prose docs linked by agent replies (plans, design docs)`);
      if (mode !== saved) note(`Your organization limits document access. This computer has ${DOCUMENTS_LABEL[saved]} saved.`);
      else if (!effective && (managed() || st?.effective)) note("These are local settings. Connect to your organization to check the permissions in use.");
      note(`${"poll".padEnd(12)} ${pollText(policy.pollSeconds)}  Check locally for missed updates`);
      note(`${"settled".padEnd(12)} ${settledText(policy.settledDays)}  Which settled threads 10 & 2 sees, besides open ones`);
    }
    say();
    note(`Change agent calls here with ${cmd("10and2 features calls on")} or ${cmd("10and2 features calls off")}.`);
    note(ringSettings);
    note(`Choose what agents may send with ${cmd("10and2 features reach")} (off / notify / ask / call).`);
    if (all) note(`Other settings: ${cmd("10and2 features documents on")} · ${cmd("10and2 features poll <seconds>")} · ${cmd("10and2 features settled <days>")}.`);
  };
  if (feat === undefined || feat === "list") { showList(); return; }
  if (feat === "calls" || feat === "reach") {
    if (val === undefined) { showList(false); return; }
    if (feat === "calls" && val !== "on" && val !== "off") throw new Error(`${cmd("10and2 features calls")} takes on or off.`);
    // Turning calls off must never enable questions or updates that were already blocked.
    const next = feat === "calls" ? (val === "on" ? "call" : reach === "call" ? "ask" : reach) : REACH_MODES.find((mode) => mode === val);
    if (!next) throw new Error(`${cmd("10and2 features reach")} takes off, notify, ask or call.`);
    if (next === reach) { showList(false); return; }
    await saveFeature({ ...raw, reach: next }, `Agent calls ${callSetting(next)} locally · ${REACH_TEXT[next]}`);
    if (next === "call") note(ringSettings);
    return;
  }
  if (feat !== "documents") {
    throw new Error(`Unknown feature "${feat}". Available features: calls, reach, documents, poll, settled.`);
  }
  let nextMode: DocumentAccess;
  if (val !== undefined) {
    if (val === "on") nextMode = "all";
    else if (DOCUMENT_MODES.includes(val as DocumentAccess)) nextMode = val as DocumentAccess;
    else throw new Error(`${cmd("10and2 features documents")} takes on, off, project or all.`);
  } else if (!process.stdin.isTTY || !process.stdout.isTTY) {
    showList();
    return;
  } else {
    const current: DocumentAccess | null = DOCUMENT_MODES.includes(raw.documents) ? raw.documents : null;
    nextMode = await chooseDocuments(current);
  }
  return saveFeature(withDocuments(raw, nextMode), `Linked documents: ${DOCUMENTS_LABEL[nextMode]}`);
}

/**
 * What each connected agent needs for Driver to answer its questions and reach its open sessions (Claude Code's hooks,
 * the Pi extension), asked for once. Each edits the agent's own settings, so it's only added here, when asked, or by
 * its own command; off a terminal, or with --yes, they're added.
 */
async function offerHelpers(choice: Choice) {
  const wants = (a: Agent) => choice.on[a] && choice.caps.follow_up && !(choice.off[a] ?? []).includes("follow_up");
  const helpers: { name: string; add: () => Promise<void>; undo: string }[] = [];
  // A list that can't be read is taken as one, so the hook that holds it stays (it fails closed).
  const hooked = await hooksStatus(claudeDir()).catch(() => null), gate = (readGuard() ?? ["?"]).length > 0;
  // Where Claude Code can't run them (no Git Bash on Windows), they're never added, and setup says why.
  const unavailable = noHooks();
  if (wants("claude") && !hooked?.installed) {
    if (unavailable) note(dim(unavailable));
    else helpers.push({ name: "Claude Code hooks", undo: "10and2 hooks uninstall", add: () => addHooks(gate) });
  } else if (hooked?.installed && hooked.gate !== gate && !unavailable) {
    // Commands that wait: the hook that holds one, only while the list has something on it.
    await addHooks(gate);
    ok(gate ? "Claude Code's commands on your list now wait for you" : "Claude Code's commands no longer wait");
  }
  if (wants("pi") && piExtensionStatus(piAgentDir()).state !== "installed") {
    helpers.push({ name: "Pi extension", undo: "10and2 pi uninstall", add: async () => { installPiExtension(piAgentDir()); } });
  }
  if (wants("opencode") && !(await openCodePluginStatus().catch(() => null))?.current) {
    helpers.push({ name: "OpenCode plugin", undo: "10and2 opencode uninstall", add: async () => { await installOpenCodePlugin(); } });
  }
  if (wants("cursor") && existsSync(cursorDataDir()) && cursorHookStatus(cursorDataDir()) !== "installed") {
    helpers.push({ name: "Cursor hook", undo: "10and2 cursor uninstall", add: async () => { installCursorHook(cursorDataDir()); } });
  }
  await offerCopilotExtension(wants("copilot"));
  if (!helpers.length) return;
  const names = helpers.map((h) => h.name).join(" and ");
  if (!flags.has("yes") && !await confirm(`Let 10 & 2 answer questions and reach open sessions? It adds the ${names}`, true)) {
    note(dim(`Not added. ${helpers.map((h) => cmd(h.undo.replace("uninstall", "install"))).join(" and ")} adds ${helpers.length > 1 ? "them" : "it"} later.`));
    return;
  }
  for (const h of helpers) {
    try { await h.add(); ok(`${h.name} added ${dim(`· ${cmd(h.undo)} removes ${h.name.endsWith("s") ? "them" : "it"}`)}`); }
    catch (e) { warn(`Couldn't add the ${h.name} (${describe(e)}). ${cmd(h.undo.replace("uninstall", "install"))} tries again.`); }
  }
}

/**
 * Copilot's extension, asked for on its own: Copilot loads extensions only with that setting of its on, which lets it
 * load any others too, so it's never added without a yes here (not with --yes, nor off a terminal).
 */
async function offerCopilotExtension(wanted: boolean) {
  let state;
  try { state = copilotExtensionStatus(copilotDir()).state; } catch { return; }
  if (!wanted || state === "installed" || state === "foreign") return;
  const later = `${cmd("10and2 copilot install")} adds it later.`;
  if (flags.has("yes") || !process.stdin.isTTY) { note(dim(`10 & 2 reaches open Copilot CLI sessions with its Copilot extension, which needs extensions turned on in Copilot: ${later}`)); return; }
  if (!await confirm("Let 10 & 2 send to Copilot CLI sessions you have open, and answer their questions? It adds 10and2's Copilot extension and turns on extensions in Copilot", true)) {
    note(dim(`Not added. ${later}`)); return;
  }
  try { installCopilotExtension(copilotDir()); ok(`Copilot extension added ${dim(`· restart any open Copilot · ${cmd("10and2 copilot uninstall")} removes it`)}`); }
  catch (e) { warn(`Couldn't add the Copilot extension (${describe(e)}). ${cmd("10and2 copilot install")} tries again.`); }
}

function sha256(s: string) { return createHash("sha256").update(s).digest("hex"); }

function defaultName() { return oneWord(hostname().replace(/\.(local|lan|home)$/i, "")); }
/** As the cloud names machines (cloud/src/links.ts machineName), before it adds a number to a name already taken. */
function oneWord(name: string) { return name.normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "computer"; }

/** Shows the code, opens the browser and waits for the approval: Enter opens the page again; at a terminal, an expired code can be renewed. */
async function approve(origin: string, name: string) {
  for (;;) {
    const controller = new AbortController();
    let url = "";
    const stopKeys = keys(() => { if (url) openBrowser(url); }, () => controller.abort());
    const onSigint = () => controller.abort();
    process.once("SIGINT", onSigint);
    let wait: ReturnType<typeof spinner> | undefined;
    let waiting = "";
    try {
      const credential = await pair(origin, { name, platform: process.platform }, {
        ...(managed() ? { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) } : {}),
        signal: controller.signal,
        show: (p) => {
          url = p.verificationUrl;
          say(`  Approve ${bold(name)} in your browser, signed in to 10 & 2:`);
          say(`    ${accent(p.verificationUrl)}`);
          say(`    The page should show the code ${bold(p.userCode)}.\n`);
          // 10 & 2 Connect opens the page itself, and has a button that opens it again.
          if (events) emit("approve", { url: p.verificationUrl, code: p.userCode, name });
          else openBrowser(p.verificationUrl);
          waiting = `Waiting for you to approve it ${dim(!process.stdin.isTTY ? "" : opener(p.verificationUrl) ? "· Enter opens the page again · Ctrl-C cancels" : "· Ctrl-C cancels")}`;
          wait = spinner(waiting);
        },
        unreachable: () => { emit("unreachable"); wait?.clear(); warn("Can't reach 10 & 2. Still trying…"); wait = spinner(waiting); },
      });
      return { credential, page: url };
    } catch (e) {
      wait?.clear();
      if (controller.signal.aborted) throw new Cancelled();
      if (!(e instanceof Expired)) throw e;
      // Off a terminal, or with --yes, nobody may be there to approve a new code: renewing would open the browser every 10
      // minutes, for good.
      if (!process.stdin.isTTY || flags.has("yes")) throw new Error(`The code expired before it was approved. To get a new one, run ${cmd(`10and2 setup${flags.has("brain") ? ` --brain=${flags.get("brain")}` : ""}`)} again.`);
      warn("The code expired before it was approved.");
      if (!await confirm("Get a new code?", true)) throw new Cancelled();
    } finally {
      wait?.clear();
      stopKeys();
      process.off("SIGINT", onSigint);
    }
  }
}

/** Waits for the login service to link, up to 30 s, and says what 10 & 2 can see. */
async function connected(origin: string, secret?: string) {
  const spin = spinner(`Connecting to ${account(origin, secret)}`);
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    await new Promise((r) => setTimeout(r, 250));
    const st = readStatus();
    if (st?.linked && st.brain === origin && st.threads !== undefined && running(st)) { emit("connected", { threads: st.threads, projects: st.projects }); spin.ok(`Connected ${dim("·")} ${sizeText(st)}`); return; }
    if (st?.fatal) { spin.bad(`Couldn't connect: ${st.error}`); process.exitCode = 1; return; }
  }
  spin.warn(`Still connecting. ${cmd("10and2 status")} shows how it's going.`);
  process.exitCode = 1;
}

function readStatus(): any {
  try { return JSON.parse(readFileSync(statusFile(), "utf8")); } catch { return null; }
}

/** Managed jobs own the ledger before publishing any status. A recycled PID isn't a live connection. */
function running(st: { pid?: number } | null): boolean {
  return !!st?.pid && connectorRunning(st.pid) && (!managed() || process.platform === "win32" || ledgerHeld() === true);
}

function offerCheck(origin: string, page?: string) {
  // Business has no /connector/check, including when paired directly with --brain.
  // The hosted service's local development site and Worker run on separate ports.
  // pair() only accepts an approval page on a different origin on loopback.
  if (managed() || !(SERVICE.includes(origin) || page && new URL(page).origin !== origin)) return;
  note(`Once online, run ${cmd("10and2 check")} to see if 10 & 2 can read one reply. It uses no minutes and leaves your threads unchanged.`);
}

/** Ask through the running connector. A stale local status file alone proves nothing. */
async function setupCheck() {
  const raw = readPolicyFile();
  if (!raw) throw new Error(`Run ${cmd("10and2 setup")} first. Use the same account as on your phone.`);
  const origin = originOf(parsePolicy(JSON.stringify(raw)).brain);
  const key = process.env.TENANDTWO_TOKEN || (await new Credentials().load(origin))?.secret;
  if (!key) throw new Error(`No key for this computer. Unlock your keychain or run ${cmd("10and2 setup")} with the account on your phone.`);
  if (!paired(origin, key)) throw new Error(`For a server you run yourself, use ${cmd("10and2 status")} and open a thread in Inbox on your phone.`);
  const spin = spinner("Checking one reply without sending a message or using minutes");
  const result = await checkReply(origin, key);
  if (result.ok) spin.ok(result.line);
  else { spin.warn(result.line); process.exitCode = 1; }
  note(`Missing on your phone? Run ${cmd("10and2 whoami")} and check that the accounts match.`);
}
function plural(n: number, one: string) { return `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`; }
function sizeText(st: { threads: number; projects: number }) { return `${plural(st.threads, "thread")} in ${plural(st.projects, "project")}`; }
function words(list: string[]) { return list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`; }
function seesText(p: any) {
  const on = choiceOf(p).on;
  const where = words(ORDER.filter((a) => on[a]).map((a) => NAMES[a]));
  if (!where) return "no agents";
  const what = p.projects === "*" ? "every project" : Array.isArray(p.projects) && p.projects.length ? `only ${words(p.projects)}` : "no projects";
  return `${what} in ${where}`;
}

/** One send or start held for later, as `status` lists it: "03:00 tell API “carry on”", on this computer's clock. */
function heldText(h: { at: string | null; said: string }): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return h.at && Number.isFinite(Date.parse(h.at)) ? `${shownClock(Date.parse(h.at), zone, Date.now())} ${h.said}` : h.said;
}

/**
 * What the login service runs, and this PATH (service.ts launchFor). Windows' startup entry names neither (it runs
 * `10and2` from the PATH): there they start its supervisor this once, and the PATH is kept for it.
 */
function launch() {
  return launchFor(process.argv[1], process.execPath, process.env);
}

/**
 * A login service whose program is gone can never start: its install was removed or upgraded away (nvm's uninstall, a
 * Nix garbage collection). Written again for this install, when it's an installed one (on PATH), never a checkout.
 */
async function repairService(service: Service) {
  const gone = service.supported ? service.missing() : null;
  if (!gone) return;
  const l = launch();
  // A checkout run with node, or npx's copy, isn't put in: never a service that runs a checkout or a cache.
  if (checkout(l) || temporary(l)) return;
  const s = await service.install(l);
  (s.running ? ok : warn)(`Starts at login again: it ran ${gone}, which is gone, and now runs ${l.program[0]}${s.running ? "" : `, but isn't running: see ${s.logs}`}`);
}

async function runConnector() {
  const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
  // Windows' supervisor asks it to stop over IPC, where SIGTERM never arrives: shutdown() below runs for both.
  stopLikeSigterm();
  const fatalExit = Number(flags.get("fatal-exit") ?? 78);
  let state = { pid: process.pid, version: VERSION, startedAt: new Date().toISOString(), brain: "", linked: false, since: null as string | null, error: null as string | null, fatal: false, threads: undefined as number | undefined, projects: undefined as number | undefined, older: undefined as Older | undefined, cut: false, privacy: [] as string[],
    pollSeconds: DEFAULT_POLL_SECONDS, reach: undefined as ReachAccess | undefined, cliReady: false, orgReachLimited: false,
    effective: undefined as (Policy & { waiting: number }) | undefined,
    schedules: [] as { at: string | null; said: string }[],
    // Commands that wait: what's held now, by work system, and how many were stopped at once (a session nobody shows).
    holds: {} as Record<string, HeldSummary[]>, unheld: 0, unheldAt: null as string | null,
    /** T3 Code stopped on its own (its session refused), while the rest stays connected. */
    t3Error: null as string | null };
  const record = (s: Partial<typeof state>) => { state = { ...state, ...s }; try { writePrivate(statusFile(), JSON.stringify(state) + "\n"); } catch { /* status is a convenience */ } };
  // A login service can be stopped while it is still waiting for the keyring. Its unit leaves children running
  // for the agents' sake, so cancel our own lookups on every exit, including a revocation while already linked.
  const helpers = new AbortController();
  process.once("exit", () => helpers.abort());
  let stopping = false;
  let shutdown: () => Promise<void> = async () => { if (state.brain) record({ linked: false }); process.exit(0); };
  const handleSignal = () => {
    if (stopping) return;
    stopping = true;
    void shutdown();
  };
  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);
  // An older login job may still be unpinned during an upgrade. Only the owner of the
  // managed ledger can publish status, including while it waits on the keyring.
  let owner: Ledger | undefined;
  while (managed() && !owner) {
    try { owner = new Ledger(); }
    catch (e) {
      if (!ledgerHeld()) throw e;
      if (!flags.has("service-name")) {
        log("connector: this installation is already running.");
        process.exitCode = fatalExit;
        return;
      }
      // The named login job must take over when a terminal copy closes. Wait in
      // this process, leaving the owner's status alone even if this job is stopped.
      log("connector: waiting for the running connector to stop.");
      do { await new Promise((resolve) => setTimeout(resolve, 1000)); } while (ledgerHeld());
    }
  }
  // The user may have changed the local settings while the login job was waiting.
  let policy;
  try {
    policy = loadPolicy();
    const config = managed();
    if (config) {
      requireOrigin(config, policy.brain);
      policy.brain = linkUrl(config.brain);
    }
  }
  catch (e) { log(`connector: ${describe(e)} (policy: ${defaultPolicyPath()}; run \`10and2 setup\`)`); process.exitCode = fatalExit; return; }
  const origin = originOf(policy.brain);
  record({ brain: origin, pollSeconds: policy.pollSeconds });
  for (const p of policy.unresolved ?? []) log(`connector: project folder "${p}" can't be found or read; leaving it out (${defaultPolicyPath()})`);
  let token = process.env.TENANDTWO_TOKEN;
  // The login service's way: a start before the keyring opens (boot, with lingering) waits for it instead of giving up.
  // Windows has no keyring: DPAPI reads the key from sign-in or never (made for another account), so it stops as unpaired.
  const wait = process.platform === "win32" ? undefined : flags.get("wait-for-credential");
  const waitMs = wait === "true" ? 15_000 : Number(wait) * 1000;
  // Waiting, each read is given up after that long and tried again: a lookup asked while the keyring was locked can
  // hang on after it opens (11 December: two days "offline" with the key readable all along).
  const credentials = new Credentials({ runner: runWithin(wait ? waitMs : undefined, helpers.signal) });
  try {
    token ||= (await credentials.load(origin))?.secret;
    // Reading it takes a PowerShell start, which can fail once at sign-in: a key that's there is tried again first.
    for (let i = 0; !token && process.platform === "win32" && i < 2 && credentials.stored(origin); i++) {
      await new Promise((r) => setTimeout(r, 3000));
      token = (await credentials.load(origin))?.secret;
    }
    if (!token && wait) {
      log(`connector: no credential readable for ${origin} yet (is the keyring locked until you log in?); checking every ${waitMs / 1000}s`);
      record({ error: "waiting for the credential (keyring locked?)" });
      while (!token) {
        await new Promise((r) => setTimeout(r, waitMs));
        token = (await credentials.load(origin))?.secret;
      }
      log("connector: the credential is readable now");
      record({ error: null });
    }
  }
  catch (e) { log(`connector: ${describe(e)}`); process.exitCode = fatalExit; return; }
  if (!token) { log(`connector: this machine isn't paired with ${origin}. Run \`10and2 setup\`.`); record({ error: "not paired" }); process.exitCode = fatalExit; return; }

  const ledger = owner ?? new Ledger();
  let link: Link | undefined;
  const stop = (code: number) => { record({ linked: false }); link?.close(); process.exit(code); };
  // A copy of 10and2's Pi extension from an older 10and2 is brought up to this one's: Pi loads it in each Pi started after.
  if (policy.pi) { try { if (piExtensionStatus(piAgentDir()).state === "outdated") { installPiExtension(piAgentDir()); log("pi: updated 10and2's Pi extension"); } } catch (e) { log(`pi: ${describe(e)}`); } }
  if (policy.copilot) { try { if (updateCopilotExtension(copilotDir())) log("copilot: updated 10and2's Copilot extension"); } catch (e) { log(`copilot: ${describe(e)}`); } }
  if (policy.cursor) { try { if (cursorHookStatus(cursorDataDir()) === "outdated") { installCursorHook(cursorDataDir()); log("cursor: updated 10and2's Cursor hook"); } } catch (e) { log(`cursor: ${describe(e)}`); } }
  if (policy.opencode) { try { const s = await openCodePluginStatus(); if (s.installed && !s.current) { await installOpenCodePlugin(); log("opencode: updated 10and2's OpenCode plugin"); } } catch (e) { log(`opencode: ${describe(e)}`); } }
  // Commands that wait's entries, where installed, name this connector's own settings and socket (setup may have run
  // with another XDG_RUNTIME_DIR, XDG_STATE_HOME or HOME than the service has), as this 10and2 writes them.
  if (policy.claude) { try { if (await refreshGate(claudeDir())) log("claude: the hook that holds commands on your list now names this connector's socket and settings"); } catch (e) { log(`claude: ${describe(e)}`); } }
  // Lovable and v0, through their own servers with this computer's sign-in: on in the policy and signed in.
  const builders: BuilderAdapter[] = [];
  for (const agent of BUILDERS) {
    if (!policy[agent]) continue;
    const store = new TokenStore(agent, credentials);
    const tokens = await store.load().catch(() => null);
    if (!tokens) { log(`${agent}: not signed in; \`10and2 ${agent} login\` signs in`); continue; }
    builders.push(new BuilderAdapter({ policy, builder: builderFor(agent, tokens, VERSION, store), db: join(stateDirectory(), `${agent}.db`), log }));
  }
  const attachments = new Attachments(deviceOf(token, parseCredential(token)?.deviceId));
  setInterval(() => attachments.sweep(), 3_600_000).unref();
  const { adapter, t3, claude, start } = createAdapters({
    attachment: (id) => attachments.read(id),
    directory: stateDirectory(), policy, ledger, log: (s) => log(named(s)), entryScript: process.argv[1],
    label: "10and2-connector", client: { name: "10and2", title: "10 & 2", version: VERSION },
    hooks: { configDir: claudeDir(), path: process.platform === "win32" ? undefined : hookSocket()?.path },
    onT3Error: (t3Error) => record({ t3Error }),
    onHolds: (agent, held) => record({ holds: { ...state.holds, [agent]: held } }),
    onUnheld: () => record({ unheld: state.unheld + 1, unheldAt: new Date().toISOString() }),
    extra: builders.map((b) => ({ prefix: b.name, adapter: b })),
  });
  nameCommands(adapter);
  let privacyAsking = false;
  // Sends and starts set up for later, held here and run at their time while the link says nothing was stopped since.
  const schedules = new Schedules({ ledger, local: adapter, policy, device: deviceOf(token, parseCredential(token)?.deviceId), gate: () => link?.fireable() ?? false, log });
  const held = () => record({ schedules: schedules.summary() });
  schedules.watch(held);
  held();
  // Connector-wide CLI signals daemon (`cli.sock` / Windows `cli.pipe`, docs/launch/agent-cli.md).
  const deviceKey = deviceOf(token, parseCredential(token)?.deviceId);
  const signals = new Signals({
    device: deviceKey,
    reach: () => reachOf(policy),
    resolveThread: async ({ envThread, t3ThreadId }) => {
      const items = await adapter.list().catch(() => []);
      if (envThread) {
        const match = items.find((i) => i.id === envThread);
        if (!match) return { error: "Bound thread is not visible under this computer's policy." };
        const steerable = adapter.actions.includes("follow_up") && (await adapter.check({ kind: "follow_up", itemId: match.id, message: "ok" })) === null;
        return { threadId: match.id, steerable };
      }
      if (t3ThreadId && t3) {
        const match = items.find((i) => i.id === t3ThreadId);
        if (!match) return { error: "T3 Code thread is not visible under this computer's policy." };
        const steerable = adapter.actions.includes("follow_up") && (await adapter.check({ kind: "follow_up", itemId: match.id, message: "ok" })) === null;
        return { threadId: match.id, steerable };
      }
      return null;
    },
    deliverToThread: async (threadId, questionId, answerText) => {
      // Guard against answering an unrelated native question or stopping a held command on T3/Claude.
      const items = await adapter.list().catch(() => []);
      const live = items.find((i) => i.id === threadId);
      if (!live) return { ok: false, error: "Thread is no longer open, so nothing was sent." };
      if (live.gate) return { ok: false, error: "Thread is holding a command for approval, so the CLI answer wasn't sent." };
      if (live.pendingQuestion) return { ok: false, error: "Thread is waiting on another question right now, so the CLI answer wasn't sent." };
      // Send through `adapter.execute` (enforcing local steer policy & privacy checks) WITHOUT `questionId: "s-..."`,
      // since native adapters reject unknown non-native question IDs.
      const action = { kind: "follow_up" as const, itemId: threadId, message: `[Answer to your question] ${answerText}` };
      return await adapter.execute(action, `sig-${questionId}`);
    },
    log,
  });
  const useSignals = reachOf(policy) !== "off";
  let signalsStarted = false;
  const recordReach = () => record({ reach: adapter.reach, orgReachLimited: adapter.orgReachLimited, cliReady: signals.listening });
  const startSignals = async () => {
    if (!useSignals || signalsStarted || adapter.reach === "off") return recordReach();
    signalsStarted = true;
    try { await signals.start(); } catch (e) { log(`signals: couldn't start CLI socket (${describe(e)})`); }
    recordReach();
  };
  const pending = new Set(builders);
  const startBuilders = () => {
    for (const b of pending) if (isBuilder(b.name) && policy[b.name]) {
      pending.delete(b);
      void b.start().catch(() => { /* said by the adapter, which keeps trying */ });
    }
  };
  if (!managed()) await startSignals();
  link = new Link({
    attachments,
    requireCeiling: !!managed(),
    onCeiling: ({ guard }) => {
      // Local has already intersected the server's restrictions with this installation's
      // settings. Keep the result in private local state, without command or check patterns.
      const { guard: patterns, checks: _, ...access } = policy;
      record({ effective: { ...access, waiting: waitKinds(patterns ?? []) } });
      if (guard?.length) {
        writePrivate(orgGuardPath(), JSON.stringify({ guard }));
        if (claude) void refreshGate(claudeDir(), undefined, undefined, true).then(async () => {
          if (!(await hooksStatus(claudeDir())).gate) log("claude: run 10and2 hooks install to hold your organization's commands.");
        }).catch((e) => log(`claude: ${describe(e)}`));
      } else rmSync(orgGuardPath(), { force: true });
      void startSignals();
      startBuilders();
    },
    url: policy.brain, token, adapter, ledger, log, schedules, ...(useSignals ? { signals } : {}),
    onRevoked: () => {
      try { attachments.forget(); } catch (e) { log(`attachments: ${describe(e)}`); }
      try { schedules.revoke(); } catch (e) { log(`schedules: ${describe(e)}`); }
      try { signals.revoke(); } catch (e) { log(`signals: ${describe(e)}`); }
    },
    onFatal: () => { record({ error: "this computer was disconnected (revoked on the website, or set up again elsewhere)", fatal: true }); stop(fatalExit); },
    onView: (n) => {
      if (n.threads !== state.threads || n.projects !== state.projects || n.older?.left !== state.older?.left || n.older?.days !== state.older?.days || !!n.cut !== state.cut) record({ ...n, cut: !!n.cut });
      // Once every work system has been read: which protected folders macOS keeps from this program. The first ask
      // makes macOS show its prompt, at login, while someone is at the Mac; later views ask again (at most every 30 s
      // per folder), so `status` stops saying it once it's allowed (privacy.ts).
      if (!adapter.allLoaded || privacyAsking) return;
      privacyAsking = true;
      void adapter.privacy().then((privacy) => {
        for (const why of privacy) if (!state.privacy.includes(why)) log(`connector: ${why}`);
        if (JSON.stringify(privacy) !== JSON.stringify(state.privacy)) record({ privacy });
      }, () => {}).finally(() => { privacyAsking = false; });
    },
    onState: (s) => record({ linked: s.linked, ...(s.linked !== state.linked ? { since: new Date().toISOString() } : {}), ...(s.linked ? { error: null } : s.error ? { error: s.error } : {}) }),
  });
  link.start();
  await restoreHelpers(log);
  if (inMacApp()) { await ownHooks(log); await watchApp(log, () => shutdown()); }
  schedules.start();
  log(`connector ${VERSION}: linking to ${origin}`);
  const proxy = proxyAdvice();
  if (proxy) log(`connector: ${proxy}`);
  // Running on, it leaves a first run that hasn't answered yet to finish (agents.ts onPath).
  // Builders have no CLI version and their sign-ins were already read above.
  void detect(process.env, undefined, true, (a) => !isBuilder(a) && !!policy[a]).then((found) => {
    for (const f of found) { const w = policy[f.agent] && f.installed ? versionWarning(f.agent, f.name, f.version) : null; if (w) log(`${f.agent}: ${w}`); }
    if (policy.cursor) { const cw = cursorCliWarning(process.env, true); if (cw) log(`cursor: ${cw}`); }
  }, () => {});
  void start();
  if (!managed()) startBuilders();
  shutdown = async () => {
    link?.close();
    signals.close();
    schedules.stop();
    await adapter.close();
    record({ linked: false });
    await ledger.close();
    process.exit(0);
  };
}

async function status() {
  const policyFile = readPolicyFile();
  if (!policyFile) { say(`Not connected yet. ${cmd("10and2 setup")} connects this computer.`); return; }
  let policy;
  try { policy = parsePolicy(JSON.stringify(policyFile)); } catch (e) { bad(describe(e)); process.exitCode = 1; return; }
  const origin = originOf(policy.brain);
  const cred = await new Credentials().load(origin).catch((e) => { bad(describe(e)); return null; });
  const token = !cred && process.env.TENANDTWO_TOKEN;
  const key = cred?.secret ?? (token || undefined);
  // Asked while the rest is read; a slow or unreachable 10 & 2 just leaves the email out.
  const who = cred && paired(origin, cred.secret) ? whoIs(origin, cred.secret, 3_000) : null;
  const service = new Service();
  await repairService(service);
  const s = await service.state();
  const st = readStatus();
  const alive = running(st);
  const manual = !s.installed && service.unavailable(launch()) === NO_SYSTEMD;
  const asked = await who;
  const email = asked && asked !== "refused" && "email" in asked ? asked.email : null;
  // Mostly hidden: status is what gets pasted and screenshotted; whoami says it in full.
  const named = `${account(origin, key)}${email ? ` as ${maskedEmail(email)}` : ""}`;

  // A brain of your own has no website to approve this computer on, so plain setup can't connect it again.
  if (!cred && !token) bad(`Not connected to ${account(origin, key)}: ${cmd(paired(origin) ? "10and2 setup" : `10and2 setup --brain=${origin} --token`)} connects it.`);
  // A log that isn't there yet: it has never run (set up from a terminal run as administrator, on Windows).
  // Stopped for good (exit 78): its key was refused. Forgetting it is what connects it again.
  else if (!alive && st?.fatal) {
    bad(`Disconnected from ${account(origin, key)}${st.error ? `: ${st.error}` : ""}`);
    say(`  To connect it again: ${cmd("10and2 revoke")}, then ${cmd("10and2 setup")}.`);
  }
  else if (!alive) {
    const help = manual ? NO_SYSTEMD : !s.installed ? `${cmd("10and2 autostart on")} keeps it running.`
      : isAbsolute(s.logs) && !existsSync(s.logs) ? "It starts at your next sign-in." : `It should start at login; see ${s.logs}`;
    bad(`Not running. ${help}${st?.error ? ` ${dim(`(last: ${st.error})`)}` : ""}`);
  }
  else if (st.linked) ok(`Connected to ${named} ${dim(`· ${Date.now() - Date.parse(st.since) < 10_000 ? "just now" : `for ${ago(st.since)}`}`)}${st.threads !== undefined ? ` ${dim("·")} ${sizeText(st)}` : ""}`);
  else warn(`Connecting to ${named}${st.error ? `: ${st.error}` : ""}`);
  if (key && paired(origin, key) && !st?.fatal) offerCheck(origin);
  // What macOS keeps from the running connector (privacy.ts), as it last found.
  if (alive) for (const why of Array.isArray(st.privacy) ? st.privacy : []) warn(why);
  // T3 Code stopped on its own; the other agents are still connected.
  if (alive && typeof st.t3Error === "string") warn(`${st.t3Error}. The other agents stay connected; ${cmd(s.installed ? "10and2 autostart on" : "10and2 run")} restarts it to try T3 Code again.`);
  // Upgraded while it runs: the running one is still the old version until it restarts.
  if (alive && typeof st.version === "string" && st.version !== VERSION) warn(`It's running ${st.version}, and ${VERSION} is installed: ${s.installed ? `${cmd("10and2 autostart on")} restarts it with ${VERSION}` : `stop it and ${cmd("10and2 run")} again for ${VERSION}`}.`);
  // Not running is said once, above; running (here, or in another terminal), whether it also starts at login.
  if ((cred || token) && alive) {
    if (s.installed) (s.running ? ok : warn)(s.running ? "Starts at login" : `Starts at login, but isn't running: see ${s.logs}`);
    else note(dim(manual ? NO_SYSTEMD : `Doesn't start at login (${cmd("10and2 autostart on")})`));
  }
  say();
  const details = (brain: string) => {
    note(dim(`Settings ${defaultPolicyPath()}`));
    if (!flags.has("verbose")) return;
    const device = cred ? parseCredential(cred.secret) : null;
    note(dim(!cred && !token ? "No key it can read" : `Key in ${cred ? where(cred.store) : "TENANDTWO_TOKEN"}${device ? `, device ${device.deviceId} of ${device.userId}` : ""}`));
    note(dim(`Link ${brain}${st?.pid ? `, pid ${st.pid}, version ${st.version}` : ""}`));
  };
  const savedReach = reachOf(policy);
  const effective = st?.effective;
  if (managed() || effective) {
    if (!alive || !st?.linked || st.brain !== origin || !effective) {
      note(alive && st?.linked ? "Your organization's permissions aren't available yet. Check again after the connector restarts." : "Connect to your organization to see the permissions in use.");
      details(policy.brain);
      return;
    }
    note("Permissions in use after your organization's restrictions");
    policy = effective as Policy;
  }
  note(`Sees   ${seesText(policy)}`);
  for (const p of policy.unresolved ?? []) warn(`The project folder ${p} can't be found or read, so it's left out. Connect its drive, or take it out of "projects" in ${defaultPolicyPath()}.`);
  if (Array.isArray(policy.projects)) for (const p of policy.projects) if (!existsSync(p)) warn(`The project folder ${p} isn't there (moved, or its drive isn't connected), so there's nothing to see in it.`);
  if (policy.registeredProjects?.length) {
    note(`Projects     ${policy.registeredProjects.map((p) => basename(p)).join(", ")}`);
    for (const p of policy.registeredProjects) {
      if (!existsSync(p)) warn(`Registered project ${p} isn't there anymore. Run ${cmd(`10and2 project remove ${p}`)} to remove it.`);
      else if (!visible(policy, p)) warn(`Registered project ${p} is outside the allowed folders, so 10 & 2 can't see it.`);
    }
  }
  // Each agent, and what Driver may do with it after the spoken yes (choose.ts).
  const choice = choiceOf(effective ?? policyFile);
  for (const a of ORDER) {
    if (!choice.on[a] && policyFile.agents?.[a] === undefined && !policyFile[a]) continue;
    const caps = (effective ? effectiveCaps(policy, a) : capsFor(choice, a).map((c) => CAP_SHORT[c])).join(" · ") || "read only";
    note(`${NAMES[a].padEnd(12)} ${choice.on[a] ? `on    ${caps}` : dim("off")}`);
  }
  warnOld((await detect()).filter((f) => choice.on[f.agent]));
  const cursorWarn = cursorCliWarning(process.env, choice.on.cursor);
  if (cursorWarn) warn(cursorWarn);
  const starts = ORDER.some((a) => policy[a] && allows(policy, "start_work", a));
  if (starts) {
    note(`New work runs with at most ${CEILING_LABEL[policy.maxRuntimeMode]}`);
    if (policy.t3) note(`New T3 Code worktrees start from ${baseText(policy.worktreeBase)}`);
  }
  // What a send or start set up for later may do here, as far as the actions allow it too.
  const sends = ORDER.some((a) => policy[a] && allows(policy, "follow_up", a));
  const laterStarts = rulesOf(policy) === "start" && starts;
  note(`For later    ${laterStarts ? sends ? RULES_LABEL.start : "start threads" : sends && rulesOf(policy) !== "off" ? RULES_LABEL.send : RULES_LABEL.off}`);
  note(`Documents    ${DOCUMENTS_LABEL[policy.documents ?? "off"]}`);
  agentCalls(savedReach, alive ? st : null);
  const currentPoll = alive && validPollSeconds(st.pollSeconds) ? st.pollSeconds : policy.pollSeconds;
  note(`Local checks ${pollText(currentPoll)} for missed updates`);
  if (currentPoll !== policy.pollSeconds) note(`After restart, checks will run ${pollText(policy.pollSeconds)}.`);
  const older = alive ? st.older as Older | undefined : undefined;
  note(`Settled      threads ${settledText(older ? older.days ?? "all" : policy.settledDays)}${older?.left ? ` ${dim("·")} ${plural(older.left, "older one")} left out` : ""}`);
  if (alive && st.cut) warn("There are too many threads for one message, so 10 & 2 gets the open and most recent ones.");
  const later: { at: string | null; said: string }[] = Array.isArray(st?.schedules) ? st.schedules : [];
  if (later.length) note(`Holding ${later.length} for later: ${later.map(heldText).join("; ")}`);
  if (policy.claude) {
    const h = await hooksStatus(claudeDir()).catch(() => null);
    if (!h?.installed) note(dim(noHooks() ?? `${cmd("10and2 hooks install")} ${answers(policy, "claude") ? "lets 10 & 2 answer Claude Code's questions, and " : ""}makes updates instant`));
    // Commands that wait (Fable's 4-H1): how many kinds are on, and what waits now.
    const kinds = effective?.waiting ?? waitKinds(policy.guard ?? []);
    if (kinds) {
      const holds: HeldSummary[] = alive && st?.holds && typeof st.holds === "object" ? Object.values(st.holds as Record<string, HeldSummary[]>).flat().filter((x) => x && typeof x.command === "string") : [];
      note(`${WAIT_WORDS.heading}: ${kinds} ${kinds === 1 ? "kind" : "kinds"} on.${holds.length ? ` ${holds.length} waiting now: ${holds.map((x) => `${x.command}${x.thread ? ` (${x.thread})` : ""}`).join(", ")}.` : ""}`);
      if (!h?.gate) note(dim(`They don't wait yet: ${cmd("10and2 hooks install")} adds the hook that holds them.`));
      if (alive && st?.unheld) warn(`${st.unheld} ${st.unheld === 1 ? "command on your list was" : "commands on your list were"} stopped at once since it started (last ${ago(st.unheldAt)} ago): ${st.unheld === 1 ? "its session isn't" : "their sessions aren't"} one 10 & 2 shows (a headless claude -p, another app), so ${st.unheld === 1 ? "it" : "they"} couldn't wait for you`);
    }
    const db = join(stateDirectory(), "claude.db");
    if (existsSync(db)) {
      const conn = new DatabaseSync(databasePath(db), { readOnly: true });
      try {
        const runs = conn.prepare("SELECT sessionId, pid, procStart FROM claude_runs WHERE pid IS NOT NULL").all() as { sessionId: string; pid: number; procStart: string | null }[];
        // As the adapter tells a run from a later process given its pid (on Windows, perhaps another account's).
        const live = runs.filter((r) => pidState(r.pid, r.procStart) !== "dead");
        if (live.length) note(`Claude Code runs 10 & 2 started, still going: ${live.map((r) => `${r.sessionId} (pid ${r.pid})`).join(", ")}`);
      } catch { /* an older or empty database */ } finally { conn.close(); }
    }
  }
  details(policy.brain);
}

/**
 * Whose 10 & 2 account this computer's key is in, as 10 & 2 says (`GET /connector/me`): its email (null when 10 & 2
 * can't say right now) and what it calls this computer; "refused" when it doesn't know the key; `{ error }` for any other
 * error answer (404 from a 10 & 2 older than the question); null when it can't be reached, or what answered isn't
 * 10 & 2 (a Wi-Fi sign-in page's 200).
 */
async function whoIs(origin: string, secret: string, ms: number): Promise<{ email: string | null; machine: string | null } | { error: number } | "refused" | null> {
  try {
    const res = await fetch(`${origin}/connector/me`, { headers: { authorization: `Bearer ${secret}` }, redirect: managed() ? "error" : "follow", signal: AbortSignal.timeout(ms) });
    if (res.status === 401) return "refused";
    if (!res.ok) return { error: res.status };
    const body: any = await res.json().catch(() => null);
    if (!body || typeof body !== "object") return null;
    return { email: typeof body.email === "string" ? body.email : null, machine: typeof body.machine === "string" ? body.machine : null };
  } catch { return null; }
}

/**
 * `10and2 app quit`: its Quit. This Mac goes offline and nothing of 10 & 2's runs on it, so the app can be trashed with
 * nothing left behind. With commands that wait on, Claude Code's hooks stay: they're what holds those.
 *
 * `10and2 app [agents]`: what 10 & 2 Connect shows (mac/Sources/Connector.swift reads it), as one JSON object. `agents`
 * adds what's on this computer and the choice setup would start from, which takes seconds: each agent is asked its version.
 */
async function appState() {
  if (sub === "quit") {
    await new Service().uninstall();
    const holds = (readGuard() ?? ["?"]).length > 0;
    return takeOutHelpers((s) => warn(s), (await helpersHere()).filter((name) => !(name === "claude" && holds)));
  }
  if (sub !== undefined && sub !== "agents") throw new Error(`${cmd("10and2 app")} takes agents, quit, or nothing.`);
  const raw = readPolicyFile();
  const origin = raw?.brain ? originOf(raw.brain) : managed()?.brain ?? DEFAULT_ORIGIN;
  const cred = await new Credentials().load(origin).catch(() => null);
  const who = cred && paired(origin, cred.secret) ? await whoIs(origin, cred.secret, 3_000) : null;
  const service = new Service();
  const program = service.program();
  const state = {
    version: VERSION, name: defaultName(), brain: origin, paired: cred !== null, refused: who === "refused",
    email: who && who !== "refused" && "email" in who ? who.email : null,
    // `ours`: the login service runs this very copy, not one from npm (or a copy of the app somewhere else).
    service: { ...await service.state(), ours: program?.includes(realpathOr(process.argv[1]!)) ?? false },
    statusFile: statusFile(),
  };
  if (!sub) return say(JSON.stringify(state));
  const found = await detect();
  say(JSON.stringify({
    ...state, choice: startingChoice(raw, found), documents: raw?.documents ?? null,
    agents: found.map((f) => ({ agent: f.agent, name: f.name, installed: f.installed, detail: describeFound(f), warning: f.installed ? versionWarning(f.agent, f.name, f.version) : null })),
  }));
}

/** `10and2 whoami`: which 10 & 2 account this computer is signed in to. */
async function whoami() {
  const policy = readPolicyFile();
  if (!policy) { bad(`Not connected yet. ${cmd("10and2 setup")} connects this computer.`); process.exitCode = 1; return; }
  const origin = policy.brain ? originOf(policy.brain) : managed()?.brain ?? DEFAULT_ORIGIN;
  const cred = await new Credentials().load(origin).catch((e) => { bad(describe(e)); return null; });
  if (!cred) { bad(`Not connected to ${account(origin)}: ${cmd(paired(origin) ? "10and2 setup" : `10and2 setup --brain=${origin} --token`)} connects it.`); process.exitCode = 1; return; }
  // A brain of your own takes a token, not a sign-in: there's no account to name.
  if (!paired(origin, cred.secret)) { say(`Connected to ${account(origin, cred.secret)} with a token: it has no account to sign in to.`); return; }
  const spin = spinner("Asking 10 & 2");
  const who = await whoIs(origin, cred.secret, 10_000);
  if (who === "refused") {
    spin.bad(`${account(origin, cred.secret)} doesn't know this computer any more (removed on the website, or set up again elsewhere).`);
    say(`  To connect it again: ${cmd("10and2 revoke")}, then ${cmd("10and2 setup")}.`);
    process.exitCode = 1;
  } else if (!who) {
    spin.bad(`Couldn't reach ${hostOf(origin)} to ask. Check your internet connection and try again.`);
    process.exitCode = 1;
  } else if ("error" in who) {
    spin.bad(`10 & 2 couldn't say which account this is (error ${who.error}). Try again later.`);
    process.exitCode = 1;
  } else {
    const where = origin === DEFAULT_ORIGIN ? "" : ` ${dim(`· ${hostOf(origin)}`)}`;
    if (who.email) spin.ok(`Signed in as ${bold(who.email)}${where}`);
    else spin.warn(`Signed in to ${account(origin, cred.secret)}, but it couldn't say which email right now. Try again in a minute.`);
    if (who.machine) note(`This computer is ${who.machine} in 10 & 2.`);
  }
}

function revokePairing(origin: string, credential: string) {
  return fetch(`${origin}/connector/revoke`, { method: "POST", headers: { authorization: `Bearer ${credential}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
}

/** `10and2 revoke`; `uninstalling`, as part of `10and2 uninstall`, which says what's left itself. */
async function revoke(uninstalling = false) {
  const policy = readPolicyFile();
  const origin = policy?.brain ? originOf(policy.brain) : managed()?.brain ?? DEFAULT_ORIGIN;
  const creds = new Credentials();
  const cred = await creds.load(origin).catch(() => null);
  if (!cred) say(`This computer isn't connected to ${account(origin)}.`);
  if (cred && !flags.has("yes") && !await confirm(`Disconnect this computer from ${account(origin, cred.secret)}?`, true)) throw new Cancelled();
  if (cred && !paired(origin, cred.secret)) note(`Your brain still accepts this computer's old key until you remove it there: ${cmd("10and2 brain remove <name>")}.`);
  else if (cred) {
    const spin = spinner("Disconnecting");
    try {
      const res = await revokePairing(origin, cred.secret);
      if (res.ok || res.status === 401) spin.ok(`Disconnected from ${account(origin, cred.secret)}`);
      else spin.warn(`10 & 2 didn't confirm it (error ${res.status}): remove this computer on your account page too`);
    } catch { spin.warn(`Couldn't reach ${hostOf(origin)}: remove this computer on your account page too`); }
  }
  await new Service().uninstall();
  // What it held for later goes with it. A connector still running here (by hand) holds the database, and cancels them
  // itself when 10 & 2 tells it it's disconnected.
  try {
    const db = join(stateDirectory(), "connector.db");
    if (existsSync(db)) { const conn = new DatabaseSync(db); try { cancelWaiting(conn); } finally { conn.close(); } }
  } catch { /* held by a running connector */ }
  try {
    const sigDb = join(stateDirectory(), "signals.db");
    if (existsSync(sigDb)) rmSync(sigDb, { force: true });
    rmSync(join(stateDirectory(), "cli.pipe"), { force: true });
  } catch { /* held by a running connector */ }
  // Files sent over that connection, waiting for their messages.
  rmSync(join(stateDirectory(), "attachments"), { recursive: true, force: true });
  await creds.delete(origin);
  rmSync(statusFile(), { force: true });
  if (cred) ok(`Forgot its key, and it no longer starts at login${uninstalling ? "" : ` ${dim(`· your settings stay in ${defaultPolicyPath()}; ${cmd("10and2 uninstall")} removes everything`)}`}`);
}

/**
 * What Claude Code's hooks run. This Node and this 10and2 first, as setup ran them: Claude Code started from the
 * desktop app has hardly any PATH, and in a project whose .nvmrc picks another Node, PATH's 10and2 is missing or runs
 * on a Node too old for it. Once either is gone (an upgrade), the `10and2` on PATH. Windows runs the hooks in Git Bash,
 * where that's `10and2`; a checkout's hooks run `10and2` too. As a shell function (`hookLauncher`), so a Commands that
 * wait entry's own arguments reach whichever runs and its `|| … exit 2` still fails closed (the engine's stage 4c).
 */
function hookCommand(): string {
  if (process.env.TENANDTWO_COMMAND) return process.env.TENANDTWO_COMMAND;
  const l = launch();
  if (process.platform === "win32" || checkout(l) || temporary(l)) return "10and2";
  return hookLauncher(process.execPath, realpathOr(process.argv[1]));
}
function realpathOr(p: string) { try { return realpathSync(p); } catch { return p; } }

/**
 * `10and2 uninstall`: everything 10and2 added to this computer, gone: disconnected, no longer started at login (nor a
 * brain of your own), its Claude Code hooks, Pi extension, OpenCode plugin, Copilot extension and Cursor hook
 * removed, and its settings, key and files deleted. Each part is tried even when one fails. The program itself is the package manager's
 * to remove, said last.
 */
async function uninstall() {
  if (!flags.has("yes") && !await confirm(`Remove 10and2 from this computer? It disconnects it, stops it starting at login, removes its Claude Code hooks, Pi extension, OpenCode plugin, Copilot extension, Cursor hook and Lovable/v0 sign-ins, and deletes its settings and files (${configDirectory()}, ${stateDirectory()})`, true)) throw new Cancelled();
  flags.set("yes", "true");
  const step = async (what: string, f: () => Promise<boolean | void>) => {
    try { if (await f() !== false) ok(what); } catch (e) { warn(`Couldn't ${what.charAt(0).toLowerCase()}${what.slice(1)} (${describe(e)})`); }
  };
  const policy = (() => { try { return readPolicyFile(); } catch { return null; } })();
  const origin = policy?.brain ? originOf(policy.brain) : managed()?.brain ?? DEFAULT_ORIGIN;
  if (await new Credentials().load(origin).catch(() => null)) await revoke(true);
  await step("Stopped, and no longer starts at login", async () => { await new Service().uninstall(); if (!managed()) await new Service({ job: BRAIN }).uninstall(); });
  await step("Removed its Claude Code hooks", async () => {
    if (!(await hooksStatus(claudeDir())).events.length) return false;
    await uninstallHooks(claudeDir());
  });
  await step("Removed its Pi extension", async () => {
    if (!["installed", "outdated"].includes(piExtensionStatus(piAgentDir()).state)) return false;
    uninstallPiExtension(piAgentDir());
  });
  await step("Removed its OpenCode plugin", async () => {
    if (!(await openCodePluginStatus()).installed) return false;
    await uninstallOpenCodePlugin();
  });
  await step("Removed its Copilot extension", async () => {
    if (!["installed", "outdated", "off"].includes(copilotExtensionStatus(copilotDir()).state)) return false;
    uninstallCopilotExtension(copilotDir());
  });
  await step("Removed its Cursor hook", async () => {
    if (cursorHookStatus(cursorDataDir()) === "missing") return false;
    uninstallCursorHook(cursorDataDir());
  });
  await step("Signed out of Lovable and v0", async () => {
    let any = false;
    for (const agent of BUILDERS) {
      const store = new TokenStore(agent);
      const tokens = await store.load().catch(() => null);
      if (!tokens) continue;
      any = true;
      await builderRevoke(tokens, SERVERS[agent].endpoint).catch(() => {});
      await store.delete();
    }
    return any;
  });
  await step(`Deleted its settings and files`, async () => {
    for (const dir of [configDirectory(), stateDirectory(), ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, appName())] : [])]) rmSync(dir, { recursive: true, force: true });
  });
  say(`
  Last, remove the program itself: ${cmd(removeCommand())}`);
}
/**
 * People remove a Mac app by moving it to the Trash, which tells the connector it carries nothing: launchd would then try
 * to start a program that's gone every 10 s, for good, and Claude Code would run a hook that isn't there. So once this
 * copy has been gone for a minute (an update replaces it within seconds), what it added goes too. The key and the
 * settings stay, and what was taken out of the agents' own settings is noted, so putting the app back connects this Mac
 * as it was (`restoreHelpers`). Quit first, as macOS asks before it trashes an app that's open, there's nothing left to
 * notice it: so quitting does the same (`10and2 app quit`).
 */
async function watchApp(log: (s: string) => void, stop: () => Promise<void>) {
  const script = realpathOr(process.argv[1]!);
  const everyMs = Number(process.env.TENANDTWO_APP_WATCH_MS) || 30_000;
  let gone = 0, here: string[] = [];
  // Which are there is told by comparing them with the app's own copies, so it has to be known before the app goes.
  const look = async () => { const names = await helpersHere(); if (existsSync(script)) here = names; };
  await look();
  setInterval(() => {
    gone = existsSync(script) ? 0 : gone + 1;
    if (!gone) void look();
    if (gone !== 3) return;
    log(`connector: ${MAC_APP} was removed, so this stops and no longer starts at login`);
    void (async () => {
      new Service().forget(script);
      await takeOutHelpers(log, here);
      await stop();
    })();
  }, everyMs).unref();
}
/** The `appHelpers` that are in the agents' own settings now. */
async function helpersHere(): Promise<string[]> {
  const names: string[] = [];
  for (const [name, h] of Object.entries(appHelpers())) if (await Promise.resolve().then(h.there).catch(() => false)) names.push(name);
  return names;
}
/** Takes `names` of what 10and2 added out of the agents' own settings, noting them for `restoreHelpers`. */
async function takeOutHelpers(log: (s: string) => void, names: string[]) {
  const helpers = appHelpers(), removed: string[] = [];
  for (const name of names) {
    try { await helpers[name]!.remove(); removed.push(name); } catch (e) { log(`connector: ${describe(e)}`); }
  }
  try { if (removed.length) writePrivate(removedFile(), JSON.stringify(removed) + "\n"); } catch (e) { log(`connector: ${describe(e)}`); }
}
/**
 * Claude Code's hooks run the 10and2 that installed them (`hookCommand`). Taking over from npm's, or from a copy of the
 * app under another name, they'd go on running that one, and stop working once it's removed: so they're made this one's.
 */
async function ownHooks(log: (s: string) => void) {
  try {
    const text = readFileSync(join(claudeDir(), "settings.json"), "utf8");
    if (text.includes(realpathOr(process.argv[1]!)) || !(await hooksStatus(claudeDir())).installed) return;
    await installHooks(claudeDir(), hookCommand(), (readGuard() ?? ["?"]).length > 0);
    log("claude: its hooks now run this 10and2");
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") log(`claude: ${describe(e)}`); }
}
function removedFile() { return join(stateDirectory(), "removed-with-app.json"); }
function appHelpers(): Record<string, { there: () => Promise<boolean>; add: () => unknown; remove: () => unknown }> { return {
  claude: { there: async () => (await hooksStatus(claudeDir())).events.length > 0, remove: () => uninstallHooks(claudeDir()),
    add: () => addHooks() },
  pi: { there: async () => ["installed", "outdated"].includes(piExtensionStatus(piAgentDir()).state), remove: () => uninstallPiExtension(piAgentDir()), add: () => installPiExtension(piAgentDir()) },
  opencode: { there: async () => (await openCodePluginStatus()).installed, remove: () => uninstallOpenCodePlugin(), add: () => installOpenCodePlugin() },
  copilot: { there: async () => ["installed", "outdated", "off"].includes(copilotExtensionStatus(copilotDir()).state), remove: () => uninstallCopilotExtension(copilotDir()), add: () => installCopilotExtension(copilotDir()) },
  cursor: { there: async () => cursorHookStatus(cursorDataDir()) !== "missing", remove: () => uninstallCursorHook(cursorDataDir()), add: () => installCursorHook(cursorDataDir()) },
}; }
/** It runs again: what `takeOutHelpers` took out of the agents' settings goes in again, once. */
async function restoreHelpers(log: (s: string) => void) {
  let removed: string[];
  if (!existsSync(removedFile())) return;
  try { removed = JSON.parse(readFileSync(removedFile(), "utf8")); } catch (e) { log(`connector: ${describe(e)}`); return; }
  rmSync(removedFile(), { force: true });
  const helpers = appHelpers();
  for (const name of removed) {
    try { if (helpers[name] && !await helpers[name].there()) { await helpers[name].add(); log(`connector: ${name}'s 10and2 helper is back`); } } catch (e) { log(`connector: ${describe(e)}`); }
  }
}

/** How this copy of 10and2 was installed, as the command that removes it. */
function removeCommand(): string {
  const at = realpathOr(process.argv[1]).replace(/\\/g, "/");
  return inMacApp(at) ? `move ${MAC_APP} to the Trash` : at.includes("/.volta/") ? "volta uninstall 10and2" : at.includes("/pnpm/") ? "pnpm remove -g 10and2" : at.includes("/nix/store/") ? "nix profile remove 10and2" : "npm uninstall -g 10and2";
}

async function autostart() {
  const service = new Service();
  if (sub === "on") {
    // Not set up, it would only exit at each sign-in.
    const policy = readPolicyFile();
    if (!policy) throw new Error(`This computer isn't set up yet: ${cmd("10and2 setup")} connects it.`);
    const s = await service.install(launch());
    if (s.elevated) { startsAtSignIn(s, "10and2 autostart on"); return; }
    if (!s.running) { warn(`Installed at ${s.where}, but not running: see ${s.logs}`); process.exitCode = 1; return; }
    ok("Starts at login, and (re)started now");
    if (s.note) note(s.note);
    if (policy.brain) await connected(originOf(policy.brain), (await new Credentials().load(originOf(policy.brain)).catch(() => null))?.secret);
  }
  else if (sub === "off") { await service.uninstall(); ok("Stopped, and no longer starts at login"); }
  else if (sub === "status" || sub === undefined) { const s = await service.state(); say(s.installed ? `${s.running ? "Running" : "Not running"}; starts at login ${dim(`(${s.where})`)}.` : "Doesn't start at login."); }
  else throw new Error(`${cmd("10and2 autostart")} takes on, off or status.`);
}

async function hooks() {
  // Hooks edit the user's own Claude Code settings, so they're only ever installed or removed when asked (here, or by
  // setup's question).
  if (sub === "install") await addHooks();
  else if (sub === "uninstall") await uninstallHooks(claudeDir());
  else if (sub !== "status") throw new Error(`${cmd("10and2 hooks")} takes install, uninstall or status.`);
  const s = await hooksStatus(claudeDir());
  say(s.installed ? `10and2's Claude Code hooks are installed in ${claudeDir()}.` : s.events.length ? `Some of 10and2's Claude Code hooks are installed: ${s.events.join(", ")}.` : `10and2's Claude Code hooks aren't installed in ${claudeDir()}.`);
}

/** `10and2 pi …`: 10and2's extension in Pi's own extensions folder, asked for here or by setup's question. */
function piCommand() {
  const dir = piAgentDir();
  const s = sub === "install" ? installPiExtension(dir) : sub === "uninstall" ? uninstallPiExtension(dir) : sub === "status" ? piExtensionStatus(dir) : null;
  if (!s) throw new Error(`${cmd("10and2 pi")} takes install, uninstall or status.`);
  say({
    installed: `10and2's Pi extension is installed (${s.path}). Pi sessions started from now on can be reached; one already open needs restarting.`,
    outdated: `An older copy of 10and2's Pi extension is installed (${s.path}). ${cmd("10and2 pi install")} updates it.`,
    missing: `10and2's Pi extension isn't installed${sub === "uninstall" ? " anymore" : ""}. ${cmd("10and2 pi install")} adds it.`,
    foreign: `${s.path} is another extension, not 10and2's, so it's left as it is.`,
  }[s.state]);
}

/**
 * `10and2 lovable|v0 login|logout|status`: this computer signed in to an app builder through the browser, as its own
 * client (builders/oauth.ts), its tokens kept in the secret store, and the builder turned on (or off) in the policy.
 */
async function builderCommand(agent: BuilderAgent) {
  const server = SERVERS[agent];
  const store = new TokenStore(agent);
  const raw = readPolicyFile();
  const turn = async (on: boolean) => {
    if (!raw) return;
    // Off is left out rather than written, as setup does (choose.ts `policyFields`), so an older 10and2 reads the file.
    const next = { ...raw };
    if (next.agents && typeof next.agents === "object") { next.agents = { ...next.agents, [agent]: on }; if (!on) delete next.agents[agent]; }
    else if (on) next[agent] = true;
    else delete next[agent];
    parsePolicy(JSON.stringify(next));
    writePrivate(defaultPolicyPath(), JSON.stringify(next, null, 2) + "\n");
    const service = new Service();
    if (service.supported && (await service.state()).running) { await service.restart(); ok("The connector restarted with it"); }
    else note(dim(`It applies when the connector next starts (${cmd("10and2 run")}, or ${cmd("10and2 autostart on")}).`));
  };
  const reach = async (tokens: Awaited<ReturnType<TokenStore["load"]>>) => {
    const b = builderFor(agent, tokens!, VERSION, store);
    const places = await b.places();
    const threads = await b.threads(places);
    return `${threads.length} ${agent === "lovable" ? `project${threads.length === 1 ? "" : "s"}` : `chat${threads.length === 1 ? "" : "s"}`}`;
  };
  if (sub === "login") {
    say(`Signing in to ${server.name}. Approve 10 & 2 in the page that opens in your browser.`);
    const tokens = await builderLogin({ endpoint: server.endpoint, scope: server.scope, open: (url) => { note(dim(url)); openBrowser(url); } });
    await store.save(tokens);
    let seen = "";
    try { seen = ` · ${await reach(tokens)}`; } catch { /* signed in; read once the connector runs */ }
    ok(`Signed in to ${server.name}${seen}`);
    note(dim(`Each message 10 & 2 sends there uses your ${server.name} credits, as if you'd typed it.`));
    if (raw) await turn(true);
    else note(dim(`Next: ${cmd("10and2 setup")} connects this computer to your 10 & 2 account.`));
    return;
  }
  if (sub === "logout") {
    const tokens = await store.load();
    if (tokens) await builderRevoke(tokens, server.endpoint);
    await store.delete();
    ok(`Signed out of ${server.name} on this computer`);
    if (raw && (raw.agents?.[agent] || raw[agent])) await turn(false);
    return;
  }
  if (sub !== "status") throw new Error(`${cmd(`10and2 ${agent}`)} takes login, logout or status.`);
  const tokens = await store.load();
  if (!tokens) { say(`Not signed in to ${server.name}. ${cmd(`10and2 ${agent} login`)} signs in.`); return; }
  try { ok(`Signed in to ${server.name} · ${await reach(tokens)}`); }
  catch (e) { bad(`Signed in to ${server.name}, but it couldn't be reached (${describe(e)}). ${cmd(`10and2 ${agent} login`)} signs in again.`); }
  if (raw && !parsePolicy(JSON.stringify(raw))[agent]) note(dim(`It's off in this computer's settings: ${cmd("10and2 agents")} turns it on.`));
}

/** `10and2 copilot …`: 10and2's extension in Copilot's own extensions folder, with extensions turned on in Copilot. */
function copilotCommand() {
  const dir = copilotDir();
  const s = sub === "install" ? installCopilotExtension(dir) : sub === "uninstall" ? uninstallCopilotExtension(dir) : sub === "status" ? copilotExtensionStatus(dir) : null;
  if (!s) throw new Error(`${cmd("10and2 copilot")} takes install, uninstall or status.`);
  say({
    installed: `10and2's Copilot extension is installed (${s.path}), and extensions are turned on in Copilot. A Copilot started from now on, in a folder you trust in it, can be reached; one already open needs restarting.`,
    outdated: `An older copy of 10and2's Copilot extension is installed (${s.path}). ${cmd("10and2 copilot install")} updates it.`,
    off: `10and2's Copilot extension is installed (${s.path}), but extensions are turned off in Copilot, so it doesn't load it. ${cmd("10and2 copilot install")} turns them on.`,
    missing: `10and2's Copilot extension isn't installed${sub === "uninstall" ? " anymore" : ""}. ${cmd("10and2 copilot install")} adds it, and turns on extensions in Copilot.`,
    foreign: `${s.path} is another extension, not 10and2's, so it's left as it is.`,
  }[s.state]);
}

/** `10and2 cursor …`: 10and2's hook among Cursor's own (~/.cursor/hooks.json), for the editor's chats. */
function cursorCommand() {
  const dir = cursorDataDir();
  if (sub === "install") installCursorHook(dir);
  else if (sub === "uninstall") uninstallCursorHook(dir);
  else if (sub !== "status") throw new Error(`${cmd("10and2 cursor")} takes install, uninstall or status.`);
  say({
    installed: "10and2's Cursor hook is installed. 10 & 2 lists a chat in the editor from the next thing you say in it, and can send to it once it's finished.",
    outdated: `An older copy of 10and2's Cursor hook is installed. ${cmd("10and2 cursor install")} updates it.`,
    missing: `10and2's Cursor hook isn't installed${sub === "uninstall" ? " anymore" : ""}. ${cmd("10and2 cursor install")} adds it.`,
  }[cursorHookStatus(dir)]);
}

/** `10and2 opencode …`: 10and2's plugin in OpenCode's own plugins folder, asked for here or by setup's question. */
async function openCodeCommand() {
  if (sub === "install") await installOpenCodePlugin();
  else if (sub === "uninstall") await uninstallOpenCodePlugin();
  else if (sub !== "status") throw new Error(`${cmd("10and2 opencode")} takes install, uninstall or status.`);
  const s = await openCodePluginStatus();
  say(!s.installed ? `10and2's OpenCode plugin isn't installed${sub === "uninstall" ? " anymore" : ""}. ${cmd("10and2 opencode install")} adds it.`
    : !s.current ? `An older copy of 10and2's OpenCode plugin is installed (${s.path}). ${cmd("10and2 opencode install")} updates it.`
    : `10and2's OpenCode plugin is installed (${s.path}). OpenCode started from now on can be reached; one already open needs restarting.`);
}

/** `10and2 brain …`: a brain of your own on this computer, instead of your 10 & 2 account's. */
async function brain() {
  const service = new Service({ job: BRAIN });
  const path = brainEnvPath();
  const settings = () => {
    const vars = readBrainEnv(path);
    if (!vars) throw new Error(`There's no brain set up on this computer: ${cmd("10and2 brain setup")} sets one up.`);
    return vars;
  };
  /** A running brain reads its settings once, at start. */
  const reload = async () => {
    if ((await service.state()).running) { await service.restart(); ok("Your brain restarted with it"); }
    else note(`Your brain reads it when it next starts (${cmd("10and2 brain run")}, or ${cmd("10and2 brain autostart on")}).`);
  };
  switch (sub) {
    case "setup": return brainSetup(service, path);
    case "run": return brainRun(path);
    case "status": case undefined: return brainStatus(service, path);
    case "add": {
      const [name, hash] = positional.slice(2);
      if (!name || !hash) throw new Error(`${cmd("10and2 brain add <name> <hash>")}: the name and hash ${cmd("10and2 setup --brain=… --token")} printed on the other computer.`);
      writeBrainEnv(addMachine(settings(), { name, tokenSha256: hash }), path);
      ok(`Your brain accepts ${bold(name)} now`);
      return reload();
    }
    case "remove": {
      const name = positional[2];
      if (!name) throw new Error(`${cmd("10and2 brain remove <name>")}: which computer (${cmd("10and2 brain status")} lists them).`);
      writeBrainEnv(removeMachine(settings(), name), path);
      ok(`Your brain no longer accepts ${bold(name)}`);
      return reload();
    }
    case "autostart": {
      const on = positional[2];
      if (on === "on") {
        settings();
        const s = await service.install(launch());
        if (s.elevated) startsAtSignIn(s, "10and2 brain autostart on");
        else if (s.running) ok("Your brain starts at login, and (re)started now"); else warn(`Installed at ${s.where}, but not running: see ${s.logs}`);
      } else if (on === "off") { await service.uninstall(); ok("Your brain stopped, and no longer starts at login"); }
      else if (on === "status" || on === undefined) { const s = await service.state(); say(s.installed ? `${s.running ? "Running" : "Not running"}; starts at login ${dim(`(${s.where})`)}.` : "Doesn't start at login."); }
      else throw new Error(`${cmd("10and2 brain autostart")} takes on, off or status.`);
      return;
    }
    default: throw new Error(`There's no "brain ${sub}" command. ${cmd("10and2 help")} lists them.`);
  }
}

async function brainSetup(service: Service, path: string) {
  if (readBrainEnv(path)) {
    say(`Your brain is already set up on this computer.\n`);
    return brainStatus(service, path);
  }
  const existing = readPolicyFile();
  const had = existing?.brain ? await new Credentials().load(originOf(existing.brain)) : null;
  if (had) {
    throw new Error(`This computer is connected to ${account(originOf(existing.brain), had.secret)}. ${cmd("10and2 revoke")} disconnects it; then run ${cmd("10and2 brain setup")} again.`);
  }
  const port = Number(flags.get("port") ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${cmd("--port")} is a port number, like ${DEFAULT_PORT}.`);

  say(`${bold("10 & 2")} ${dim("·")} your own brain, on this computer\n`);
  const { found, choice } = await chooseAgents("10and2 brain setup", existing);
  // From the environment when it's there (a script, or pasted where nobody sees it), else asked for without showing it.
  const key = process.env.OPENAI_API_KEY || await secret(`Your OpenAI API key ${dim("(from platform.openai.com; it stays on this computer)")}`); // provider-name-ok: which key to make (Jordan, 5 Nov)
  if (!key) throw new Error("Your brain needs your OpenAI API key, to talk and to read your threads. Run this again in a terminal, or with the key in OPENAI_API_KEY.");
  const name = await machineName();
  say();

  const origin = `http://127.0.0.1:${port}`;
  const policy = withDocuments(await policyFor(origin, existing, choice), await documentsFor(existing));
  // This computer's own connector, linked to it over loopback with a token only the two of them know.
  const token = randomBytes(32).toString("base64url");
  const vars = addMachine({
    OPENAI_API_KEY: key,
    // The phone sends it with every request (Settings → Advanced → Self-hosted brain).
    DRIVER_ACCESS_CODE: randomBytes(18).toString("base64url"),
    DRIVER_PORT: String(port),
  }, { name, tokenSha256: sha256(token), local: true });
  writeBrainEnv(vars, path);
  const saving = spinner("Saving this computer's key");
  const store = await new Credentials().save(origin, token).finally(() => saving.clear());
  writePrivate(defaultPolicyPath(), JSON.stringify(policy, null, 2) + "\n");
  ok(`Set up ${dim(`· your key and its settings are in ${path}, which only you can read`)}`);
  if (store !== "file") ok(`This computer's key to it is in ${where(store)}`);

  const brain = await startAtLogin(service, "Run your brain, and keep this computer connected to it, starting at login?", "10and2 brain autostart on", "10and2 autostart on");
  // From a terminal run as administrator the brain starts at the next sign-in, and this computer's connection with it,
  // so neither is waited for now.
  if (brain?.running || brain?.elevated) {
    const s = await new Service().install(launch());
    if (s.elevated) { if (!brain.elevated) startsAtSignIn(s, "10and2 autostart on"); }
    else if (s.running) await connected(origin, token);
    else warn(`This computer's connection is installed at ${s.where}, but isn't running: see ${s.logs}`);
  } else note(`To run it: ${cmd("10and2 brain run")} and ${cmd("10and2 run")}, each in a terminal you keep open; or ${cmd("10and2 brain autostart on")} and ${cmd("10and2 autostart on")}.`);
  canDo(policy, choice, found);
  await phone(vars);
}

/** What to enter on the phone, and how the phone reaches this computer (it only talks HTTPS). */
async function phone(vars: Record<string, string>) {
  const port = brainPort(vars);
  const tailnet = await tailnetName();
  say(`\n  ${bold("Your phone")} reaches your brain over HTTPS. ${tailnet ? "With Tailscale, run this once here:" : "Put it behind an HTTPS proxy, or use Tailscale and run this once here:"}`);
  say(`    ${cmd(`tailscale serve --bg ${port}`)}`);
  say(`\n  Then in 10 & 2 on your phone: Settings → Advanced → Self-hosted brain ${dim("(or “I run my own brain” when you sign in)")}`);
  note(`Address      ${bold(tailnet ? `https://${tailnet}` : "your proxy's https:// address")}`);
  note(`Access code  ${bold(vars.DRIVER_ACCESS_CODE)}`);
  note(dim(`${cmd("10and2 brain status --code")} shows them again.`));
  say(`\n  ${dim(`Other computers: ${cmd(`10and2 setup --brain=${tailnet ? `https://${tailnet}` : "<address>"} --token`)} there, then ${cmd("10and2 brain add …")} here.`)}`);
}

/** This computer's name on its tailnet (host.tailnet.ts.net), when Tailscale is running. */
async function tailnetName(): Promise<string | null> {
  const out = await runCommand("tailscale", ["status", "--json"]);
  try { return (JSON.parse(out ?? "").Self?.DNSName as string | undefined)?.replace(/\.$/, "") || null; } catch { return null; }
}

async function brainStatus(service: Service, path: string) {
  const vars = readBrainEnv(path);
  if (!vars) { say(`No brain of your own on this computer. ${cmd("10and2 brain setup")} sets one up.`); return; }
  await repairService(service);
  const origin = brainOrigin(vars);
  const up = await fetch(`${origin}/`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  const s = await service.state();
  if (!up) bad(`Not running. ${!s.installed ? `${cmd("10and2 brain run")} runs it, or ${cmd("10and2 brain autostart on")}.` : isAbsolute(s.logs) && !existsSync(s.logs) ? "It starts at your next sign-in." : `It should start at login; see ${s.logs}`}`);
  else {
    ok(`Running at ${origin}`);
    if (s.installed) (s.running ? ok : warn)(s.running ? "Starts at login" : `Starts at login, but isn't running: see ${s.logs}`);
    else note(dim(`Doesn't start at login (${cmd("10and2 brain autostart on")})`));
  }
  say();
  const list = machines(vars);
  note(`Accepts  ${list.length ? list.map((m) => m.local ? `${m.name} ${dim("(this computer)")}` : m.name).join(", ") : "no computers"}`);
  if (flags.has("code")) {
    const tailnet = await tailnetName();
    note(`Address  ${tailnet ? `https://${tailnet} ${dim(`(with ${cmd(`tailscale serve --bg ${brainPort(vars)}`)})`)}` : "your HTTPS proxy's address"}`);
    note(`Code     ${vars.DRIVER_ACCESS_CODE}`);
  } else note(dim(`The phone's address and access code: ${cmd("10and2 brain status --code")}`));
  note(dim(`Settings ${path}`));
}

/** Loads the brain built into this package, with this computer's settings; it runs until stopped. */
async function brainRun(path: string) {
  // Settings already in the environment win over the file (so does a brain set up entirely by hand, with no file).
  if (existsSync(path)) process.loadEnvFile(path);
  else if (!process.env.OPENAI_API_KEY) throw new Error(`There's no brain set up on this computer: ${cmd("10and2 brain setup")} sets one up.`);
  // The connector's own settings: the brain refuses them (it once read them itself), but here they're the connector's.
  delete process.env.T3_URL;
  delete process.env.T3_CLI;
  process.env.DRIVER_DB ||= brainDb();
  mkdirSync(dirname(process.env.DRIVER_DB), { recursive: true, mode: 0o700 });
  // Its own folder kept private even if it was made before; one set by hand is the user's to keep.
  if (process.env.DRIVER_DB === brainDb()) chmodSync(dirname(process.env.DRIVER_DB), 0o700);
  // Next to this file both in the package (dist/10and2.js) and in a checkout (src/main.ts, after `npm run build`).
  const bundle = new URL("../dist/brain/main.js", import.meta.url);
  if (!existsSync(bundle)) throw new Error("This copy of 10and2 was built without the brain: `npm run build` builds it.");
  // The brain shuts down on SIGTERM; on Windows its supervisor asks over IPC instead, and the console has its own signals.
  stopLikeSigterm();
  await import(bundle.href);
}

async function readExplicitStdin(): Promise<string | undefined> {
  let out = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    out += chunk;
    if (out.length > 2048) break;
  }
  return out.trim() ? out : undefined;
}

/** Handles `10and2 ask`, `tell`, `done`, `wait`, `cancel`, `mcp`, `instructions` (docs/launch/agent-cli.md). */
async function runSignalCommand(verb: string, rest: string[]) {
  if (verb === "instructions") { say(AGENT_INSTRUCTIONS); return; }
  if (verb === "mcp") { await runMcpServer(); return; }
  const parsed = parseSignalArgs(rest);
  if (parsed.error) { fail(parsed.error, 64); return; }
  // Plain text is always the default so `$(10and2 ask ...)` gets the answer; pass `--json` explicitly for JSON.
  const json = parsed.flags.has("json");
  const first = (k: string) => parsed.flags.get(k)?.[0];
  const callerIdentity = {
    envThread: process.env.TENANDTWO_THREAD,
    envSecret: process.env.TENANDTWO_SESSION_SECRET,
    t3ThreadId: process.env.T3CODE_THREAD_ID,
    source: first("source"),
  };

  if (verb === "cancel") {
    const id = parsed.positionals[0];
    const ownerToken = first("token") ?? process.env.TENANDTWO_OWNER_TOKEN;
    if (!id) { fail("Usage: 10and2 cancel <signal-id> [--token <owner-token>]", 64); return; }
    const r = await callSignalsIpc({ op: "cancel", id, ownerToken, ...callerIdentity }, { json });
    if (r.stdout) process.stdout.write(r.stdout + "\n");
    if (r.stderr) process.stderr.write(r.stderr + "\n");
    process.exitCode = r.exitCode;
    return;
  }

  if (verb === "wait") {
    const id = parsed.positionals[0];
    const ownerToken = first("token") ?? process.env.TENANDTWO_OWNER_TOKEN;
    if (!id) { fail("Usage: 10and2 wait <signal-id> [--token <owner-token>] [--timeout 5m]", 64); return; }
    const rawTimeout = first("timeout") ?? first("wait");
    const timeoutMs = rawTimeout ? parseDurationMs(rawTimeout) ?? undefined : undefined;
    if (rawTimeout && !timeoutMs) { fail(`Invalid duration "${rawTimeout}". Use e.g. 90s, 5m, 1h.`, 64); return; }
    const r = await callSignalsIpc({ op: "wait", id, ownerToken, timeoutMs, ...callerIdentity }, { json });
    if (r.stdout) process.stdout.write(r.stdout + "\n");
    if (r.stderr) process.stderr.write(r.stderr + "\n");
    process.exitCode = r.exitCode;
    return;
  }

  const textArg = parsed.positionals.join(" ").trim();
  if (!textArg) { fail(`Usage: 10and2 ${verb} "<message>" [options]`, 64); return; }
  const rawWait = first("wait");
  const waitMs = rawWait ? parseDurationMs(rawWait) ?? undefined : undefined;
  if (rawWait && !waitMs) { fail(`Invalid --wait duration "${rawWait}". Use e.g. 90s, 5m, 1h.`, 64); return; }
  const detailFlag = first("detail");
  const detail = detailFlag === "-" || parsed.flags.has("stdin") ? await readExplicitStdin() : detailFlag;

  const r = await callSignalsIpc({
    op: "submit",
    verb: verb as "ask" | "tell" | "done",
    text: textArg,
    choices: parsed.flags.get("choice"),
    confirm: parsed.flags.has("confirm"),
    yours: first("yours"),
    held: first("held"),
    readPath: first("read"),
    detail,
    wantsCall: parsed.flags.has("call"),
    requireCall: parsed.flags.has("require-call"),
    key: first("key"),
    source: first("source"),
    async: parsed.flags.has("async"),
    waitMs,
    envThread: process.env.TENANDTWO_THREAD,
    envSecret: process.env.TENANDTWO_SESSION_SECRET,
    t3ThreadId: process.env.T3CODE_THREAD_ID,
    callerPid: process.ppid,
  }, { json });

  if (r.stdout) process.stdout.write(r.stdout + "\n");
  if (r.stderr) process.stderr.write(r.stderr + "\n");
  process.exitCode = r.exitCode;
}
