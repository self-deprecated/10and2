// A direct request can contradict the tool arguments. Check what the user actually named, independently
// of the backend's choice. This only vetoes a proposed action. It never authorizes or initiates one.
import { sayKey } from "./handles.ts";

// Speech-to-text may prefix a command with “[sniff]”. Inside a destination “[staging]” can be a real label.
export const commandText = (user: string) => user.replace(/^(?:\s*\[[^\][\n]{0,40}\])+/, "").replace(/\s+/g, " ").trim();

export const directCommand = (user: string) => commandText(user)
  .replace(/^(?:ok(?:ay)?|all ?right|yes|yeah|sure|actually|no(?=[, ]+(?:please )?(?:do not|don['’]?t)\b))[,!. ]+/i, "")
  .replace(/^(?:(?:can|could|would|will) you |i (?:want|need) you to |let['’]?s |go ahead and )?(?:please )?/i, "")
  .replace(/[.?!\s]+$/, "");

type Command = { action: string; name: string; declined: boolean; message?: string; everything?: boolean };

// A caller can give a condition or length after the name. A title can also end in “to finish”.
// For direct watches, try the whole spoken name before falling back to the shorter one.
const polite = /,? (?:for me|please|thanks|thank you|instead)$/i;
function withoutDuration(name: string): string {
  return name.replace(/,? for (?:the next )?([\w-]+(?: [\w-]+)?) (?:minutes?|hours?|days?)$/i,
    (phrase, n: string) => /^(?:an?|\d+)$/.test(sayKey(n)) ? "" : phrase);
}
export function watchSubject(name: string, known: (text: string) => boolean): string {
  const plain = name.replace(polite, "");
  const subject = withoutDuration(plain).replace(/ (?:to (?:finish|reply|respond|complete)|until (?:it (?:finishes|replies|responds|completes)|it(?: is|['’]s) done))$/i, "");
  if (subject === plain || known(name) || (name !== plain && known(plain))) return name;
  return subject;
}

// Keep “has an answer” together. Taking only “answer” would give the thread two extra words.
const watchEvents = [
  /['’]s tests? (?:pass(?:es)?|fails?)$/i,
  /(?:['’]s| (?:is|are|isn['’]?t|aren['’]?t|has|have)) (?:both |all )?(?:done|finished|complete|completed|ready|replied|responded)$/i,
  / (?:has|have) (?:an answer|a reply|a question)$/i,
  / (?:repl(?:y|ies)|responds?|answers?|finish(?:es)?|completes?|gets? back to me)$/i,
  / (?:fails?(?: or asks?)?|asks?(?: a question)?|needs? (?:me|(?:my )?(?:input|approval|help)))$/i,
];

/** A callback has its own direction. "Stop watching API" must never stop API's running agent.
 * Only a whole, explicit "everything" can clear unrelated watches. Keep a title's "and" or "or"
 * until the caller has tried it as one name. Unrecognized conditions stay with the backend. */
function watchCommand(words: string, declined: boolean): Command | null {
  const stop = /^(?:stop (?:watching|waiting for)|(?:stop|cancel) (?:the |my )?(?:call[ -]?back|watch) (?:for|on|about)) (.+)$/i.exec(words);
  if (stop) {
    const everything = /^(?:everything|all(?: (?:the )?threads)?|them all|all of them)(?:,? (?:please|thanks|for me))?(?:,? and (?:cancel|stop) .+)?$/i.test(stop[1]);
    return { action: "stop_watching", name: stop[1], declined, everything };
  }
  if (/^(?:cancel|stop) (?:all (?:my |the )?(?:call[ -]?backs|watches)|watching them all)$/i.test(words)) {
    return { action: "stop_watching", name: "", declined, everything: true };
  }
  const watch = /^(?:watch|wait for) (.+)$/i.exec(words);
  if (watch) return { action: "wait_for", name: watch[1], declined };
  const call = /^(?:only )?(?:(?:call|ring) me(?: back)?|tell me|let me know|notify me|ping me)(?: anyway| only)? (about|when|once|if|as soon as) (.+)$/i.exec(words);
  if (!call) return null;
  if (call[1].toLowerCase() === "about") {
    // “Don't call me about Docs” is an explicit request to cancel that watch.
    return { action: declined ? "stop_watching" : "wait_for", name: call[2], declined: false };
  }
  const clause = withoutDuration(call[2].replace(polite, "").replace(/,? (?:and hang up|for the next .+|but not before .+)$/i, ""));
  for (const event of watchEvents) {
    const subject = clause.replace(event, "");
    if (subject && subject !== clause) return { action: "wait_for", name: subject, declined };
  }
  return null;
}

/** A message's contents never name a second destination. “Stop following” never stops a running agent. */
export function threadCommand(user: string): Command | null {
  const request = directCommand(user);
  const words = request.replace(/^(?:do not|don['’]?t|never|not|i (?:do not|don['’]?t) want you to) (?:ever )?/i, "");
  const declined = words !== request;
  const watch = watchCommand(words.replace(/^(?:hang up|pause)(?:,? and|,)? /i, ""), declined);
  if (watch) return watch;
  const follow = /^(follow(?! up\b)|star|start following|unfollow|unstar|stop following) (.+)$/i.exec(words);
  if (follow) return { action: /^(follow|star|start following)$/i.test(follow[1]) ? "follow" : "unfollow", name: follow[2], declined };
  const change = /^(settle|unsettle|archive|snooze|stop) (.+)$/i.exec(words);
  if (change) {
    const action = change[1].toLowerCase();
    const name = action === "snooze" ? change[2].replace(/ (?:(?:until|till) .+|for .+? (?:minutes?|hours?|days?|weeks?))$/i, "") : change[2];
    return { action, name, declined };
  }
  const done = /^mark (.+?) (?:as )?(?:done|settled)(?:,? (?:for me|please|thanks|thank you))?$/i.exec(words);
  if (done) return { action: "settle", name: done[1], declined };
  const reply = /^(?:reply to|send (?:it|that|(?:the|my) (?:reply|message)) to) (.+)$/i.exec(words);
  if (!reply) return null;
  // “with” alone can be in a title. Require either an explicit introduction or a quoted message.
  const parts = /^(.+?)(?:\s*:\s+| (?:saying|telling|and (?:tell|say)) | with (?:these|the) (?:exact )?words[.,:]?\s+| with (?=["“‘']))(.+)$/i.exec(reply[1]);
  return { action: "follow_up", name: parts?.[1] ?? reply[1], declined, message: parts?.[2] };
}

/** A real title can end in “please”. Try the whole name first. “This one” can be a known rundown
 * or focus reference, and must then be checked against its stored ID, just like “number two”. */
export function requestedName(name: string, known: (text: string) => boolean): string | null {
  const shorter = name.replace(polite, "").trim();
  if (shorter !== name && known(name)) return name;
  if (!shorter || (/^(?:(?:it|this|that|the current|the last|the previous|the next)(?: one| thread)?|the thread|both|these|those|them|all)(?: now| then)?$/i.test(shorter) && !known(shorter))) return null;
  return shorter;
}

export const splitNames = (names: string) => names.split(/;\s*|,\s+(?!in\b|on\b)(?:and\s+)?|\s+and\s+/i);
