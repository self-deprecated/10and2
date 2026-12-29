// A change read back in full, and what the voice has said since: the same readback, or its question, begun again and
// perhaps cut off by the user's yes. On 29 December a reply was read back in full, "Send it now or" was cut off by
// "Send", and that yes was refused as an answer to some other question; so was each "Yes, send it" over the next
// readbacks, which it cut off in turn. Where the voice stops is up to the user, so every beginning of these counts.
//
// How the voice asks is up to the voice: "Say yes or no", "Just to confirm, should I send it?" and "It hasn't gone yet"
// were refused the same way, since only listed questions counted. So a sentence counts when none of its words could be
// about anything but this change and the user's yes to it (`staysOn`): a word not known here, another action or another
// thread's name still takes the yes.
import { inGroup, sayKey } from "./handles.ts";
import type { Proposal } from "./store.ts";

/** The words of `text` as heard (numbers as digits), each with where it is. */
const wordsAt = (text: string) => [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*|&/gu)]
  .map((m) => ({ word: sayKey(m[0]).replaceAll(" ", ""), from: m.index, to: m.index + m[0].length }));
/** `text` with nothing between its words: "10and2" and "10 and 2" are said alike, and a cut can come inside a word. */
const run = (text: string) => wordsAt(text).map((w) => w.word).join("");

/** Something the voice says, in order: at each part, one of these (as `run`; "" when it may be left out). */
type Line = string[][];
/** How many of `line`'s parts `said` gets through before it ends; -1 when it isn't the line's beginning. */
function reach(said: string, line: Line, part = 0): number {
  if (part === line.length) return said ? -1 : part;
  return Math.max(...line[part].map((words) => said.startsWith(words) ? reach(said.slice(words.length), line, part + 1) : words.startsWith(said) ? part : -1));
}

const either = (...texts: string[]) => texts.map(run);
const LEAD = either("", "so", "ok", "okay", "alright", "then");
const ASK = either("", "shall I", "should I", "can I", "do you want me to", "want me to", "would you like me to");
const LATER = either("", "or keep it for later", "or keep it");
const CALLED = either("", "the", "the thread called", "the thread named", "your thread called");
const GO_AHEAD: Line = [LEAD, either("shall I go ahead", "should I go ahead", "shall I", "should I", "go ahead"), either("", "now")];
/** What the voice may say between that asks nothing and changes nothing: "Sent." can beat the yes's own transcript. */
const ASIDE: Line = [either("ok", "okay", "alright", "sure", "got it", "yes I'm sure", "started", "sent", "done", "sending", "starting", "one moment", "just a moment",
  "let me check", "sorry", "sorry about that", "I'm sorry", "I didn't catch that", "I didn't quite catch that", "I didn't get that", "nothing was sent", "nothing was sent yet",
  "nothing has been sent", "nothing has been sent yet", "it hasn't been sent yet")];

const words = (s: string) => new Set(s.trim().split(/\s+/));
/** What the voice may say between its questions that is only about getting this yes, or seeing to it: "It hasn't gone yet." */
const TOLD = words(`a again ahead and before been can check checking clear confirm didn't do done for get go going gone good got great
  hasn't have haven't hear heard here hm hmm i i'd i'll i'm if is it i've just know lemme let me message mhm mm moment my need no not
  nothing now of ok okay alright on one or perfect please quite ready right say sec second so sorry still sure thanks that that's the them then
  there this through to uh um want was wasn't will yeah yep yes yet you your`);
/** Each action's words. */
const FORMS: Record<string, string> = {
  follow_up: "send sending sent", start_work: "start starting started", archive: "archive archiving archived", settle: "settle settling settled",
  settle_subagents: "settle settling settled", unsettle: "unsettle unsettling unsettled", snooze: "snooze snoozing snoozed", stop: "stop stopping stopped",
};
/** "or keep it for later", "or not", "yes or no": the other choice of a question that's still this one. */
const OR_NOT = /[\s,]*\bor (?:(?:keep|save|leave|hold)(?: on to)?(?: (?:it|that|this|them))?(?: for later| in drafts)?|not(?: yet)?|no)(?= *$|,)/g;
const OTHER_CHOICES = ["keep it for later", "save it for later", "leave it for later", "keep it in drafts", "hold on to it", "not yet"];
const LEADS = /^(?:(?:so|ok|okay|alright|sorry|and|then|just to confirm|to confirm|just checking)[, ]+)+/;
const ASKS = "(?:(?:shall|should|can|could|may) i|(?:do you |you )?(?:want|need) me to|would you like me to|(?:are you )?ready(?: for me)? to|is it (?:ok|okay) to|ok to|okay to)";
/** Asks for a yes without saying to what: "Yes or no?", "Sound good?", "Could you say yes or no?" */
const ANY_YES = /^(?:yes|yes please|say yes|(?:can|could|would|will) you (?:please |just )*(?:say yes|confirm|confirm that)|(?:is|was) that a (?:clear )?yes|did i hear a yes|(?:does that )?sounds? (?:good|ok|okay)|is that (?:ok|okay)|(?:are you )?ready|good to go)$/;
const AFTER = "(?: (?:now|right now|right away|then|please|for you))*";

/**
 * Whether `sentence` only asks for the yes to `p` again, or says only that it's being seen to. A question has to ask for
 * `p`'s own action, by its verb, or for a yes and nothing else: "Are you still there?" takes the next yes. `refers`:
 * whether what a sentence calls a thread can only be `p`'s. `asked`: it ends as a question. `explicit`: the user's answer
 * says what to do ("Yes, send it"). `cut`: the user cut it off, perhaps inside its last word.
 */
function staysOn(p: Proposal, sentence: string, refers: (name: string) => boolean, asked: boolean, explicit: boolean, cut = false): boolean {
  let s = sentence.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{M}\p{N}',#+&]+/gu, " ").trim()
    .replace(LEADS, "").replace(/(?<=\w)[, ]+yes or (?:a )?no$/, "").replace(/\byes or (?:a )?no\b/g, "yes").replace(OR_NOT, "").replace(/,/g, "").replace(/\s+/g, " ").trim();
  const or = cut ? /^(.*) or(?: (.*))?$/.exec(s) : null;
  if (or && OTHER_CHOICES.some((c) => c.startsWith(or[2] ?? ""))) s = or[1];
  if (!s || /^(?:just to confirm|to confirm|just checking|so|ok|okay|sorry)$/.test(s)) return true;
  const forms = (FORMS[p.action] ?? p.action).split(" ");
  const question = asked || /^(?:shall|should|can|could|may|do|did|does|would|will|want|is|are|was)\b/.test(s) || new RegExp(`^${forms[0]}\\b`).test(s);
  // Cut off before it asked anything ("Is", "Do you"), it can't take a yes that says what to do.
  if (!question || (cut && explicit)) {
    const known = [...TOLD, ...forms, ...(p.action === "follow_up" ? ["reply"] : []), ...(question ? ["shall", "should", "could", "may", "does", "did", "would", "are", "like"] : [])];
    const told = s.split(" ").every((w, i, all) => known.includes(w) || (cut && i === all.length - 1 && known.some((k) => k.startsWith(w))));
    if (told || !question) return told;
  }
  if (ANY_YES.test(s) || new RegExp(`^${ASKS} (?:go ahead|proceed|do it|do that)${AFTER}$`).test(s)) return true;
  // A yes to whether the words are right isn't one to sending them, unless it says so.
  if (/^(?:is that|does that sound|did i get (?:that|it)) (?:right|correct)$/.test(s)) return explicit;
  const it = `(?:it|that|this|them|(?:the|that|this|your) (?:${p.action === "follow_up" ? "message|reply" : "thread"}))`;
  if (new RegExp(`^(?:do you |would you )?(?:want|like) ${it} ${forms.at(-1)}${AFTER}$`).test(s)) return true;
  const to = new RegExp(`^(?:${ASKS} )?(?:go ahead and |just )?(?:${forms[0]}|${forms[1]})(?: ${it})?${AFTER}(?: (?:to|in|on) (.+?))?${AFTER}$`).exec(s);
  if (!to) return false;
  // Who it's for, when it's named: "to that thread", "to the iPhone Duo thread", 'on the thread called "iPhone Duo screenshots"'.
  const name = to[1]?.replace(/^(?:the|your) thread (?:called |named )/, "").replace(/^(?:the|your) (.+?)(?: thread)?$/, "$1");
  if (cut && name && refers(name.replace(/ t(?:h(?:r(?:ea?)?)?)?$/, ""))) return true;
  return !name || /^(?:(?:the|that|this) thread|them|it)$/.test(name) || refers(name);
}
/** A sentence can begin here though the one before it never ended: the user cut that one off. */
const OPENS = /^(?:Just|So|Sorry|Ok|Okay|Alright|Should|Shall|Do|Would|Can|Could|It|Nothing|I|Got|One|Yes|Sure|Ready|Sounds?|Say|Is|Right|Want|Send|Start|Lemme|Let|Mm|Mhm)$/;
const NAMES_NEXT = /^(?:to|in|on|for|called|named|the|your|thread)$/;

/** `p`'s readback and its questions. `name`: which part of `again` is the thread's name, when it has one. */
function linesOf(p: Proposal): { readback: Line; again: Line; name: number | null; question: Line } {
  const verb = { follow_up: "send", start_work: "start", settle_subagents: "settle" }[p.action as string] ?? p.action;
  const send = p.action === "follow_up";
  const it = either("it", "that", "this", "them", ...(send ? ["that reply", "the reply", "your reply", "that message", "this message", "the message"] : []));
  const question: Line = [LEAD, ASK, either(verb, `go ahead and ${verb}`), it, either("", "now"), send || p.action === "start_work" ? LATER : [""]];
  const whole = run(p.readback);
  const t = p.targets[0];
  const where = t?.group ? inGroup(t.group) : "";
  const opening = [`${verb} ${t?.handle} ${where}`, `${verb} ${t?.handle}`].map(run).find((o) => whole.startsWith(o));
  // The message ends its readback, whatever the voice opened with: the names are checked on their own.
  const message = p.readback.indexOf('this message: "');
  const said: Line | null = message < 0 ? null : [[run(p.readback.slice(message))]];
  if (p.targets.length !== 1 || p.action === "start_work" || !opening) return { readback: said ?? [LEAD, [whole]], again: [LEAD, [whole]], name: null, question };
  const [project, machine] = where.split(/, (?=on )/i);
  const places = either("", project, where, machine ?? "");
  const rest = whole.slice(opening.length);
  return {
    readback: said ?? [LEAD, [run(verb)], CALLED, [run(t.handle)], places, [rest]],
    again: [LEAD, ASK, [run(verb)], send ? ["", ...it] : [""], send ? either("", "to", "on", "in", "for") : [""], CALLED, [run(t.handle)], places,
      [rest, ...(send ? either("", "now", "now or keep it for later", "or keep it for later") : [""])]],
    name: 6, question,
  };
}

/**
 * Where in `spoken` a full readback of `p` ends that was followed only by that readback or its question, begun again any
 * number of times and cut off anywhere, the latest first; none when anything else came after it (another question,
 * another thread's name, a change of mind). Whether it named the right thread is the caller's to check. `names`: the other threads', since a name cut off
 * where another one ends ("Send Payments", of Payments production) may be that thread's.
 */
export function readAgainFrom(p: Proposal, spoken: string, names: string[], refers: (name: string) => boolean, explicit: boolean): number[] {
  const { readback, again, name, question } = linesOf(p);
  const words = wordsAt(spoken);
  const ends: number[] = [];
  /** Where each sentence ends, after its last word. The voice may leave out its space ("Send it now?Sent."). */
  const stops = words.flatMap((w, j) => j + 1 < words.length && /[.!?\uE000]/.test(spoken.slice(w.to, words[j + 1].from)) &&
    /[!?\uE000]|\.["'”’)]*\s/.test(spoken.slice(w.to, words[j + 1].from)) ? [j + 1] : []);
  for (let i = 0; i < words.length; i++) {
    let said = "";
    for (let j = i; j < words.length - 1; j++) {
      const got = reach(said += words[j].word, readback);
      if (got < 0) break;
      if (got === readback.length) ends.push(j + 1);
    }
  }
  // The voice may reword a readback: the caller checks how much of one was heard by the end of each sentence.
  ends.push(...stops);
  if (!ends.length) return [];
  const starts = new Set(ends);
  const own = name === null ? "" : run(p.targets[0].handle);
  const shorter = names.map(run).filter((n) => n && n !== own && own.startsWith(n));
  // Whether everything from each word on is such beginnings, one after another, worked out from the last word back.
  const onlyAgain = new Array<boolean>(words.length + 1).fill(false);
  onlyAgain[words.length] = true;
  for (let i = words.length - 1; i >= Math.min(...ends); i--) {
    let said = "";
    // A whole sentence from here that asks only for this yes, or its lead-in ("Just to confirm, …").
    if (starts.has(i) || (OPENS.test(spoken.slice(words[i].from, words[i].to)) && !NAMES_NEXT.test(words[i - 1]?.word ?? ""))) {
      const stop = stops.find((n) => n > i) ?? words.length;
      const text = spoken.slice(words[i].from, words[stop]?.from);
      const lead = /^[^,:]*[,:]/.exec(text)?.[0];
      const rest = lead ? words.findIndex((w) => w.from >= words[i].from + lead.length) : -1;
      if (onlyAgain[stop] && staysOn(p, text, refers, text.includes("?"), explicit, stop === words.length && !/[.!?]\W*$/.test(text))) onlyAgain[i] = true;
      else if (lead && rest > i && rest < stop && onlyAgain[rest] && staysOn(p, lead, refers, false, explicit)) onlyAgain[i] = true;
    }
    for (let j = i; j < words.length && !onlyAgain[i]; j++) {
      said += words[j].word;
      const gap = spoken.slice(words[j].to, words[j + 1]?.from);
      const got = reach(said, again);
      // A name that ended there, by its question mark or full stop, wasn't cut off: "Send it to Crash?" isn't Crash Reports.
      const ended = /[?!]/.test(gap) || (/\./.test(gap) && (j + 1 < words.length ? /\.\W*\s/.test(gap) : !/\d$/.test(words[j].word)));
      const cutName = got === name && (ended || shorter.some((n) => said.endsWith(n)));
      // Nor was a question that got to its question mark: "Can I go?" isn't "Can I go ahead?".
      const whole = /\?/.test(gap);
      const begins = (line: Line) => { const n = reach(said, line); return whole ? n === line.length : n >= 0; };
      const begun = (begins(again) && !cutName) || begins(question) || begins(GO_AHEAD);
      const aside = reach(said, ASIDE);
      if (begun || aside === 1 || (aside === 0 && !whole && j === words.length - 1)) onlyAgain[i] = onlyAgain[j + 1];
    }
  }
  return [...new Set(ends)].filter((n) => onlyAgain[n]).sort((a, b) => b - a).map((n) => words[n].from);
}
