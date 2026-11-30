// Skills over HTTP (docs/launch/walk.md, contracts §3): the account's own YAML skills, demo mode or not, so both
// Lattice (brain/src/server.ts) and the cloud (cloud/src/brain.ts) answer them through one function.
import { deleteOrResetSkill, parseSkillYaml, previewSkill, saveSkill, skillToYaml, skillViews } from "./skills.ts";
import type { Store } from "./store.ts";

/**
 * Answers the `/api/skills*` routes, or returns null for any other request:
 * - `GET /api/skills`: all built-in and custom skills with their YAML, preview and customization status;
 * - `POST /api/skills/preview { yaml }`: parse, validate (including injection checks) and preview shared YAML without saving;
 * - `PUT /api/skills/:slug { yaml | skill | patch }`: save or update a skill (idempotent by `:slug`);
 * - `DELETE /api/skills/:slug`: reset a built-in skill to default, or delete a custom skill (idempotent).
 */
export async function skillsRoute(store: Store, req: Request, path: string, body: () => Promise<unknown>): Promise<{ status: number; body: unknown } | null> {
  const read = async () => ((await body().catch(() => null)) ?? {}) as Record<string, unknown>;

  if (req.method === "GET" && path === "/api/skills") {
    return { status: 200, body: { skills: skillViews(store) } };
  }
  if (req.method === "POST" && path === "/api/skills/preview") {
    const b = await read();
    if (typeof b.yaml !== "string") return { status: 400, body: { error: "yaml is required" } };
    const parsed = parseSkillYaml(b.yaml, { strict: true });
    if ("error" in parsed) return { status: 400, body: { error: parsed.error } };
    return { status: 200, body: { ok: true, skill: parsed.skill, yaml: skillToYaml(parsed.skill), preview: previewSkill(parsed.skill) } };
  }
  const skillOne = path.match(/^\/api\/skills\/([a-z0-9][a-z0-9._-]{1,47})$/);
  if (skillOne && req.method === "PUT") {
    const saved = saveSkill(store, skillOne[1]!, await read());
    if ("error" in saved) return { status: 400, body: { error: saved.error } };
    return { status: 200, body: { ok: true, ...saved.view } };
  }
  if (skillOne && req.method === "DELETE") {
    const res = deleteOrResetSkill(store, skillOne[1]!);
    if ("error" in res) {
      if (res.error === "skill not found") return { status: 200, body: { ok: true, deleted: true } };
      return { status: 400, body: { error: res.error } };
    }
    return { status: 200, body: { ok: true, ...res } };
  }
  return null;
}
