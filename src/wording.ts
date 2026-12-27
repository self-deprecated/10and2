// Switchyard says what would allow something, not with which command: it has none of its own. Here `10and2` does it, so
// its refusals name that as they leave for the phone. Each of these is in a message of Switchyard's (test/wording.test.ts).
import type { Local } from "./local.ts";

export const WORDING: [theirs: string | RegExp, ours: string][] = [
  [/Raise (`[\w.]+`) in this computer's policy file to allow it\./, "Run `10and2 agents` on this computer or raise $1 in connector.json."],
  ["Raise `maxRuntimeMode` to `auto-accept-edits` or higher in its policy file to allow it.", "Run `10and2 agents` on this computer and raise the permission ceiling to accept edits or higher (or update `maxRuntimeMode` in connector.json)."],
  ["Set `maxRuntimeMode` to `full-access` in its policy file to allow it.", "Run `10and2 agents` on this computer and set the permission ceiling to full access (or set `maxRuntimeMode` to `full-access` in connector.json)."],
  ["Installing 10 & 2's Pi extension on this computer fixes", "Running 10and2 pi install on this computer fixes"],
  ["Update 10 & 2's Pi extension to stop", "Update 10 & 2's Pi extension (`10and2 pi install`) to stop"],
  ["Installing 10 & 2's Copilot extension on this computer, then", "Running 10and2 copilot install on this computer, then"],
  ["then install the hooks again.", "then run 10and2 hooks install."],
  ["so sessions open in OpenCode can't be reached", "so sessions open in OpenCode can't be reached (10and2 opencode install)"],
];

/** A message of Switchyard's with this computer's own commands in it; any other as it is. */
export const named = (message: string): string => WORDING.reduce((said, [theirs, ours]) => said.replace(theirs, ours), message);

/** Has `local` name them in all it refuses: a check's reason, a send's receipt, and what the view says of each thread. */
export function nameCommands(local: Pick<Local, "check" | "dispatch" | "refusals">): void {
  const { check, dispatch, refusals } = local;
  local.check = async (...args) => { const why = await check.apply(local, args); return why === null ? null : named(why); };
  local.dispatch = async (...args) => { const r = await dispatch.apply(local, args); return r.ok ? r : { ...r, error: named(r.error) }; };
  local.refusals = (...args) => {
    const out = refusals.apply(local, args);
    for (const kinds of Object.values(out)) for (const [kind, why] of Object.entries(kinds)) kinds[kind as keyof typeof kinds] = named(why);
    return out;
  };
}
