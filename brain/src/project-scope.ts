// Shared by Thread Triage, lists and rundowns. A thread's group field carries its project and optional computer.
import type { WorkItem } from "./adapter.ts";

export const projectKey = (s: string) => s.toLowerCase().replaceAll("&", "and").replace(/[^\p{L}\p{N}]+/gu, "");
/** A project's or computer's name compared exactly, its punctuation kept. */
export const exactKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** The exact name first, then a unique spoken match such as "mac 1" for "Mac-1". */
export function scopeName(said: string, names: readonly string[]): { name: string } | { error: string } | null {
  const all = new Map<string, string>();
  const want = exactKey(said);
  for (const name of names) {
    if (!name) continue;
    const key = exactKey(name);
    if (key === want) return { name };
    all.set(key, name);
  }
  // Keep meaningful symbols even when there's only one candidate. C++ and C# must never stand in for each other.
  // "&" is said "and": "10 & 2" is the project "10and2".
  const spoken = (s: string) => s.replaceAll("&", "and").replace(/[\s_\p{Pd}]+/gu, "");
  const key = spoken(want);
  if (!key) return null;
  const loose = [...all].filter(([k]) => spoken(k) === key).map(([, name]) => name);
  if (loose.length === 1) return { name: loose[0]! };
  return loose.length ? { error: `"${said}" could be ${loose.join(" or ")}. Ask which they mean.` } : null;
}

export const projectOfGroup = (group: string) => group.replace(/,\s*on\s+[^,]+$/i, "");

const projectNoun = /\b(?:projects?|repos?|repositor(?:y|ies)|workspaces?)\b/u;
// “Not the group” discards a scope. “Not in a group” asks for ungrouped threads.
export const currentRequest = (s: string) => s.replace(/\b(?:never ?mind|forget|ignore|done with|(?:not|instead of|rather than) (?:the|my|this|that)) [^,.!?]{0,100}?\b(?:groups?|projects?|repos?|workspaces?)\b/gu, "").trim();
export const mentionsProject = (said: string) => projectNoun.test(currentRequest(exactKey(said)));

/** Match names beside a noun, longest first, so “Launch and Login” is one name when it exists.
 * With several names, as in “compare my Launch and my Security groups”, each can have its own lookup. */
export function namesBy(words: string, noun: RegExp, labels: string[]): string[] {
  const clean = (s: string) => exactKey(s).replace(/ [·/–—-] /gu, " ").replace(/[“”‘’"']/gu, "").replace(/[,.!?](?= |$)/gu, "").trim();
  const known = [...new Set(labels)].map((name) => ({ name, key: clean(name) }))
    .filter((n) => n.key).sort((a, b) => b.key.length - a.key.length);
  const names: string[] = [];
  const missing: string[] = [];
  for (const match of words.matchAll(new RegExp(noun, "gu"))) {
    let before = " " + clean(words.slice(0, match.index));
    const tail = clean(words.slice(match.index + match[0].length));
    // “The site project on Quartz” names the same place as “site, on Quartz”.
    if (noun === projectNoun && tail.startsWith("on ")) {
      const place = known.find(({ name }) => {
        const base = projectOfGroup(name);
        return base !== name && before.endsWith(" " + clean(base)) && (tail + " ").startsWith(clean(name.slice(base.length + 1)) + " ");
      });
      if (place) {
        names.push(place.name);
        continue;
      }
    }
    let after = tail.replace(/^(?:called|named) /u, "") + " ";
    const called = after.trim() !== tail;
    const first = names.length;
    while (!called) {
      const hit = known.find((n) => before.endsWith(" " + n.key));
      if (!hit) break;
      names.push(hit.name);
      const rest = before.slice(0, -hit.key.length - 1);
      before = rest.replace(/ (?:and|or|versus|vs)(?: the| my| our)?$/u, "");
      if (before === rest) break;
    }
    if (first !== names.length) continue;
    while (after) {
      const hit = known.find((n) => after.startsWith(n.key + " "));
      if (!hit) break;
      names.push(hit.name);
      const rest = after.slice(hit.key.length + 1);
      after = rest.replace(/^(?:and|or|versus|vs) (?:the |my |our )?/u, "");
      if (after === rest) break;
    }
    // A named but missing group still constrains the lookup. “Across all projects” and “by project” don't.
    if (first === names.length && !match[0].endsWith("s")) {
      const term = called ? after.trim() : /\b(?:my|our|the|in|of|from|about|check|show|list) ([^,.!?]+)$/u.exec(before)?.[1];
      if (term && !/\b(?:a|any|no|the|my|our|same|that|this|by|each|every|all|group|project)$/u.test(term)) missing.push(term);
    }
  }
  return names.length ? names : missing;
}

function projectNames(items: readonly WorkItem[], settled: boolean): string[] {
  const names = new Set<string>();
  for (const i of items) {
    if (i.parentId !== null || i.settled !== settled || names.has(i.group)) continue;
    names.add(i.group);
    names.add(projectOfGroup(i.group));
  }
  return [...names];
}

function resolved(said: unknown, names: string[]): string | null | { error: string } {
  if (said == null) return null;
  if (typeof said !== "string" || !said.trim()) return { error: "Which project? Ask the user to say its name again." };
  // A voice may omit the comma in "guide, on Paris". Keep that boundary when matching "guide-on-paris".
  const want = exactKey(said);
  const qualified = want.replace(/^(.*[^,]) on ([^,]+)$/u, "$1, on $2");
  if (qualified !== want && names.some((n) => exactKey(n) === want)) return want;
  const hit = scopeName(qualified, names);
  if (hit && "error" in hit) return hit;
  return exactKey(hit?.name ?? said);
}

/** Bind the computer independently. “The site project on Rome” still says Rome when only
 * another project is there, or when “site” is a nickname. Leave comparisons to namesBy. */
function projectComputer(request: string, names: string[]) {
  const nouns = [...request.matchAll(new RegExp(projectNoun, "gu"))];
  if (nouns.length !== 1 || nouns[0]![0].endsWith("s")) return null;
  const noun = nouns[0]!;
  const before = request.slice(0, noun.index).trimEnd();
  const after = request.slice(noun.index + noun[0].length).replace(/^,? */u, "");
  // “site project on Rome”, “project called site on Rome” and “site on Rome project”.
  const suffix = /^(?:(?<project>[^,.!?]+?),? )?on (?<computer>.+)$/u.exec(after)?.groups;
  const prefix = / on ([^,.!?]+)$/u.exec(before);
  const place = suffix?.computer ?? prefix?.[1];
  if (!place) return null;
  // A literal project called “Guide on Paris” wins over a computer with that name.
  const plain = names.filter((name) => projectOfGroup(name) === name).map(exactKey);
  if (plain.some((p) => p.includes(" on ") && (suffix
    ? (after.replace(/^(?:called|named) /u, "") + " ").startsWith(p + " ")
    : (" " + before).endsWith(" " + p)))) return null;
  const machine = place.split(/[,!?.]| (?:in|for|from|since|please|today|yesterday|with|and|or|instead|right now|doing|waiting|get|have|has|is|are)\b/u, 1)[0]!.trim();
  const computers = names.flatMap((name) => /,\s*on\s+([^,]+)$/iu.exec(name)?.[1] ?? []);
  const hit = scopeName(machine, computers);
  if (hit && "error" in hit) return hit;
  if (!hit) {
    // “An update on the site project” and “the site project on Monday” have no computer.
    if (!suffix && !plain.some((p) => (" " + before.slice(0, prefix!.index)).endsWith(" " + p))) return null;
    if (/^(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day|the|my|our|a|an|hold|its own)\b/u.test(machine)) return null;
    return { error: "No matching computer for that project. Check the computer name before listing threads." };
  }
  const words = suffix
    ? before + " " + noun[0] + " " + (suffix.project ?? "")
    : before.slice(0, prefix!.index) + " " + noun[0] + " " + after;
  return { words, machine: hit.name };
}

/** Resolve the tool's argument and check any explicit project in the user's words against the same live names.
 * An unfamiliar name may be the user's own nickname. Require a project, and bind names we recognize. */
export function listProject(said: unknown, items: readonly WorkItem[], settled = false, speech = ""): string | null | { error: string } {
  const request = currentRequest(exactKey(speech));
  const explicit = projectNoun.test(request);
  if (!explicit && said == null) return null;
  const names = projectNames(items, settled);
  let project = resolved(said, names);
  if (!explicit || (project && typeof project !== "string")) return project;
  const computer = projectComputer(request, names);
  if (computer && "error" in computer) return computer;
  const terms = namesBy(computer?.words ?? request, projectNoun, names.flatMap((name) => [name, name.replace(/[_\p{Pd}]+/gu, " ")]));
  if (!terms.length && !computer) return project;
  const known = new Set(names.map(exactKey));
  const wanted = new Set<string>();
  for (const term of terms) {
    const match = resolved(term, names);
    if (match && typeof match !== "string") return match;
    if (match && known.has(match)) wanted.add(match);
  }
  if (computer) {
    const on = ", on " + exactKey(computer.machine);
    const base = wanted.size === 1 ? [...wanted][0]! : project && projectOfGroup(project);
    if (base && known.has(base) && !known.has(base + on)) {
      return { error: `No ${settled ? "settled" : "open"} threads in "${base}" on ${computer.machine}. Say so. Do not list other projects or computers.` };
    }
    if (base && !known.has(base)) {
      return { error: `No matching project on ${computer.machine}. If the user defined a nickname in their context, retry with the project it names on ${computer.machine}. Otherwise ask which project they mean.` };
    }
    // The backend can supply the project and omit the spoken computer. Narrow that exact
    // project here. Never replace a different computer, or invent an unavailable pair.
    if (base && project === base && known.has(base + on)) project = base + on;
    if (!project?.endsWith(on)) {
      return { error: `The user specified ${computer.machine}. Include that computer in the project filter.` };
    }
  }
  if (!project || (wanted.size && !wanted.has(computer ? projectOfGroup(project) : project))) {
    return { error: "Keep the project the user named. Pass that project, or ask which one they mean." };
  }
  return project;
}

/** "Expo" covers "expo, on Quartz" and "expo, on Lattice". "expo-tools" is a different project. */
export function inProject(group: string, project: string | null): boolean {
  return !project || exactKey(group) === project || exactKey(projectOfGroup(group)) === project;
}
