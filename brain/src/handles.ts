// Spoken handles: the names the voice agent uses instead of IDs. A handle is the thread's own title, said aloud,
// because that's what the user sees in T3; titles can repeat, so uniqueness and resolution are done in code.
import type { Adapter } from "./adapter.ts";

// A spoken handle can also include a project or machine with these symbols. Read them the same way everywhere.
const spelledOut = (s: string) => s.replace(/→|->|=>/g, " to ").replaceAll("&", " and ")
  .replace(/\b([a-z])(\+\+|#)(?![\p{L}\p{N}])/giu, (_, letter, suffix) => letter + (suffix === "#" ? " sharp" : " plus plus"))
  .replace(/[*_`#[\]]/g, "");

/** "10and2" is heard as "10 and 2": a number, "and" and a number, however they're written. */
const spacedAnd = (s: string) => s.replace(/(?<![\p{L}\p{N}])(\d+)and(\d+)(?![\p{L}\p{N}])/giu, "$1 and $2");

/** A title as it's said: "Driver iOS → TestFlight (Quartz)" becomes "Driver iOS to TestFlight, Quartz". */
export function spokenTitle(title: string): string {
  return spelledOut(title)
    .replace(/\s*\(([^)]*)\)/g, ", $1")
    .replaceAll("\uE000", "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Keep accents, writing systems and the combining marks in a word. A spelling in decomposed Unicode is the same word. */
export const norm = (s: string) => spacedAnd(s.normalize("NFC")).toLowerCase()
  // speechTokens may already have split off the last period of “a.m.” as a sentence end.
  .replace(/(?<!\p{L})([ap])\.m\.?(?=\W|$)/gu, "$1m").replace(/(\d)(am|pm)\b/g, "$1 $2")
  // Zero padding belongs to the clock. In release numbers, 1.05 and 1.5 can be different releases.
  .replace(/\b0?(\d{1,2})(?::(\d\d))?(?=\s*(?:am|pm)\b)/g, (_, hour, minute) => minute && minute !== "00" ? hour + " " + Number(minute) : hour)
  .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)?.join(" ") ?? "";

export const STOP = new Set(
  "a an and the to of in on for with then that this these those it its is be by at from one ones thread threads please just".split(" "),
);
/** Crude stem so "settle"/"settles"/"settled"/"settling" and "rollouts"/"rollout" meet. */
export const stem = (w: string) => {
  const s = w.replace(/(ing|ed|es|s)$/, "").replace(/e$/, "");
  return s.length >= 2 ? s : w;
};

const UNITS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

/**
 * Numbers said as words become digits: "thirteen" → 13, "twenty one" → 21. Search can leave a lone "one"
 * as filler. Names and readbacks use 1, handling “the noctalia one” separately from “release one”.
 */
function digits(words: string[], one: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const u0 = UNITS.indexOf(w);
    if (u0 >= 1 && u0 <= 9 && words[i + 1] === "hundred") {
      // "one hundred and twenty three" → 123
      let n = u0 * 100;
      i++;
      if (words[i + 1] === "and") i++;
      const t = Object.hasOwn(TENS, words[i + 1]) ? TENS[words[i + 1]] : 0;
      if (t) {
        n += t;
        i++;
        const u = UNITS.indexOf(words[i + 1]);
        if (u >= 1 && u <= 9) (n += u), i++;
      } else {
        const u = UNITS.indexOf(words[i + 1]);
        if (u >= 1) (n += u), i++;
      }
      out.push(String(n));
    } else if (Object.hasOwn(TENS, w)) {
      const u = UNITS.indexOf(words[i + 1]);
      if (u >= 1 && u <= 9) i++;
      out.push(String(TENS[w] + (u >= 1 && u <= 9 ? u : 0)));
    } else if (UNITS.includes(w) && (one || w !== "one")) out.push(String(UNITS.indexOf(w)));
    else out.push(w);
  }
  return out;
}

/** The words of a name or of a request, with spoken numbers as digits: "Fix login in proj thirteen" → […, "proj", "13"]. */
export const tokens = (s: string) => digits(norm(s).split(" ").filter(Boolean), false);

/** Spoken versions use the same words as the written release: "v two point three" and "version 2.3" say "v2 3". */
function heardWords(s: string): string[] {
  // Keep a language name indivisible. A shortened "C compiler" can't stand for "C++ compiler".
  const phrase = norm(s).replace(/\b([a-z]) (sharp|plus plus)\b/g, (_, letter, suffix: string) => letter + suffix.replace(" ", ""));
  const words = digits(phrase.split(" ").filter(Boolean), true);
  const out: string[] = [];
  for (const [i, w] of words.entries()) {
    if ((w === "point" || w === "dot") && /^v?\d+$/.test(out.at(-1) ?? "") && /^\d+$/.test(words[i + 1])) continue;
    if (/^\d+$/.test(w) && /^(v|version)$/.test(out.at(-1) ?? "")) out[out.length - 1] = "v" + w;
    else out.push(w);
  }
  return out;
}

/** Clause marks in speechTokens. Words are lowercase letters and digits only, so no word can equal a mark. */
const BREAK = ".";
const COMMA = ",";
/**
 * Where the voice model began a new utterance (after a hand-off or a tool result). The brain writes it into its own copy
 * of what was said (`UTTERANCE` in Conversations), never into the transcript, so it can start a sentence the live
 * transcript glued on ("Let me check.Settle Agent Reel."), but it never ends one: "ASP.NET" split by a hand-off is
 * still one word.
 */
export const UTTERANCE = "\uE000";
const START = ">";
/** "Meh+Z" is said, and by some voice models written, "Meh plus Z" (30 December: its readback wasn't heard, so a yes to it did nothing). */
const PLUS = /(?<=[\p{L}\p{N}])\s?\+\s?(?=[\p{L}\p{N}])/gu;
/**
 * What was said, word for word, with every number as digits, and clause marks where punctuation ends a word: a sentence
 * or clause end (. ? ! : ;), a dash between words, or a comma. Punctuation inside a word ("v1.2", "1,000", "ASP.NET",
 * "README.md", "To-dos") is not a mark, but a sentence end glued to a capitalised word is ("Okay.Snooze Agent Reel"): the
 * live transcript doesn't space two utterances, and the brain's own mark (`UTTERANCE`) lands only before the first words
 * after a tool result, which may be a filler said late. So is a word the voice model cut off ("Ok- Start a new thread…",
 * 2 November: the readback that followed wasn't heard, and the user's "Do it" was refused).
 */
export function speechTokens(s: string): string[] {
  const out: string[] = [];
  // Utterances the voice model starts afresh are also separated where the transcript is recorded (VoiceSession).
  for (const part of spelledOut(s.replace(PLUS, " plus ")).split(/([.?!:;]+(?=\s|$|["'”’)])|[.?!]+(?=[A-Z][a-z])|[。！？；：]+|[，、]|,(?=\s|$)|[–—]+|(?<=[\p{L}\p{N}])-+(?=\s|$)|(?<=\s)-+(?=\s)|\uE000)/u)) {
    if (!part) continue;
    if (part === UTTERANCE) out.push(START);
    else if (/^(?:[.?!:;。！？；：]+|[-–—]+)$/.test(part)) out.push(BREAK);
    else if (/^[,，、]$/.test(part)) out.push(COMMA);
    else out.push(...heardWords(part));
  }
  // A thread in no project is said "with no project", as the voice is told to, or "in No project": one and the same.
  return out.map((w, i) => (w === "in" && /^(?:no|unknown)$/.test(out[i + 1] ?? "") && out[i + 2] === "project" ? "with" : w));
}

/**
 * A name as heard: its words, numbers as digits, no marks. The one key for "do these names sound the same": handles are
 * made unique under it, and the heard gate compares with it. Symbols without a spoken form and emoji aren't heard,
 * so "Ship 🚀" and "Ship" share a key, and get told apart in their handles instead.
 */
export const sayKey = (s: string) => speechTokens(s).filter((w) => !mark(w)).join(" ");

const mark = (w: string | undefined) => w === BREAK || w === COMMA || w === START;
/** "the thread called" (or "your thread called", "… named") at `at`, as speechTokens. */
const calledAt = (s: string[], at: number) => (s[at] === "the" || s[at] === "your") && s[at + 1] === "thread" && (s[at + 2] === "called" || s[at + 2] === "named");
/** Whether a speechTokens token is a clause mark rather than a word. */
export const isMark = (w: string) => mark(w);

/**
 * Whether `spoken` (speechTokens) says `head` word for word as the start of a clause, ignoring marks between its words
 * (titles have commas: "TestFlight, Quartz"), followed by `next` or, when `next` is null, by the end of a sentence:
 * "Okay. Archive Agent Reel. Shall I…" and "Archive Agent Reel, shall I go ahead?" say "archive agent reel";
 * "Archive Agent Reel's dashboard", "Archive Agent Reel, the dashboard", "Archive Agent Reel Dashboard" and "Archive
 * Archive Agent Reel" don't. `where` may follow the head, word for word: the thread's project, "in sd", which a
 * readback says but which the name alone already identifies, or only its first clauses ("in sd" of "in sd, on
 * Quartz"), when `where` keeps its clause marks. `named`: where in `head` the thread's name starts, before which "the
 * thread called" (the setting `threadNames`, which the voice model says in readbacks too) is passed over: "Snooze the
 * thread called Agent Reel" says "snooze agent reel" (named 1), but "The thread called Archive Agent Reel" doesn't say
 * "archive agent reel": there "archive" is part of a name. `clauses` follow `where`, in order, each word for word and each
 * left out only when it's `optional`: a new thread's profile and model ("…, with the Plan profile, using Claude Opus
 * 5.5, with this…"), any of which may be needed while one before it isn't.
 */
export function saysHead(spoken: string[], head: string[], next: string | string[] | null, where: string[] = [], named?: number, clauses: { words: string[]; optional: boolean }[] = []): boolean {
  const after = typeof next === "string" ? [next] : next;
  start: for (let i = 0; i < spoken.length; i++) {
    // A clause starts after any mark, including where a new utterance began.
    if (i > 0 && !mark(spoken[i - 1])) continue;
    let j = i;
    for (const [n, w] of head.entries()) {
      if (j > i) while (mark(spoken[j])) j++;
      // Only where the name starts, and not when the head says it there itself.
      if (n === named && calledAt(spoken, j) && !calledAt(head, n)) j += 3;
      if (spoken[j++] !== w) continue start;
    }
    if (where.length) {
      // The place may also stop at one of its own clause ends: "in sd" of "in sd, on Quartz" (the voice model often
      // leaves the machine out). The name alone already identifies the thread, so each clause of the place is optional.
      let k = j;
      let clause = -1;
      // Speech-to-text may glue the place's first clause into one word: "Remove Noctalia Bottom Bar, innix." for "in
      // nix" (19 November, eval: the yes was refused twice and nothing was settled).
      const cut = where.findIndex(mark);
      const first = cut < 0 ? where : where.slice(0, cut);
      let g = j;
      while (mark(spoken[g])) g++;
      const glued = first.length > 1 && spoken[g] === first.join("");
      if (glued) k = g + 1;
      for (const w of glued ? where.slice(first.length) : where) {
        if (mark(w)) {
          clause = k;
          continue;
        }
        while (mark(spoken[k])) k++;
        if (spoken[k] === w) {
          k++;
          continue;
        }
        // Speech-to-text may split a compound project name into two words: "in T3 Code" for "in t3code" (2 December, eval).
        if (k + 1 < spoken.length && !mark(spoken[k]) && !mark(spoken[k + 1]) && `${spoken[k]}${spoken[k + 1]}` === w) {
          k += 2;
          continue;
        }
        k = -1;
        break;
      }
      if (k >= 0) j = k;
      else if (clause >= 0) j = clause;
    }
    for (const c of clauses) {
      const end = clauseAt(spoken, j, c.words);
      if (end >= 0) j = end;
      else if (!c.optional) continue start;
    }
    if (after === null) {
      // Only a real sentence end finishes the name; never the end of what's been said so far (the name may go on:
      // "Agent Reel" → "… Dashboard"), nor an utterance start. A comma does only before the readback's own question.
      // The transcript sometimes puts a period before the project or machine. If it didn't match above,
      // “Archive API. In billing.” can't count as omitting the project. A list can have a next title starting “In”.
      if (spoken[j] === BREAK && (named === 1 || (named === undefined && where.length))) {
        let k = j + 1;
        while (mark(spoken[k])) k++;
        if (spoken[k] === "in" || spoken[k] === "on" ||
          (spoken[k] === "with" && /^(?:no|unknown)$/.test(spoken[k + 1]) && spoken[k + 2] === "project")) continue;
      }
      if (spoken[j] === BREAK || (spoken[j] === COMMA && spoken[j + 1] === "shall")) return true;
      continue;
    }
    // The words that follow, each perhaps after a mark: "with this" for a new thread, so "with the Plan profile" isn't it.
    let k = j;
    if (after.every((w) => {
      while (mark(spoken[k])) k++;
      return spoken[k++] === w;
    })) return true;
  }
  return false;
}

/**
 * Where `words` end when `spoken` says them from `at`, perhaps after marks, or -1. A number's point is heard between its
 * digits: "Opus five point five" says "opus 5 5" (Opus 5.5).
 */
function clauseAt(spoken: string[], at: number, words: string[]): number {
  let k = at;
  for (const [n, w] of words.entries()) {
    while (mark(spoken[k])) k++;
    if (n > 0 && (spoken[k] === "point" || spoken[k] === "dot") && /^\d+$/.test(words[n - 1]) && /^\d+$/.test(w)) k++;
    if (spoken[k++] !== w) return -1;
  }
  return k;
}

const significant = (w: string) => !STOP.has(w) && (w.length > 1 || !/^[a-z]$/.test(w));

/** Search and briefing words. A single ideograph or digit can be the whole name. */
export function wordsOf(s: string, one = false): string[] {
  return [...new Set(digits(norm(s).split(" ").filter(Boolean), one).filter(significant))];
}

/** `wordsOf`, stemmed for comparing. Stem once only: stemming is not idempotent ("release" → "releas" → "rele"). */
export function keyWords(s: string, one = false): string[] {
  return [...new Set(wordsOf(s, one).map(stem))];
}

/**
 * A name's words and how it sounds, kept: a call checks what the voice says against every thread's name, settled ones
 * too. On 24 December, with 1,325 of them, one sentence naming 11 threads was compared by parsing each name again each
 * time, for over 30 s: Cloudflare reset the brain mid-call.
 */
const parsedNames = new Map<string, { words: string[]; key: string }>();
const MAX_PARSED = 10_000;
function parsedName(name: string) {
  let p = parsedNames.get(name);
  if (!p) {
    if (parsedNames.size >= MAX_PARSED) parsedNames.clear();
    parsedNames.set(name, (p = { words: keyWords(name, true), key: sayKey(name) }));
  }
  return p;
}

/** What was said, parsed once for all the names it's checked against. `named`: the words of each name it says, or null. */
export type Heard = { said: string; words: Set<string>; key: string; named: Map<string, Set<string> | null> };
export const heardIn = (said: string): Heard => ({ said, words: new Set(keyWords(said, true)), key: ` ${sayKey(said)} `, named: new Map() });
const parsed = (said: string | Heard) => (typeof said === "string" ? heardIn(said) : said);

/** The words of `name` that were heard, when that's enough of them to name it (`mentions`); else null. */
function wordsHeard(heard: Heard, name: string): Set<string> | null {
  let found = heard.named.get(name);
  if (found === undefined) {
    const { words, key } = parsedName(name);
    const said = words.filter((w) => heard.words.has(w));
    const need = words.length <= 3 ? words.length : Math.ceil((words.length * 2) / 3);
    const names = words.length ? said.length >= need : !!key && heard.key.includes(` ${key} `);
    heard.named.set(name, (found = names ? new Set(said) : null));
  }
  return found;
}

/** `mentionsThread`. `others` may be only the names it says: no other matters. */
function namesBest(heard: Heard, name: string, others: string[]): boolean {
  const mine = wordsHeard(heard, name);
  if (!mine) return false;
  const { key } = parsedName(name);
  return !others.some((o) => {
    const theirs = wordsHeard(heard, o);
    return !!theirs && theirs.size > mine.size && parsedName(o).key !== key && [...mine].every((w) => theirs.has(w));
  });
}

/**
 * Whether `said` names this thread rather than another whose name better explains the same words:
 * "Agent Reel Dashboard says…" mentions "Agent Reel Dashboard", not "Agent Reel";
 * "Debug flag 15:51 UTC" mentions "Debug flag 15:51 UTC", not "Debug flag 15:19 UTC".
 * When in doubt it says no, which only keeps a reply as news.
 */
export function mentionsThread(said: string | Heard, name: string, others: string[]): boolean {
  return namesBest(parsed(said), name, others);
}

/** `said` without "in <project>", which says where something is: it names no thread called by the project's words. */
export function withoutPlace(said: string, group: string): string {
  const place = norm(group.split(",")[0] ?? "");
  return place ? ` ${norm(said)} `.split(` in ${place} `).join(" ") : said;
}

/** Words that move a conversation along rather than say anything about a thread: "okay, next up, let's look at …". */
const STEERING = new Set(
  ("let lets look next now up okay ok then right alright well so also too finally lastly another more move moving start go turn onto over " +
    "first last shall we us you your want about what how here there hear check see").split(" ").map(stem),
);

/**
 * Whether sentence `said` tells something about this thread (in project `group`), not only names it: not a question,
 * and at least two words about it beyond its name, its project and steering words. Where the sentence names other
 * threads too, only the words from this thread's name to the next one's count, so "A now sends people home, and B took
 * the dock off" tells both, while "A, B and C finished." and "Next up is C." tell none. When in doubt it says no, which
 * only means the thread's summary may be told again.
 */
/** A question sentence that reports what a thread is asking ("API asks: should it merge now?"), not a steering or first-person question. */
const REPORTS_QUESTION = /\b(?:asks|asking|asked|wants to know|is wondering|waiting (?:on|for)|needs (?:a |your )?(?:decision|ok|okay|answer|input))\b/i;
const STEERING_QUESTION = /^(?:(?:i|we)(?:(?:'|\u2019)(?:m|re|ve|d|ll)|\s+(?:am|was|were|want|wanna|wonder|have|need|think))|(?:should|shall|would|could|can|do|did|will|want)\s+(?:i|we|you|me))\b/i;

export function tellsAbout(sentence: string | Heard, name: string, group: string, others: string[]): boolean {
  const heard = parsed(sentence);
  const { said } = heard;
  const trimmed = said.trim();
  if ((trimmed.endsWith("?") && (STEERING_QUESTION.test(trimmed) || !REPORTS_QUESTION.test(trimmed)))) return false;
  if (!wordsHeard(heard, name)) return false;
  const spoken = others.filter((o) => wordsHeard(heard, o));
  if (!namesBest(heard, name, spoken)) return false;
  const project = new Set(keyWords(group, true));
  // A thread named only by its project's words isn't said by "in <project>", which goes with another thread's name.
  if (keyWords(name, true).every((w) => project.has(w)) && !mentionsThread(withoutPlace(said, group), name, others)) return false;
  const tokens = digits(norm(said).split(" ").filter(Boolean), true).filter(significant).map(stem);
  // Where a name is said: the start of the run of words that has most of it, so "Fix login redirect … Update login
  // screen" finds each name where it is, not at the first "login".
  const at = (n: string) => {
    const words = new Set(keyWords(n, true));
    let best = -1;
    let most = 0;
    tokens.forEach((t, i) => {
      if (!words.has(t)) return;
      const has = new Set(tokens.slice(i, i + words.size).filter((w) => words.has(w))).size;
      if (has > most) [best, most] = [i, has];
    });
    return best;
  };
  const from = at(name);
  const known = new Set([...keyWords(name, true), ...project]);
  // A name whose every word is the project's isn't another thread said: on 25 November a thread named only by its
  // project's word cut every "…, in <project> on Lattice, …" short, and no rundown slot was heard. One that has a word
  // of its own is ("Onboarding Copy" after "Driver Onboarding", in driver), though this thread's name has that word too.
  const named = spoken.filter((o) => parsedName(o).key !== parsedName(name).key && !parsedName(o).words.every((w) => project.has(w)) && namesBest(heard, o, spoken));
  const about = tokens.slice(named.length ? from : 0, Math.min(tokens.length, ...named.map(at).filter((i) => i > from)));
  return new Set(about.filter((t) => !known.has(t) && !STEERING.has(t))).size >= 2;
}

/** Whether `said` names `name` the way the briefing's names are heard: most of its words (all, for up to three). */
export function mentions(said: string | Heard, name: string): boolean {
  return !!wordsHeard(parsed(said), name);
}

export type Named = { id: string; handle: string; group: string; title: string };

/**
 * Makes every handle sound distinct (`sayKey`): a duplicate gets "in <group>", then "number 2" after its name if it still
 * clashes. Never after the group: "in shop, on Laptop 2" reads as a second computer.
 */
export function uniqueHandles(items: Named[]): Map<string, string> {
  const out = new Map<string, string>();
  const byHandle = new Map<string, Named[]>();
  for (const it of items) {
    const k = sayKey(it.handle);
    const bucket = byHandle.get(k);
    if (bucket) bucket.push(it);
    else byHandle.set(k, [it]);
  }
  const taken = new Set<string>();
  const next = new Map<string, number>();
  for (const group of byHandle.values()) {
    for (const it of group) {
      const name = it.handle.trim() || it.title;
      const place = group.length > 1 ? ` in ${it.group}` : "";
      let h = name + place;
      const key = sayKey(h);
      let candidate = key;
      let n = next.get(key) ?? 2;
      while (taken.has(candidate)) {
        h = `${name} number ${n++}${place}`;
        candidate = sayKey(h);
      }
      if (candidate !== key) next.set(key, n);
      taken.add(candidate);
      out.set(it.id, h);
    }
  }
  return out;
}

/**
 * What `uniqueHandles` made of a thread's name, as keys: the name itself, without the place it added, and the number it
 * was given, if any. A place or number that's in the thread's own title is part of its name.
 */
function ownName(n: Named): { name: string; number: string | null } {
  const title = sayKey(spokenTitle(n.title));
  const handle = sayKey(n.handle);
  if (handle === title) return { name: handle, number: null };
  // As one key: "in No project" is said "with no project".
  const place = ` ${sayKey(`in ${n.group}`)}`;
  const name = handle.endsWith(place) ? handle.slice(0, -place.length) : handle;
  const [, base, number] = (name !== title && /^(.+) number (\d+)$/.exec(name)) || [];
  return base ? { name: base, number: number! } : { name, number: null };
}

/** Where a thread is, as said after its name: "in driver", "in expo, on Quartz", "with no project, on Lattice". */
export const inGroup = (group: string) =>
  /^(?:no|unknown) project(?:$|, on )/i.test(group.trim()) ? group.trim().replace(/^\w+ project/i, (none) => `with ${none.toLowerCase()}`) : `in ${group}`;

/**
 * A thread as Driver says it: its name and its project, "Agent Reel, in sd". A name made unique by its project
 * ("Fix login in driver") already says it. `mid`: a sentence goes on after it ("Agent Reel, in sd, is settled").
 */
export function withGroup(handle: string, group: string, mid = false): string {
  const where = inGroup(group);
  return ` ${sayKey(handle)} `.includes(` ${sayKey(where)} `) ? handle : `${handle}, ${where}${mid ? "," : ""}`;
}

export type Resolution = { kind: "match"; item: Named } | { kind: "ambiguous"; options: Named[] } | { kind: "none" };

/** A conversation alias. “Release one” is Release 1. Only a wrapper like “the noctalia one” drops “one”. */
export function nameKey(spoken: string): string {
  const key = sayKey(spokenTitle(spoken));
  const filler = key.endsWith(" 1") && /^the .+ one$/.test(norm(spoken));
  return (filler ? key.slice(0, -2) : key).replace(/^(the|a) /, "").replace(/ thread$/, "");
}

const exactly = (spoken: string, items: Named[]) => {
  const key = nameKey(spoken);
  return items.filter((it) => nameKey(it.handle) === key || nameKey(it.title) === key);
};

/**
 * What to add when a name matches nothing and a computer leaves out settled threads (docs/launch/connector-threads.md):
 * it may be one of those, and how it comes back. Empty when none is left out.
 */
export function olderNote(adapter: Partial<Pick<Adapter, "connectionStatus">>): string {
  const left = (adapter.connectionStatus?.() ?? []).filter((c) => c.threads && c.threads.left > 0);
  if (!left.length) return "";
  const days = new Set(left.map((c) => c.threads!.days));
  const [n] = days.size === 1 ? days : [];
  return ` Settled threads with nothing new ${n ? `in the last ${n === 1 ? "day" : `${n} days`}` : "for a while"} aren't listed here. If it could be one of those, say so, and that a message to it in its own app brings it back.`;
}

/**
 * Which thread the user means, in this order: the thread a name already meant earlier in the conversation (`aliasId`),
 * an open thread with exactly that name, a settled one with exactly that name, then the closest open name, then the
 * closest settled one. Settled threads are only ever reported, never picked. A remembered name that now also exactly
 * names another thread is ambiguous: ask, don't guess.
 */
export function pick(spoken: string, open: Named[], settled: Named[], aliasId: string | null): Resolution | { kind: "settled"; item: Named } {
  const exactOpen = exactly(spoken, open);
  const remembered = aliasId ? open.find((it) => it.id === aliasId) : undefined;
  // A name that meant a thread now settled still means that thread: say so rather than drift to a similar open one.
  const rememberedSettled = aliasId && !remembered ? settled.find((it) => it.id === aliasId) : undefined;
  if (rememberedSettled) return { kind: "settled", item: rememberedSettled };
  if (remembered) {
    const others = exactOpen.filter((it) => it.id !== remembered.id);
    return others.length ? { kind: "ambiguous", options: [remembered, ...others].slice(0, 3) } : { kind: "match", item: remembered };
  }
  if (!exactOpen.length) {
    const exactSettled = exactly(spoken, settled);
    if (exactSettled.length) return { kind: "settled", item: exactSettled[0] };
  }
  const r = resolve(spoken, open);
  if (r.kind !== "none") return r;
  const s = resolve(spoken, settled);
  return s.kind === "match" ? { kind: "settled", item: s.item } : { kind: "none" };
}

/** Search can rank near misses. A change needs one name that accounts for *all* the words in the same order. */
type Destination = Resolution | { kind: "settled"; item: Named } | { kind: "renamed"; item: Named };

const choice = (options: Named[]): Resolution => options.length === 0 ? { kind: "none" }
  : options.length === 1 ? { kind: "match", item: options[0] } : { kind: "ambiguous", options: options.slice(0, 3) };

// A shortened title can leave words out. It can't borrow words from the project or a number from the middle
// of a different version (“release 2” for “release 3.2”), reverse a migration, or turn “cache” into “caches”.
function shortened(query: string, title: string): boolean {
  if (!query || !title) return false;
  if (query === title) return true;
  const words = query.split(" ");
  if (!words.some((w) => !STOP.has(w))) return false;
  const parts = title.split(" ");
  const number = (w: string) => /\p{N}/u.test(w);
  if (words.some(number) && words.filter(number).join(" ") !== parts.filter(number).join(" ")) return false;
  // A trailing number alone can be the entire difference between two names ("Clean cache beta" and
  // "Clean cache beta 2"). A shorter topic like "cache" can still find the thread if it's unique.
  if (title.startsWith(query + " ") && /^v?\d+(?: \d+)*$/.test(title.slice(query.length + 1))) return false;
  if ((" " + title + " ").includes(" " + query + " ")) return true;
  let at = 0;
  for (const w of parts) {
    if (w === words[at]) {
      if (++at === words.length) return true;
    } else if (at && /^(?:to|from|into|on|in|not|no|without)$/.test(w)) return false;
  }
  return false;
}

/**
 * An action's destination. The entire title or assigned handle wins over a shorter reference. An explicit
 * project or machine qualifies a title, never fills gaps in it. “Fix login on Quartz” works even if the
 * actual handle says “Fix login in expo, on Quartz”. No score, stemming, or arbitrary tie-break.
 *
 * A remembered ID may be gone, renamed, or share its former name with somebody else. Never transfer its
 * name to another ID. A rename can still be used with a fresh readback of its current name.
 */
export function pickAction(spoken: string, open: Named[], settled: Named[] = [], aliasId: string | null = null): Destination {
  const key = sayKey(spokenTitle(spoken));
  if (!key) return { kind: "none" };
  const bare = key.replace(/^(?:(?:the|your) thread (?:called|named)|the|a) /, "").replace(/ thread$/, "");
  const exact = (items: Named[], q: string) => items.filter((n) => sayKey(n.handle) === q || sayKey(spokenTitle(n.title)) === q);
  const remembered = aliasId && open.find((n) => n.id === aliasId);
  if (aliasId && !remembered) {
    const done = settled.find((n) => n.id === aliasId);
    return done ? { kind: "settled", item: done } : { kind: "none" };
  }
  for (const q of new Set([key, bare])) {
    const matches = exact(open, q);
    if (matches.length) {
      if (remembered && !matches.includes(remembered)) return choice([remembered, ...matches]);
      return choice(matches);
    }
    const done = exact(settled, q);
    if (done.length) return { kind: "settled", item: done[0] };
  }
  const filler = /^the .+ one$/.test(norm(spoken)) ? bare.replace(/ 1$/, "") : "";
  if (remembered) {
    // afterStart registers these aliases deliberately. An explicit project still has to be current.
    const fresh = /^(?:(?:the|your) )?new thread(?: in (.+))?$/.exec(key);
    if ((fresh && (!fresh[1] || projectKeys(remembered.group).includes(fresh[1]))) ||
      (filler && exact([remembered], filler).length)) return { kind: "match", item: remembered };
    return { kind: "renamed", item: remembered };
  }
  const fits = (n: Named) => {
    const title = sayKey(spokenTitle(n.title));
    const handle = sayKey(n.handle);
    if (!title || !handle) return false;
    const group = sayKey(n.group);
    const [, base, machine] = /^(.*), on (.+)$/i.exec(n.group) ?? [];
    const project = base ? sayKey(base) : group;
    // A generated “in project” is part of the exact handle only. It never gives the title extra words.
    const { name: named, number } = ownName(n);
    const names = [title, named];
    // Its generated number counts only after words of its name: "page number 2", or "page 2" where the name has no
    // number of its own ("bug 2" isn't the second "Fix bug 3"). "Number 2" alone is a place in a rundown, never a thread,
    // and a name with no letters ("2026") has to be said whole.
    const numbered = (q: string) => {
      const [, words, said] = /^(.+?)( number)? \d+$/.exec(q) ?? [];
      return number !== null && !!words && q.endsWith(` ${number}`)
        && (words.split(" ").some((w) => /\p{L}/u.test(w) && !STOP.has(w) && w !== "number") || (!!said && names.includes(words))) && names.some((name) => (!!said || !/\p{N}/u.test(name)) && shortened(words, name));
    };
    const inName = (q: string) => names.some((name) => shortened(q, name)) || numbered(q);
    const place = bare.replace(/ project$/, "");
    if (place && (place === project || place === group)) return true;
    if (inName(bare)) return true;
    for (const suffix of [` ${sayKey(`in ${n.group}`)}`, ...(base ? [` ${sayKey(`in ${base}`)}`] : []), ...(machine ? [" on " + sayKey(machine)] : [])]) {
      if (bare.endsWith(suffix) && inName(bare.slice(0, -suffix.length))) return true;
    }
    return !!filler && !/\p{N}/u.test(title) && inName(filler);
  };
  const possible = open.filter(fits);
  if (possible.length) return choice(possible);
  const done = settled.find(fits);
  return done ? { kind: "settled", item: done } : { kind: "none" };
}

/**
 * A project's name as compared with a spoken one: "agent-hearth" and "expo, on Quartz" are said "agent hearth" and
 * "expo on quartz", or just "expo".
 */
const projectKeys = (group: string) => [nameKey(group), nameKey(group.replace(/, on .+$/i, ""))];

/**
 * Matches what the user (or the model) called something against the known items. An exact handle or
 * title wins. Then a project's name alone ("the agent hearth thread") names that project's thread when it has
 * just one; with several (or a thread elsewhere whose own name says it all), it's for the user to say which.
 * Otherwise a candidate must cover most of the spoken words with words from its handle or title, and ties go
 * to the tighter name.
 */
export function resolve(spoken: string, items: Named[]): Resolution {
  const key = nameKey(spoken);
  if (!key) return { kind: "none" };
  for (const field of ["handle", "title"] as const) {
    const exact = items.filter((it) => nameKey(it[field]) === key);
    if (exact.length === 1) return { kind: "match", item: exact[0] };
    if (exact.length > 1) return { kind: "ambiguous", options: exact.slice(0, 3) };
  }
  const q = keyWords(spoken);
  if (q.length === 0) return { kind: "none" };
  const scored = items
    .map((it) => {
      const h = new Set(keyWords(it.handle));
      const t = new Set(keyWords(it.title));
      const g = new Set(keyWords(it.group));
      // A number the brain gave it says which of two, never what it's called: "number 2" alone names nothing.
      // Nor does the place in its handle, for either of the two: "on Laptop" isn't the one without a number.
      const { name, number } = ownName(it);
      const own = number === null && !items.some((o) => o !== it && o.title === it.title && o.group === it.group) ? h : new Set(keyWords(name));
      const named = q.filter((w) => own.has(w) || t.has(w)).length;
      const covered = q.filter((w) => h.has(w) || t.has(w) || g.has(w)).length;
      const score = q.reduce((s, w) => s + (h.has(w) ? 2 : t.has(w) ? 1 : 0), 0);
      // Words in the candidate's handle the user didn't say: fewer means a tighter match.
      const extra = [...h].filter((w) => !q.includes(w)).length;
      return { it, named, covered, score, extra };
    })
    .filter((x) => x.named > 0 && x.covered >= Math.ceil((q.length * 2) / 3))
    .sort((a, b) => b.score - a.score || a.extra - b.extra);
  const project = key.replace(/ project$/, "");
  const inProject = items.filter((it) => projectKeys(it.group).includes(project));
  if (inProject.length) {
    const named = scored.filter((x) => x.named === q.length && !inProject.includes(x.it)).map((x) => x.it);
    const all = [...inProject, ...named];
    return all.length === 1 ? { kind: "match", item: all[0] } : { kind: "ambiguous", options: all.slice(0, 3) };
  }
  if (scored.length === 0) return { kind: "none" };
  // Two names that each contain everything the user said: ask rather than guess.
  const full = scored.filter((x) => x.covered === q.length);
  if (full.length > 1) return { kind: "ambiguous", options: full.slice(0, 3).map((x) => x.it) };
  if (full.length === 1) return { kind: "match", item: full[0].it };
  const best = scored[0];
  const tied = scored.filter((x) => x.score === best.score && x.extra === best.extra);
  if (tied.length > 1) return { kind: "ambiguous", options: tied.slice(0, 3).map((x) => x.it) };
  return { kind: "match", item: best.it };
}
