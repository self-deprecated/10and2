import { ceilingRefusal as theirs } from "@self-deprecated/switchyard/policy";
import { named } from "./wording.ts";

export * from "@self-deprecated/switchyard/policy";
/** Switchyard's, naming `10and2 agents` (wording.ts). */
export const ceilingRefusal = (...args: Parameters<typeof theirs>): string => named(theirs(...args));
