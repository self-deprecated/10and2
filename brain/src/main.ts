// Wires the brain together: store, machine connectors, briefing, proposals, voice server,
// and demo mode beside them (or instead of them, with DRIVER_DEMO=only).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "./config.ts";
import { DICTATE_BATCH_KEPT_MS, READINGS_KEPT_MS, Store } from "./store.ts";
import { RemoteAdapter } from "./connectors.ts";
import { Machines } from "./machines.ts";
import { makeLlm, type Llm, type Used } from "./llm.ts";
import { COST_DAYS, dayOf, recorder, type Op } from "./spend.ts";
import { syncVisits } from "./reads.ts";
import { modelRewriter } from "./reading.ts";
import { openAiSpeech, SESSION_MS, Speech, withElevenLabs, type SpeechUsed } from "./voice/speech.ts";
import { elevenLabsHasCredits, elevenLabsSpeech } from "./voice/elevenlabs.ts";
import { ELEVEN_READER } from "./models.ts";
import { modelClassifier, modelOpener } from "./briefing.ts";
import { modelBriefingWriter } from "./briefing-reading.ts";
import { modelRouter, modelSplitter } from "./dictate-split.ts";
import { modelDecisionExtractor } from "./decisions-extract.ts";
import { modelTriageCluster } from "./triage.ts";
import { modelTitler } from "./titles.ts";
import { modelPurposer } from "./purposes.ts";
import { modelJudge, modelReader, PRESETS_SHIP, rulesAI } from "./reader.ts";
import { startServer, type DemoWorlds, type ServerDeps } from "./server.ts";
import { wake, wire } from "./world.ts";
import { Ringer } from "./ring.ts";
import { Engine, questionReader } from "./engine.ts";
import { privacyOf } from "./privacy.ts";
import { demoWorld, demoWriter } from "./demo/world.ts";
import { hangup } from "./voice/live.ts";
import { nodeSocket } from "./voice/socket-node.ts";
import { dirFiles } from "./files.ts";
import { Hangups } from "./voice/hangups.ts";
import { Waits } from "./waits.ts";
import { Recordings } from "./voice/recording.ts";
import { Flags } from "./flags.ts";
import { brainRev, describe, spokenHost } from "./util.ts";
import { Analytics, tagged } from "./analytics.ts";

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
// Which brain is running, for the phone, recordings, flags and the log.
const rev = brainRev();
log(`driver brain ${rev}`);
// A stray rejection must never take the brain down mid-drive: log it and carry on.
const cfg = loadConfig();
// Usage analytics (docs/launch/contracts.md §5): nothing is sent without POSTHOG_KEY, or before the phone says who it is.
const analytics = new Analytics({ key: cfg.posthogKey, host: cfg.posthogHost, env: cfg.env, runtime: "lattice", brainRev: rev, mode: "lattice", log });
log(`analytics: ${analytics.enabled ? `to ${cfg.posthogHost} (${cfg.env})` : "off (no POSTHOG_KEY)"}`);
process.on("unhandledRejection", (e) => {
  log(`unhandled rejection: ${e instanceof Error ? e.stack : e}`);
  analytics.exception("unhandled", e);
});
const store = new Store(cfg.db);
store.recoverExecutingProposals();

// Sessions bill at OpenAI until it ends them. Any a previous run didn't see confirmed over (a crash, a failed
// hang-up) is hung up now, and retried until OpenAI confirms.
const hangups = new Hangups({ store, hangup: (id) => hangup(cfg.apiKey, id), log, track: analytics.track });
hangups.resume();
const llm = makeLlm(cfg.apiKey);
// What every model call costs (spend.ts), in the store beside everything else: all of it on Jordan's own key.
const spent = recorder(store, log);
const spending = (op: Op): Llm => {
  const used = (u: Used) => spent({ op, ...u });
  return { json: (call, name, schema) => llm.json({ ...call, spent: used }, name, schema), text: (call) => llm.text({ ...call, spent: used }) };
};
const state = dirname(cfg.db);
// The brain's files (recordings, read-aloud audio, flags, the phone's logs), next to the database.
const files = dirFiles(state);
// Each session's event stream, next to the database, for reading back and replaying (test/replay.ts). Old recordings
// expire even with recording turned off.
const recordings = new Recordings(files, { days: cfg.recordingDays, maxMb: cfg.recordingsMaxMb, log });
// Replies read aloud: their audio next to the database, and their prepared text for a month.
// The engine is DRIVER_TTS_MODEL (Lattice reads no Ops settings); the Realtime one encodes with aac.wasm.
const reader = { openSocket: nodeSocket, aac: new WebAssembly.Module(readFileSync(new URL("./voice/aac/aac.wasm", import.meta.url))) };
// With ELEVENLABS_API_KEY, ElevenLabs reads while its credits last, one engine a listening session (reading-engine.md, S1).
const speechSpent = (u: SpeechUsed) => spent({ op: "speech", ...u });
const speech = new Speech(files, {
  synthesize: withElevenLabs(openAiSpeech(cfg.apiKey, speechSpent, reader), cfg.elevenLabsKey ? elevenLabsSpeech(cfg.elevenLabsKey, reader.aac, speechSpent) : null),
  engine: () => cfg.ttsModel,
  prefer: cfg.elevenLabsKey ? { engine: ELEVEN_READER, available: () => elevenLabsHasCredits(cfg.elevenLabsKey, log) } : undefined,
  affinityMs: SESSION_MS,
  days: cfg.speechDays, maxMb: cfg.speechMaxMb, log,
});
// Old recordings and audio go now and every hour, whatever else the brain is doing.
// Dictated threads (dictate-split.ts) go after 14 days untouched, as reads already stop showing them.
const prune = () => void Promise.all([recordings.prune(), speech.prune(), Promise.resolve().then(() => {
  store.pruneCosts(dayOf(Date.now() - COST_DAYS * 86_400_000));
  store.pruneDictateBatches(Date.now() - DICTATE_BATCH_KEPT_MS);
})]);
prune();
setInterval(prune, 3600_000).unref();
/** What the real brain and every demo world have in common. */
const common = {
  log, speech, files, openSocket: nodeSocket, brainRev: rev, profiles: cfg.launchProfiles, recordings: cfg.recordSessions ? recordings : undefined, analytics,
  // The one consent (contracts §5), taken by the server from each request as it arrives; in memory on Lattice.
  consent: analytics.consent,
  rewrite: modelRewriter(spending("rewriter"), cfg.rewriteModel), rewriteChunkChars: cfg.rewriteChunkChars, leadInColdHours: cfg.leadInColdHours,
  writeBriefing: modelBriefingWriter(spending("briefing_writer"), cfg.openerModel),
  spent,
};
// A moment flagged in a call ("debug this"), for agents to review: next to the database, pointing at the recordings.
const flagsIn = (dir: string, s: Store) => new Flags(files, { store: s, log, dir });

// Demo mode: a fresh in-memory world per demo. Its sessions' billing record outlives demos and restarts, in its own
// database, so a demo session is hung up like any other; its flags are kept apart from the real ones.
let demo: DemoWorlds | undefined;
if (cfg.demo !== "off") {
  // Its analytics are the same person's, counted as mode "demo".
  const demoAnalytics = tagged(analytics, { mode: "demo" });
  const demoHangups = new Hangups({ store: new Store(join(state, "demo-sessions.db")), hangup: (id) => hangup(cfg.apiKey, id), log: (m) => log(`demo: ${m}`), track: demoAnalytics.track });
  demoHangups.resume();
  const write = demoWriter(spending("demo_writer"), cfg.rewriteModel);
  demo = () => demoWorld({ ...common, analytics: demoAnalytics, hangups: demoHangups, write, flags: (s) => flagsIn("demo-flags", s) });
}

let deps: ServerDeps;
let closeWork = async () => {};
if (cfg.demo === "only") {
  log("demo: every request is a demo (DRIVER_DEMO=only); not reaching T3");
  const world = await demo!();
  deps = world;
  closeWork = () => world.close();
} else {
  const connectors = cfg.connectors.map((c) => ({ ...c, adapter: new RemoteAdapter(c.name) }));
  const adapter = new Machines(connectors.map((c) => ({ ...c, said: c.local ? spokenHost() : undefined })), log);
  const { briefing, conversations, proposals, waits, later } = wire({
    adapter, store, classify: modelClassifier(spending("classifier"), cfg.classifyModel), writeOpener: modelOpener(spending("opener"), cfg.openerModel),
    title: modelTitler(spending("titler"), cfg.openerModel), purpose: modelPurposer(spending("purposer"), cfg.classifyModel), profiles: cfg.launchProfiles, log,
    track: analytics.track, onDemand: true,
  });
  // A phone can register to be rung, but this brain has no push key, so nothing rings (docs/launch/ring.md); nor does it
  // send notifications yet. The engine (engine.ts) is always on here: following, and its reach-outs, kept for a call. Its
  // one timer, at `engine.due()`, keeps the rules' time: the waits' too, which no longer poll.
  const ringer = new Ringer({ waits, store, log, track: analytics.track, names: () => privacyOf(store).names });
  // Stage 3.5: "needs my input"'s judged half by the thread's card, only once Jordan says (reader.ts `NEEDS_YOU_SHIPS`);
  // your own words read, and their clauses judged, only while the reader's eval says so (`READER_SHIPS`); the app's two
  // conditions judged on their own switch (`PRESETS_SHIP`).
  const engine = new Engine({
    adapter, store, waits, ringer, later, name: (i) => briefing.names().get(i.id) ?? i.title, read: questionReader(briefing, adapter), log, track: analytics.track,
    ...rulesAI({ needsYou: (id) => briefing.needsYou(id), reader: () => modelReader(spending("rules_reader"), cfg.classifyModel), judge: () => modelJudge(spending("rules_judge"), cfg.classifyModel), presets: PRESETS_SHIP }),
  });
  // A machine's report wakes the briefing, the waits and the engine, as the cloud's does (docs/launch/engine.md §7).
  wake(adapter, briefing, waits, engine);
  void briefing.refresh().catch((e) => {
    log(`briefing: first refresh failed: ${describe(e)}`);
    analytics.exception("briefing", e);
  });
  // Expired snoozes and threads going stale produce no T3 event, so look again every hour. Replies read in full that a
  // machine hasn't been told about yet (it was asleep) are sent again then too.
  setInterval(() => {
    briefing.refresh().catch((e) => {
      log(`briefing: hourly refresh failed: ${describe(e)}`);
      analytics.exception("briefing", e);
    });
    void syncVisits({ adapter, briefing, store, log });
  }, 3600_000).unref();
  store.forgetReadings(Date.now() - READINGS_KEPT_MS);
  deps = { ...common, connectors, adapter, briefing, proposals, store, conversations, waits, hangups, flags: flagsIn("flags", store), refresh: () => briefing.refresh(), ringer, engine,
    dictate: { route: modelRouter(spending("dictate_route"), cfg.openerModel), split: modelSplitter(spending("dictate_split"), cfg.openerModel) },
    decide: { extract: modelDecisionExtractor(spending("decision_extract"), cfg.openerModel), cluster: modelTriageCluster(spending("triage_cluster"), cfg.classifyModel) } };
  closeWork = () => adapter.close();
}
const server = startServer(cfg, deps, demo);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  await server.close().catch(() => {});
  // A session's recording is written after it; wait for its last lines (2 s at most).
  await recordings.close();
  await analytics.flush();
  await closeWork();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
