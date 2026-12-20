// A draft is already written. A verb somewhere in a transcript isn't a request to dispatch it. Match a
// whole request, leaving only the words that have to match the actual destination and model. Keep all
// scripts and versions here, even words the thread search would ignore.
import { sameReplyPrompt, type Place } from "./adapter.ts";
import { parseNewThread } from "./drafts.ts";
import type { Named } from "./handles.ts";
import { APPS, otherNames, placeParts } from "./places.ts";
import type { KeptReply } from "./store.ts";
import { matchModel, modelWords } from "./thread-models.ts";

const words = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{M}\p{N}'#+]+/gu, " ").trim();
const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|(?:(?:let'?s|please) )?(?:go ahead|go for it|do it)|please do|confirm(?:ed)?|correct|absolutely|definitely|sounds good|make it so)(?: |$)/;
const DIRECT = /^(?:i (?:want|need|would like) you to|i'd like you to|you (?:can|may)|(?:can|could|would|will) you|let'?s)(?: |$)/;
const POLITE = /^(?:(?:yes|yeah|sure|ok|okay) )?(?:can|could|would|will) you (?:please )?(?:send|start)\b/;
const REPLY = /^(?:(?:my|that|this|the) (?:(?:kept|dictated|saved|bundled|bloody|damn|fucking|freaking) )*(?:reply|message|draft)|(?:it|that|this)(?: one)?)(?: |$)/;
const PROMPT = /^(?:(?:my|that|this|the|a) (?:(?:kept|dictated|saved|new|bloody|damn|fucking|freaking) )*(?:prompt|thread|draft)|(?:it|that|this)(?: one)?)(?: |$)/;
const END = /(?:^| )(?:right now|now|at once|please|already|thanks|thank you|too|again|do it)$/;

export type DraftText = Pick<KeptReply, "threadId" | "text" | "note">;

/** A backend can copy a draft into propose instead of using send_kept. Compare the resolved IDs, never
 * the model's spelling of a title, project, profile or model. A different destination is no permission
 * to copy the words either. A fresh request that names that other target and supplies its own words
 * can repeat them. An unplaced prompt still needs a choice.
 * The backend sees up to twelve words in keptNote, or six in a keep result. Don't treat a common opening
 * followed by different words as a copy. Short drafts still match in full. */
export function copiesDraft(drafts: readonly DraftText[], to: { itemId: string } | { placeId: string }, message: string, supplied?: string): boolean {
  if (!drafts.length) return false;
  // Ignore wrapping quotes, sentence punctuation and line breaks. Operators such as < and > change a coding task.
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\p{Quotation_Mark}/gu, "")
    .replace(/[.,;:?。、]|!(?!=)/gu, " ").replace(/\s+/gu, " ").trim() || text.trim();
  const given = normalize(message);
  const repeated = supplied && normalize(supplied) === given;
  const excerpt = given.split(" ").length >= 6 || /(?:…|\.{3})["”’]?$/.test(message);
  const matches = (text: string) => {
    const saved = normalize(text);
    return given === saved || (excerpt && saved.startsWith(given + " ")) ||
      (saved.split(" ").length >= 6 && (" " + given + " ").includes(" " + saved + " "));
  };
  return drafts.some(({ threadId, text, note }) => {
    if (repeated) {
      if ("itemId" in to) {
        if (threadId !== to.itemId) return false;
      } else {
        const start = parseNewThread(threadId);
        if (!start || (start.placeId && start.placeId !== to.placeId)) return false;
      }
    }
    return matches(text) || (!!note && matches(note + "\n\n" + text));
  });
}

/** A phone edit or a move can reuse the id. An answer to the previous version doesn't transfer. */
export const sameDraft = (a: KeptReply, b: KeptReply | null) =>
  !!b && a.id === b.id && a.threadId === b.threadId && a.text === b.text && a.note === b.note && a.draftId === b.draftId
  && a.keptAt === b.keptAt && a.questionId === b.questionId && a.threadName === b.threadName && a.project === b.project
  && sameReplyPrompt(a.replyPrompt, b.replyPrompt) && a.questionKey === b.questionKey
  && a.conversationId === b.conversationId && JSON.stringify(a.guard) === JSON.stringify(b.guard) && JSON.stringify(a.audit) === JSON.stringify(b.audit);

/** Leave this draft alone. A refusal isn't a reason to repeat the question. */
export const declinesDraft = (text: string) =>
  /^(?:(?:no|nope|nah)(?: (?:thanks|thank you))?|(?:no )?(?:please )?(?:don't|do not)(?: (?:send|start)(?: it)?)?(?: yet)?|not (?:yet|now)|hold off|never ?mind)$/.test(words(text));

/** Only a deferral. “Keep it and tell Login to check again” contains another request. */
export const onlyDefersDraft = (text: string) => declinesDraft(text) ||
  /^(?:(?:yes but|no|please|just) )?(?:(?:keep|save|leave) (?:it|that|this)(?: for later| in drafts| there)?|later|not (?:yet|now)|hold off)(?: please| thanks)?$/.test(words(text));

/** A reversal must be explicit. "No. Send it." leaves two conflicting instructions. */
const REVERSAL = /^(?:no|(?:keep|save) (?:it|that|this)(?: for later)?) (?=actually )/;
const LEAD = /^(?:thanks|thank you|of course|alright|all right|right|i(?:'ve| have)? changed my mind) /;
// The 15 December call also included an outcome, an aside about who's handling it, or frustration at
// being told to do it by hand. Each is a full clause. Never trim away an arbitrary earlier sentence.
const ASIDE = /^(?:(?:look )?(?:it|that) worked so|(?:i'm|we're|we are) handling (?:it|this|that)(?= yes )|(?:no )?stop telling me what to do) /;

/** What follows the request or the yes. An empty string is plain consent. Null is no request at all. */
export function draftRequest(text: string, start: boolean, modelAnswer = false, retry = false): string | null {
  // A sound isn't an instruction, but a bracketed environment, destination or correction still is.
  const spoken = text.normalize("NFKC").replace(/\[(?:breath|breathing|sniff|sigh|cough|hum|noise|silence|laugh|laughter)\]/gi, " ").trim().replace(/[‘’]/g, "'");
  // Never treat quoted instructions or the answer to one's own question as commands.
  const uncontracted = spoken.replace(/(?<=\p{L})'(?=\p{L})/gu, "");
  if (/[\p{Quotation_Mark}⟨⟩<>\x60¿؟⸮]/u.test(uncontracted)) return null;
  if (spoken.includes("?") && (!/^[^?]+\?$/.test(spoken) || !POLITE.test(words(spoken)))) return null;
  // Match from the first word through the last, including any earlier sentence. A model named
  // before the verb still has to match the actual selection ("I mean Alpha 4. Start it.").
  let s = words(spoken).replace(REVERSAL, "").replace(LEAD, "").replace(ASIDE, "");
  if (start) s = s.replace(/^yes i mean (.+) start it$/, "start it with $1");
  const yes = YES.test(s);
  while (YES.test(s)) s = s.replace(YES, "").replace(/^and /, "");
  if (yes) s = s.replace(/^(?:of course|i(?:'m| am) ready|that(?:'s| is) (?:right|correct))(?: |$)/, "");
  const request = DIRECT.test(s);
  s = s.replace(DIRECT, "").replace(/^(?:(?:actually|just|please|so|whatever|well|um|oh|go ahead and) )+/, "");
  if (retry && yes && /^(?:try(?: it)? again|retry(?: it)?)(?: please)?$/.test(s)) return "";
  const verb = /^(?:send|start)(?: |$)/.exec(s);
  if (verb) {
    if (!start && verb[0].startsWith("start")) return null;
    s = s.slice(verb[0].length).replace(start ? PROMPT : REPLY, "");
  } else {
    if (request || (!yes && !modelAnswer)) return null;
    s = s.replace(/^do it(?: |$)/, "");
  }
  // Emphasis doesn't add an instruction. Keep the rest, including any unknown words after a name.
  while (END.test(s)) s = s.replace(END, "");
  return s.replace(/ that(?:'s| is) what i (?:told you|asked for|said)$/, "").replace(/^now /, "");
}

/** The options in Driver's last offer. A yes to "which model?" never chooses a model. */
export function draftOffer(question: string, start: boolean, modelAnswer = false): string | null {
  const q = question.trim().replace(/\s+or\s+keep(?:\s+(?:it|that|this))?(?:\s+(?:for\s+later|in\s+drafts))?\s*\?$/i, "?");
  const match = (start ? /\bstart(?:ing)?\s+([^?]+)\?$/i : /\bsend(?:ing)?\s+([^?]+)\?$/i).exec(q);
  if (match) return draftRequest((start ? "start " : "send ") + match[1].replace(/^your\s+/i, "my "), start);
  if (!modelAnswer) return null;
  const choice = /\b(?:(?:do|did) you mean|(?:shall|should|can) i use|would you like me to use)\s+([^?]+)\?$/i.exec(q);
  return choice ? words(choice[1]) : null;
}

/** A readback can stand alone or finish with a separate confirmation question. */
export function confirmationQuestion(question: string) {
  const action = words(question)
    .replace(/^(?:so|ok|okay|alright|then) /, "")
    .replace(/^(?:(?:shall|should|can|may) i|(?:do you )?want (?:me )?to|would you like (?:me )?to|ready (?:for me )?to) /, "");
  const general = /^(?:shall i|should i|go ahead|proceed|try again|retry(?: it)?|do it|ok|okay)(?: now)?$/.test(action);
  return { question, action, general };
}

export type ConfirmationQuestion = ReturnType<typeof confirmationQuestion>;

/** After a known readback, account for every clause. A bare “Shall I?” can refer to an intervening
 * offer, and “Actually, I'll keep it” can retract one. Speech doesn't always keep the question mark.
 * Without a verbatim readback, leave the name and message to the normal hearing checks. */
export function confirmationQuestions(spoken: string, afterReadback: boolean) {
  // Successive transcript deltas can meet without a space ("Send it now?Sent."). Keep the
  // question separate even when the next words confirm it, retract it or ask something else.
  const lines = spoken.split(/(?<=[.!?]["'”’]?)\s+|(?<=[!?])(?=\p{L})|\uE000/u).map((s) => s.trim()).filter((s) => words(s));
  const asked = (s: string) => s.endsWith("?") ||
    /^(?:(?:shall|should|can|may) (?:i|we)|(?:do you )?want me to|would you like|do you want|actually|i'll (?:keep|wait|leave))\b/.test(words(s));
  // An acknowledgement like “Sent.” can beat the transcript of the caller's yes.
  const acknowledgement = (s: string) => !s.endsWith("?") && /^(?:ok(?:ay)?|alright|all right|sure|got it|yes i(?:'m| am) sure|started|sent|done|sending|starting)$/.test(words(s));
  return lines.filter((s) => !acknowledgement(s) && (afterReadback || asked(s))).map(confirmationQuestion);
}

/** A different question after the readback takes the next yes. */
export function readbackOffer(asked: ConfirmationQuestion, start: boolean, scheduled: boolean): string | null {
  if (asked.general) return "";
  const { question, action } = asked;
  // A schedule's readback is itself a question. The proposal checks the spoken date,
  // message and recipient separately, allowing an omitted default profile or model.
  if (scheduled && /^schedule\b/.test(action) && /["”]\?$/.test(question)) return "";
  if (!/^(?:go ahead and )?(?:send|start)(?:ing)? /.test(action)) return null;
  return draftOffer(question.replace(/[.!?…]*$/, "?"), start);
}

/** Match the entire recipient, including any qualifier. "Send it to Crash" isn't "Crash Reports". */
export function replyTo(tail: string, thread: string, project: string, otherThreads: string[]): boolean {
  if (!tail || /^(?:to )?(?:them|that thread|this thread)$/.test(tail)) return true;
  const [recipient, except, more] = tail.split(/ (?:instead of|rather than) /);
  if (more !== undefined || (except !== undefined && !otherThreads.some((t) => words(t) === except))) return false;
  const target = words(thread);
  if (!target) return false;
  const named = recipient.replace(/^(?:to|for|in) /, "").replace(/^(?:the )?thread (?:called |named )?/, "").replace(/ instead$/, "");
  if (named === target) return true;
  const [proj, machine] = words(project).split(" on ");
  return named === target + " in " + proj || named === target + " in " + words(project)
    || (!!machine && named === target + " on " + machine);
}

/** An offer can be split over two sentences ("Your reply to X is ready. Send it?"). Check
 * the full destination, including qualifiers, even if the other name isn't in the briefing. */
export function matchingIntro(lines: string[], kept: Pick<KeptReply, "threadName" | "project">, start: boolean, place?: Place): boolean {
  for (const line of lines) {
    const text = words(line);
    if (/\b(?:don't|do not|not|never|avoid|skip) (?:send|start)(?:ing)?\b/.test(text)) return false;
    const question = line.endsWith("?") ? draftOffer(line, start) : null;
    const readback = !start && /^send (.+?) your (?:(?:kept|bundled|dictated) )?reply\b/.exec(text);
    const qualifier = /(?:^| (?:it|that|this|prompt|reply|draft|thread|message|available) )((?:to|for|in|on|with|using) .+)$/.exec(text);
    const tail = question ?? (readback ? readback[1] : qualifier?.[1]?.replace(/ (?:is )?(?:still )?(?:ready|saved|kept|in drafts)$/, ""));
    if (!tail || tail === "in drafts" || tail === "for later") continue;
    if (start ? !place || afterPlace(tail, place) !== "" : !replyTo(tail, kept.threadName, kept.project, [])) return false;
  }
  return true;
}

/** A rename can give a different thread the old name. The old name must still identify the stored id. */
export function sameRecipient(kept: KeptReply, current: Named | undefined): boolean {
  if (!current || current.id !== kept.threadId) return false;
  const name = words(kept.threadName);
  if (name && name !== words(current.handle) && name !== words(current.title)) return false;
  const [project, machine] = words(kept.project).split(" on ");
  const [now, on] = words(current.group).split(" on ");
  return (!project || project === now) && (!machine || !on || machine === on);
}

/** Remove only a full place name, machine or app the selected destination really has. */
function afterPlace(tail: string, place: Place): string {
  const { project, machine, app } = placeParts(place);
  const projects = [project, ...otherNames(place)].map(words).filter(Boolean).sort((a, b) => b.length - a.length);
  const remove = (s: string, names: string[], lead: RegExp) => {
    const rest = s.replace(lead, "");
    const name = names.find((n) => rest === n || rest.startsWith(n + " "));
    return name ? rest.slice(name.length).trim() : s;
  };
  let s = remove(tail, projects, /^(?:(?:in|on|for) )?(?:the )?(?:(?:project|repo) )?/);
  if (s !== tail) s = s.replace(/^(?:project|repo)(?: |$)/, "");
  s = remove(s, [words(APPS[app]), app], /^(?:in|on|using|with) /);
  if (machine) s = remove(s, [words(machine)], /^(?:in|on) /);
  return s.replace(/^now(?: |$)/, "");
}

/** Remove a full destination and profile. Match every remaining word to one available model or "as usual". */
function startOptions(tail: string, place: Place, profiles: readonly string[]) {
  let s = afterPlace(tail, place);
  // A repeated qualifier must name this same place twice ("in proj in Pi. Yes, in Pi, as usual").
  if (s !== tail && /^yes (?:in|on) /.test(s)) s = afterPlace(s.slice(4), place);
  if (!s) return "plain";
  for (const profile of profiles) {
    const option = "the " + words(profile) + " profile";
    const rest = s.replace(/^(?:with|using|on) (?:the )?/, "the ");
    if (rest === option) return "plain";
    if (rest.startsWith(option + " ")) {
      s = rest.slice(option.length + 1);
      break;
    }
  }
  if (/^(?:(?:with|using|use) )?(?:as usual|(?:the )?(?:usual|default)(?: model)?|no (?:specific )?model(?: selection)?(?: just use the default)?)$/.test(s)) return "usual";
  if (!place.models?.length) return null;
  let choice = s.replace(/^(?:with|using|on|use) /, "");
  // The model matcher accepts shorthand and a spoken provider. Do not silently drop any extra words
  // from a script it doesn't tokenize or accept a command as a brand name.
  if (!/^[a-z0-9 ]+$/.test(choice)) return null;
  let picked = matchModel(choice, place.models);
  // A recorded transcription (15 Dec). Only when there is no such model and the intended name is unique.
  if (picked.kind === "none" && choice === "astro") {
    choice = "astra";
    picked = matchModel(choice, place.models);
  }
  if (picked.kind !== "match") return null;
  // matchModel tolerates an omitted brand ("Opus 5.5"). The reverse must not swallow a hedge
  // ("maybe Alpha 4") as though it were a brand the computer left out.
  const known = modelWords([picked.model.name, picked.model.provider].join(" "));
  return modelWords(choice).every((w) => known.includes(w) || /^(?:on|with|via|through|from|in)$/.test(w)) ? picked : null;
}

/** The answer may amend the offered model, but the offer must still be about the right place. */
export function offeredIn(tail: string, place: Place, profiles: readonly string[]): boolean {
  return startOptions(tail, place, profiles) !== null;
}

/** Check the remaining words against the resolved model, never a name supplied by the backend alone. */
export function startIn(tail: string, place: Place, profile: string, model: { id: string; name: string; said: boolean; named?: boolean } | null): "plain" | "model" | null {
  const picked = startOptions(tail, place, [profile]);
  if (picked === null || picked === "plain") return picked;
  if (picked === "usual") return model?.said ? null : "model";
  if (!model?.said) return null;
  // With no provider named, Settings may pick another provider of the same model. A provider explicitly
  // spoken or passed on must match the one the user named.
  if (model.named && !picked.viaProvider) return null;
  if (picked.model.id !== model.id && (picked.viaProvider || picked.model.name !== model.name)) return null;
  return "model";
}
