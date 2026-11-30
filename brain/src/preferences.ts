// Settings that follow the account (docs/launch/account-settings.md): the phones' own settings a user sets once and
// expects on every phone and app they sign in on (the wake word, the voices, how replies are read, what a call asks
// first, new threads' defaults, …). Kept on their brain as one document (the store's `preferences` key: a cloud user's
// Durable Object storage, a self-hosted brain's SQLite), demo mode or not, beside the vocabulary.
//
// The brain doesn't read them: each phone knows its own keys and values (the iPhone's UserDefaults keys, which Android
// maps to its own) and leaves alone the ones it doesn't know, so a phone can sync a new setting without a brain deploy.
// What the brain checks is the shape: names, JSON values, and how much is kept. Pure: no Node or Cloudflare imports.
import type { Store } from "./store.ts";

export type Preferences = Record<string, unknown>;

/** Where the store keeps them. */
export const STORE_KEY = "preferences";
/** At most this many settings, in at most this many bytes of JSON. */
export const MAX_KEYS = 100;
export const MAX_BYTES = 16_000;
/** A setting's name: `wakeWord`, `confirm.reply`. */
const NAME = /^[A-Za-z][A-Za-z0-9.]{0,63}$/;

/** The account's settings as kept (nothing kept, or unreadable: none). */
export function preferencesOf(store: Pick<Store, "get">): Preferences {
  try {
    const kept = JSON.parse(store.get(STORE_KEY) ?? "null");
    return kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {};
  } catch {
    return {};
  }
}

/**
 * `PUT /api/preferences`'s body merged into what's kept: each setting in `values` set (`null` too: a setting set to
 * nothing, such as no default project, which another phone takes as it is), and each in `ifAbsent` only where the
 * account has none (a phone's own settings from before they followed the account, so one set elsewhere meanwhile
 * wins); the rest as they were. A message for a body that isn't one.
 */
export function mergePreferences(kept: Preferences, body: unknown): Preferences | string {
  const b = body as { values?: unknown; ifAbsent?: unknown } | null;
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const given = [b?.values, b?.ifAbsent];
  if (given.every((v) => v === undefined) || given.some((v) => v !== undefined && !isObject(v))) return "values must be an object of settings";
  const out: Preferences = { ...kept };
  for (const [settings, onlyNew] of [[b?.values, false], [b?.ifAbsent, true]] as const) {
    for (const [name, value] of Object.entries((settings as Record<string, unknown> | undefined) ?? {})) {
      if (!NAME.test(name)) return `${JSON.stringify(name).slice(0, 80)} isn't a setting's name`;
      if (value === undefined || (onlyNew && Object.hasOwn(out, name))) continue;
      out[name] = value;
    }
  }
  if (Object.keys(out).length > MAX_KEYS) return `at most ${MAX_KEYS} settings`;
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_BYTES) return `at most ${MAX_BYTES} bytes of settings`;
  return out;
}

/** `GET /api/preferences` and `PUT /api/preferences`, for the brain's server and the cloud's object alike. */
export async function preferencesRoute(store: Store, req: Request, path: string, body: () => Promise<unknown>): Promise<{ status: number; body: unknown } | null> {
  if (req.method === "GET" && path === "/api/preferences") return { status: 200, body: { values: preferencesOf(store) } };
  if (req.method === "PUT" && path === "/api/preferences") {
    // The body first: read and written with nothing between, so two phones' changes at once both stay.
    const given = await body().catch(() => null);
    const merged = mergePreferences(preferencesOf(store), given);
    if (typeof merged === "string") return { status: 400, body: { error: merged, code: "bad_request" } };
    store.set(STORE_KEY, JSON.stringify(merged));
    return { status: 200, body: { values: merged } };
  }
  return null;
}
