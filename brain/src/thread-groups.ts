// A group is observed on its members. Only the work system assigns ids, shared across machines in this account.
import type { Adapter, WorkItem } from "./adapter.ts";
import type { Briefing } from "./briefing.ts";
import { currentRequest, inProject, listProject, mentionsProject, namesBy } from "./project-scope.ts";

/** A missing live membership supersedes a cached one too, e.g. after turning off Thread groups. */
export function currentGroup(adapter: Adapter, item: WorkItem) {
  return adapter.threadGroupOf ? adapter.threadGroupOf(item.id) : item.threadGroup;
}

export type ListedGroup = {
  id: string;
  name: string;
  names: string[];
  label: string;
  members: WorkItem[];
  snoozed: number;
};

// Keep punctuation and symbols. C, C++ and C# are three perfectly good group names.
const folded = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
// Someone saying “Launch · Sign in” aloud is unlikely to say the middle dot.
const spoken = (s: string) => folded(s).replace(/ [·/–—-] /gu, " ");

/** The caller chooses open or settled threads. Never learn a name from a hidden project or a helper. */
export function threadGroups(items: WorkItem[], handles: ReadonlyMap<string, string>): ListedGroup[] {
  const byId = new Map<string, WorkItem[]>();
  for (const i of items) {
    if (i.parentId !== null || !i.threadGroup) continue;
    const members = byId.get(i.threadGroup.id);
    if (members) members.push(i);
    else byId.set(i.threadGroup.id, [i]);
  }
  const uses = new Map<string, number>();
  // Resolve colliding example labels in a stable order even when the machines report in a different order.
  const groups = [...byId].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, members]) => {
    // A rename needn't advance updatedAt. A stable order keeps a new reply from picking a different name.
    members.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const names = [...new Set(members.map((i) => i.threadGroup!.name))];
    for (const key of new Set(names.map(folded))) uses.set(key, (uses.get(key) ?? 0) + 1);
    return { id, name: names[0]!, names, label: names.slice(0, 2).join(" / "), members, snoozed: members.filter((i) => i.snoozedUntil).length };
  });
  const taken = new Set(uses.keys());
  for (const g of groups) {
    if (g.names.some((name) => uses.get(folded(name))! > 1)) {
      const first = g.members[0]!;
      g.label += " · " + Array.from(handles.get(first.id) ?? first.title).slice(0, 100).join("");
    }
    // Even a generated label can be a real group name, or end in the same truncated example.
    if (g.label !== g.name) {
      const base = g.label;
      let n = 2;
      while (taken.has(folded(g.label))) g.label = base + " " + n++;
      taken.add(folded(g.label));
    }
  }
  return groups.sort((a, b) => a.label.localeCompare(b.label));
}

/** A read can take a short version of a longer name. Never merge homonyms or substitute a project. */
export function matchGroups(groups: ListedGroup[], raw: string): ListedGroup[] {
  const term = folded(raw);
  if (!term) return [];
  const exact = (q: string) => groups.filter((g) => [g.label, ...g.names].some((s) => folded(s) === q));
  const whole = exact(term);
  if (whole.length) return whole;
  const short = term.replace(/ (?:tab |thread )?group$/, "");
  if (short !== term) {
    const hit = exact(short);
    if (hit.length) return hit;
  }
  const label = groups.filter((g) => spoken(g.label) === spoken(short));
  if (label.length) return label;
  const words = short.split(" ");
  return groups.filter((g) => g.names.some((name) => words.every((w) => folded(name).includes(w))));
}

/** Voice tools return names and counts only. Labels distinguish groups with the same name. */
export function groupSummary(g: ListedGroup) {
  return {
    name: g.name, awake: g.members.length - g.snoozed, snoozed: g.snoozed,
    ...(g.label !== g.name ? { label: g.label } : {}),
    ...(g.names.length > 1 ? { nameConflict: true, names: g.names.slice(0, 5) } : {}),
  };
}

const unavailable = "Couldn't check thread groups right now.";
const noGroups = "No open threads report groups. Check Thread groups in T3 Code's Labs on the computer.";
const unknownNote = "Threads that don't report groups are excluded from both the group counts and the ungrouped count. To check one thread's membership, use details.";

const groupNoun = /\b(?:tab |threads? )?groups?\b/u;
const ungroupedWord = /\bungrouped\b(?! (?:project|repo|repository|workspace)\b)/u;
const questionOf = (s: string) => s.replace(/^(?:(?:and|so|okay|ok|yes|please|then|now|just)[ ,]+)+/u, "").replace(/(?:,? please)?[.?!]*$/u, "");
const choiceOf = (s: string) => s.replace(/^(?:show me|list|what about|(?:what|who)(?:'s| is| has)?|are (?:there )?any|any|anything) /u, "").replace(/^the /u, "");

/** A plain membership question needn't read the agent's reply or count it as heard. Mixed requests still get the report. */
export function membershipOnly(said: string): boolean {
  const request = questionOf(folded(said));
  return /^(?:what|which) (?:tab |thread )?group (?:is .+ in|does .+ belong to)$/u.test(request) && !/[?!]|\band (?:what|who|when|where|why|which|how|is|did|does|tell|read|give|show)\b/u.test(request);
}

/** Present the project separately. A project and an unrelated group can have identical names. */
export function membershipFields(adapter: Adapter, item: WorkItem | undefined) {
  const group = item && adapter.connected(item.id) ? currentGroup(adapter, item) : undefined;
  if (group === undefined) return { thread_group_unavailable: "If asked about group membership, say you can't tell." };
  if (group === null) return { thread_group: null, thread_group_note: "This thread is confirmed ungrouped. Its project name says nothing about group membership." };
  return { thread_group: group.name };
}

/** A new group question or choice can change the selection. A short follow-up keeps it. */
export function groupRequest(said: string, known?: () => WorkItem[], following = false, choices?: Iterable<string>): "new" | "same" | null {
  const raw = folded(said).replace(/’/gu, "'");
  const words = currentRequest(raw);
  if (ungroupedWord.test(words)) return "new";
  // A group can be missing or empty, so never require a match to a live name. Leave out sort orders and
  // unrelated uses such as a focus group, unless a thread group actually has that name.
  const groups = /\bgroups?\b(?! (?:by|project)\b)/u;
  if (groupNoun.test(words)) {
    const request = words.replace(/\b(?:security|focus) groups?\b|\bgroup(?: (?:my|the|our|these|those|all|threads?|them)){1,4} by\b/gu, "");
    const plain = words.replace(/\b(?:tab|threads?) groups?\b/gu, "group");
    if (groups.test(request) || known?.().some((i) => i.threadGroup && plain.includes(folded(i.threadGroup.name) + " group"))) {
      return following && /\b(?:that|this|same) (?:tab |thread )?group\b/u.test(request) ? "same" : "new";
    }
  }
  if (!following || words !== raw) return null;
  // "Which of those in the website project?" narrows the group. "The website project instead" leaves it.
  if (/\b(?:them|those|these|they|their|the rest|both|either|neither|in there|in it|which ones?|(?:that|this) list|the ones with|of each|the above|the next \w+)\b/u.test(words)) return "same";
  if (mentionsProject(words) || /\b(?:instead|everything|account|(?:every|all) (?:(?:my|our|the) )?(?:open )?threads?)\b/u.test(words)) return null;
  const question = questionOf(words);
  const knownGroup = (choice: string) => {
    // The live inventory can include names and disambiguation labels absent from the opening briefing.
    const term = spoken(choice);
    if (choices) for (const label of choices) if (spoken(label) === term) return true;
    return known?.().some((i) => i.threadGroup && folded(i.threadGroup.name) === choice) ?? false;
  };
  // "How many are there?" continues. "How many in the storefront?" supplies a new name, possibly an alias.
  const where = /\b(?:in|for|from) (?:my |the )?(.+)$/u.exec(question)?.[1];
  if (where && !/^(?:later|me|review|there|here)$/u.test(where)) return knownGroup(where) ? "new" : null;
  if (/^(?:how many|which (?:are|have|need)|any (?:more|others?)|(?:what|anything) else|all|more|again)\b/u.test(question)) return "same";
  const choice = choiceOf(question);
  if (/^(?:(?:can you )?give me )?(?:a )?rundown$|^(?:recent |latest )?updates?$/u.test(choice) ||
      /^(?:still )?(?:left|new|waiting(?: (?:on|for) me)?|ready|running|snoozed|in later|blocked|starred|done|other|first|second|last|oldest|newest|there|changed)(?: ones?)?$/u.test(choice) ||
      /^(?:that )?needs? (?:me|review|a reply|a response|my (?:attention|input))$/u.test(choice)) return "same";
  return knownGroup(choice) ? "new" : null;
}

export const asksForGroup = (...args: Parameters<typeof groupRequest>) => groupRequest(...args) !== null;

/** Counts come from the live list, including threads whose summary hasn't been written yet. */
export async function listGroups(adapter: Adapter, briefing: Briefing, offset: number) {
  const live = await adapter.list().catch(() => null);
  if (!live) return { error: unavailable };
  const open = live.filter((i) => i.parentId === null && !i.settled);
  const groups = threadGroups(open, briefing.names());
  const page = groups.slice(offset, offset + 20);
  const ungrouped = open.filter((i) => i.threadGroup === null);
  const unknown = open.filter((i) => i.threadGroup === undefined).length;
  return {
    count: groups.length, groups: page.map(groupSummary),
    ungrouped: ungrouped.length, ungroupedSnoozed: ungrouped.filter((i) => i.snoozedUntil).length,
    ...(groups.length > offset + page.length ? { nextOffset: offset + page.length } : {}),
    ...(unknown === open.length ? { note: noGroups }
      : unknown ? { unknown, note: unknownNote } : {}),
  };
}

/** Internal to this call. The backend gets only the public label and current members. */
export type GroupSelection = { id: string | null; project: string | null };
type GroupFilter = {
  scope: GroupSelection;
  members: Map<string, WorkItem>;
  selection: { thread_group?: string; ungrouped?: true; snoozed?: number; unknown?: number; note?: string };
};

/** Check the user's own names on every tool round, even if the first tool call selected the wrong group. */
function requestedGroup(said: string, id: string | null, groups: ListedGroup[]): boolean {
  const words = currentRequest(folded(said));
  const labels = groups.flatMap((g) => [g.label, ...g.names]);
  const choice = spoken(choiceOf(questionOf(words)));
  const groupNames = groupNoun.test(words) ? namesBy(words, groupNoun, labels)
    : labels.filter((label) => spoken(label) === choice && choice !== "ungrouped");
  if (groupNames.length) return groupNames.some((name) => matchGroups(groups, name).some((g) => g.id === id));
  // “Those without replies” and “those that aren't in Later” still belong to the selected group.
  const noGroup = /(?:\b(?:no|without|outside)|(?:\bnot|n['’]t) (?:in|have)) (?:a |any |the |all |my )?(?:tab |thread )?groups?\b/u;
  return id === null || !(ungroupedWord.test(words) || noGroup.test(words));
}

/** Only explicit null qualifies as ungrouped. A project can narrow the choices, never substitute for a group. */
export async function groupFilter(adapter: Adapter, briefing: Briefing, name: string | null, settled: boolean,
  projectName: unknown, said = ""): Promise<GroupFilter | { error: string; choices?: ReturnType<typeof groupSummary>[] }> {
  const live = await adapter.list().catch(() => null);
  if (!live) return { error: unavailable };
  const eligible = live.filter((i) => i.parentId === null && i.settled === settled);
  if (!eligible.some((i) => i.threadGroup !== undefined)) {
    return { error: settled ? "No settled threads report groups. Their group membership is unavailable." : noGroups };
  }
  const project = listProject(projectName, eligible, settled, said);
  if (project && typeof project !== "string") return project;
  const matchesProject = (i: WorkItem) => inProject(i.group, project);
  let items: WorkItem[];
  let id: string | null = null;
  let selection: GroupFilter["selection"];
  const groups = name === null && !said ? [] : threadGroups(eligible, briefing.names(settled));
  if (name === null) {
    items = eligible.filter((i) => i.threadGroup === null);
    const unknown = eligible.filter((i) => i.threadGroup === undefined && matchesProject(i)).length;
    const note = "Every listed thread is confirmed ungrouped. Its group field names its project.";
    selection = { ungrouped: true, ...(unknown ? { unknown } : {}), note: unknown ? note + " " + unknownNote : note };
  } else {
    const matches = matchGroups(groups, name);
    const inScope = matches.length > 1 ? matches.filter((g) => g.members.some(matchesProject)) : matches;
    const choices = inScope.length ? inScope : matches;
    if (choices.length !== 1) return {
      error: choices.length ? "Several groups match. Ask which one, then pass its label as thread_group." : "No matching thread group here. Ask which group they mean.",
      choices: (choices.length ? choices : groups).slice(0, 5).map(groupSummary),
    };
    id = choices[0]!.id;
    items = choices[0]!.members;
    selection = { thread_group: choices[0]!.label };
  }
  if (said && !requestedGroup(said, id, groups)) {
    return { error: "Keep the group the user named. Use ungrouped only for threads without a group, or ask which group they mean." };
  }
  const selected = items.filter(matchesProject);
  if (!settled) selection.snoozed = selected.filter((i) => i.snoozedUntil).length;
  return { scope: { id, project }, members: new Map(selected.map((i) => [i.id, i])), selection };
}
