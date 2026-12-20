// Pure usage aggregation, multi-machine deduplication and quota-window pacing math for the voice `usage` tool.
import type { UsageLimitAccount, UsageSnapshot, UsageTokenBucket, UsageWindow } from "./adapter.ts";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const RANGE_RE = /^(\d{4}-\d{2}-\d{2})\s*(?:\.\.|to|-)\s*(\d{4}-\d{2}-\d{2})$/i;
const LAST_N_DAYS_RE = /^(?:(?:last|past)\s+)?(\d{1,3})\s*(?:d|days?)$/i;
const LAST_N_WEEKS_RE = /^(?:(?:last|past)\s+)?(\d{1,2})\s*(?:w|weeks?)$/i;

export type UsagePeriod = { label: string; sinceDay: string; untilDay: string; timeZone: string };

/** Formats `now` as civil `YYYY-MM-DD` in `timeZone`. */
export function civilDay(now: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback below */ }
  return now.toISOString().slice(0, 10);
}

/** Adds `deltaDays` to a civil `YYYY-MM-DD` string without DST drift. */
function shiftDay(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/** ISO day of week for a civil `YYYY-MM-DD` (0 = Monday … 6 = Sunday). */
function isoWeekday(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return (dow + 6) % 7;
}

/**
 * Parses natural-language or ISO usage periods ("today", "yesterday", "this week", "last 7 days", "last month",
 * "YYYY-MM-DD"). Null for one it doesn't know, so the tool asks for another rather than answering for today.
 */
export function parseUsagePeriod(period: string | null | undefined, now: Date, timeZone: string): UsagePeriod | null {
  const tz = (() => {
    try { new Intl.DateTimeFormat("en-US", { timeZone }); return timeZone; } catch { return "UTC"; }
  })();
  const today = civilDay(now, tz);
  const raw = (period ?? "").trim().toLowerCase();
  if (!raw || raw === "today") return { label: "today", sinceDay: today, untilDay: today, timeZone: tz };
  if (raw === "yesterday") {
    const y = shiftDay(today, -1);
    return { label: "yesterday", sinceDay: y, untilDay: y, timeZone: tz };
  }
  if (raw === "this week" || raw === "week") {
    const monday = shiftDay(today, -isoWeekday(today));
    return { label: "this week", sinceDay: monday, untilDay: today, timeZone: tz };
  }
  if (raw === "last week") {
    const thisMonday = shiftDay(today, -isoWeekday(today));
    return { label: "last week", sinceDay: shiftDay(thisMonday, -7), untilDay: shiftDay(thisMonday, -1), timeZone: tz };
  }
  if (raw === "past week") {
    return { label: "the last 7 days", sinceDay: shiftDay(today, -6), untilDay: today, timeZone: tz };
  }
  if (raw === "this month" || raw === "month") {
    return { label: "this month", sinceDay: `${today.slice(0, 7)}-01`, untilDay: today, timeZone: tz };
  }
  if (raw === "last month") {
    const firstOfThis = `${today.slice(0, 7)}-01`;
    const lastOfPrev = shiftDay(firstOfThis, -1);
    return { label: "last month", sinceDay: `${lastOfPrev.slice(0, 7)}-01`, untilDay: lastOfPrev, timeZone: tz };
  }
  const nWeeks = LAST_N_WEEKS_RE.exec(raw);
  if (nWeeks) {
    const n = Math.min(52, Math.max(1, Number(nWeeks[1])));
    return { label: `the last ${n * 7} days`, sinceDay: shiftDay(today, -(n * 7 - 1)), untilDay: today, timeZone: tz };
  }
  const nDays = LAST_N_DAYS_RE.exec(raw);
  if (nDays) {
    const n = Math.min(366, Math.max(1, Number(nDays[1])));
    return {
      label: n === 1 ? "today" : `the last ${n} days`,
      sinceDay: shiftDay(today, -(n - 1)),
      untilDay: today,
      timeZone: tz,
    };
  }
  if (DAY_RE.test(raw)) return { label: raw, sinceDay: raw, untilDay: raw, timeZone: tz };
  const range = RANGE_RE.exec(raw);
  if (range) {
    const [a, b] = range[1]! <= range[2]! ? [range[1]!, range[2]!] : [range[2]!, range[1]!];
    return { label: `${a} to ${b}`, sinceDay: a, untilDay: b, timeZone: tz };
  }
  return null;
}

/** Human-friendly duration ("45 minutes", "2 hours 15 minutes", "3 days 4 hours"). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 60_000) return "less than a minute";
  const totalMins = Math.round(ms / 60_000);
  if (totalMins < 60) return `${totalMins} ${totalMins === 1 ? "minute" : "minutes"}`;
  const totalHours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (totalHours < 24) {
    const h = `${totalHours} ${totalHours === 1 ? "hour" : "hours"}`;
    return mins >= 5 ? `${h} ${mins} ${mins === 1 ? "minute" : "minutes"}` : h;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const d = `${days} ${days === 1 ? "day" : "days"}`;
  return hours > 0 ? `${d} ${hours} ${hours === 1 ? "hour" : "hours"}` : d;
}

/** Compact speakable token count ("12.4M", "850K", "1,200"). */
export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(n));
}

export type LimitPace = "ahead" | "on" | "under";

export type AnalyzedWindow = {
  id: string;
  kind: UsageWindow["kind"];
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string;
  resetsIn?: string;
  elapsedPercent?: number;
  pace?: LimitPace;
  projectedEndPercent?: number;
  projectedExhaustionIn?: string;
  summary: string;
};

/** Computes remaining time, elapsed window share, pacing status (matching T3 Code's ±5% rule) and projected end-of-window % / exhaustion. */
export function analyzeWindow(w: UsageWindow, nowMs: number): AnalyzedWindow {
  const used = Math.min(100, Math.max(0, Math.round(w.usedPercent * 10) / 10));
  const remainingPercent = Math.max(0, Math.round((100 - used) * 10) / 10);
  const out: AnalyzedWindow = {
    id: w.id,
    kind: w.kind,
    label: w.label,
    usedPercent: used,
    remainingPercent,
    summary: `${w.label}: ${Math.round(used)}% used (${Math.round(remainingPercent)}% left)`,
  };
  if (w.resetsAt) {
    const resetMs = Date.parse(w.resetsAt);
    if (Number.isFinite(resetMs)) {
      out.resetsAt = w.resetsAt;
      const remainingMs = Math.max(0, resetMs - nowMs);
      if (remainingMs <= 0) {
        // Cached limits can be minutes old: the window has reset since, so its numbers no longer say anything.
        out.resetsIn = "now";
        out.summary = `${w.label}: has reset since these numbers were read (they showed ${Math.round(used)}% used); ask to refresh for current numbers`;
        return out;
      }
      out.resetsIn = formatDuration(remainingMs);
      if (w.windowDurationMins && w.windowDurationMins > 0) {
        const totalMs = w.windowDurationMins * 60_000;
        const elapsedMs = Math.max(0, Math.min(totalMs, totalMs - remainingMs));
        const elapsedShare = elapsedMs / totalMs;
        const elapsedPercent = Math.round(elapsedShare * 100);
        out.elapsedPercent = elapsedPercent;
        const gap = used - elapsedShare * 100;
        const pace: LimitPace = gap > 5 ? "ahead" : gap < -5 ? "under" : "on";
        out.pace = pace;
        if (elapsedShare >= 0.05 && used > 0 && used < 100) {
          const projected = Math.min(999, Math.round(used / elapsedShare));
          out.projectedEndPercent = projected;
          if (pace === "ahead") {
            const msToFull = ((100 - used) / used) * elapsedMs;
            if (msToFull > 0 && msToFull < remainingMs) {
              out.projectedExhaustionIn = formatDuration(msToFull);
            }
          }
        }
        const paceNote = used >= 100
          ? "limit reached"
          : pace === "ahead"
            ? out.projectedExhaustionIn
              ? `ahead of pace (at this rate, hits 100% in about ${out.projectedExhaustionIn})`
              : out.projectedEndPercent !== undefined
                ? `ahead of pace (projected ~${out.projectedEndPercent}% by reset)`
                : "ahead of pace (too early in the window to project)"
            : pace === "under"
              ? out.projectedEndPercent !== undefined
                ? `under pace (projected ~${out.projectedEndPercent}% by reset, headroom left)`
                : "under pace (headroom left)"
              : "right on pace";
        out.summary = `${w.label}: ${Math.round(used)}% used (${Math.round(remainingPercent)}% left), resets in ${out.resetsIn}; ${elapsedPercent}% through the window — ${paceNote}`;
        return out;
      }
      out.summary = `${w.label}: ${Math.round(used)}% used (${Math.round(remainingPercent)}% left), resets in ${out.resetsIn}`;
    }
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Whether `provider` / `driver` matches the user's spoken provider filter ("Claude", "Codex", "Cursor", …). */
export function matchesProvider(provider: string, driver: string | undefined, query: string): boolean {
  const q = norm(query);
  if (!q) return true;
  const p = norm(provider);
  const d = driver ? norm(driver) : "";
  if (p.includes(q) || q.includes(p)) return true;
  if (d && (d.includes(q) || q.includes(d))) return true;
  if (q === "claude" && d === "claudeagent") return true;
  return false;
}

function matchesMachine(machine: string | undefined, query: string): boolean {
  const q = norm(query);
  if (!q) return true;
  if (!machine) return false;
  const m = norm(machine);
  return m === q || m.includes(q) || q.includes(m);
}

const roundUsd = (n: number) => Math.round(n * 100) / 100;

export type UsageSummaryReport = {
  period: UsagePeriod;
  machines: string[];
  tokens?: {
    totalTokens: number;
    totalTokensFormatted: string;
    inputTokens: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
    cacheSavingsUsd: number;
    sessions: number;
    byProvider: {
      provider: string;
      totalTokens: number;
      totalTokensFormatted: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      topModels: { model: string; totalTokens: number; totalTokensFormatted: string; costUsd: number }[];
    }[];
    byMachine?: { machine: string; totalTokens: number; totalTokensFormatted: string; costUsd: number }[];
    accessNeeded?: string[];
    errors?: string[];
  };
  limits?: {
    accounts: {
      provider: string;
      source?: string;
      plan?: string;
      machines: string[];
      checkedAt?: string;
      windows: AnalyzedWindow[];
      zeroSpendCap?: boolean;
      resetCredits?: { availableCount: number; nextExpiresAt?: string };
      needsUsageAccess?: boolean;
      unavailable?: { reason: string; message?: string };
    }[];
    errors?: string[];
  };
};

/**
 * Combines `UsageSnapshot`s from one or more connected computers into a compact, voice-ready summary with
 * cross-machine deduplication and per-window quota pacing.
 */
export function summarizeUsage(
  snapshots: readonly UsageSnapshot[],
  opts: {
    what: "tokens" | "limits" | "all";
    period: UsagePeriod;
    provider?: string | null;
    machine?: string | null;
    nowMs: number;
  },
): UsageSummaryReport {
  const machineFilter = opts.machine?.trim() || "";
  const providerFilter = opts.provider?.trim() || "";
  const filtered = machineFilter ? snapshots.filter((s) => matchesMachine(s.machine, machineFilter)) : snapshots;
  const machines = [...new Set(filtered.map((s) => s.machine).filter((m): m is string => Boolean(m)))];
  const wantTokens = opts.what === "tokens" || opts.what === "all";
  const wantLimits = opts.what === "limits" || opts.what === "all";

  const report: UsageSummaryReport = { period: opts.period, machines };

  if (wantTokens) {
    const seenSourceKeys = new Set<string>();
    const keptBuckets: { machine: string; bucket: UsageTokenBucket }[] = [];
    const accessNeeded = new Set<string>();
    const errors: string[] = [];

    for (const snap of filtered) {
      const mLabel = snap.machine ?? "this computer";
      if (snap.summaryError) errors.push(`${mLabel}: ${snap.summaryError}`);
      for (const req of snap.accessRequests ?? []) {
        if (!providerFilter || matchesProvider(req, undefined, providerFilter)) accessNeeded.add(req);
      }
      // Track which providers on this snapshot came exclusively from an already-counted transcript directory
      // (e.g. shared Windows/WSL mount) so their buckets aren't double-counted.
      const providerSourceKeys = new Map<string, string[]>();
      for (const src of snap.sources ?? []) {
        const list = providerSourceKeys.get(src.provider) ?? [];
        list.push(src.key);
        providerSourceKeys.set(src.provider, list);
      }
      const duplicateProviders = new Set<string>();
      for (const [prov, keys] of providerSourceKeys) {
        if (keys.length > 0 && keys.every((k) => seenSourceKeys.has(k))) {
          duplicateProviders.add(prov);
        }
        for (const k of keys) seenSourceKeys.add(k);
      }
      for (const b of snap.buckets ?? []) {
        if (duplicateProviders.has(b.provider)) continue;
        if (providerFilter && !matchesProvider(b.provider, undefined, providerFilter)) continue;
        keptBuckets.push({ machine: mLabel, bucket: b });
      }
    }

    let uncached = 0, cached = 0, cacheCreation = 0, output = 0, reasoning = 0, costUsd = 0, cacheSavingsUsd = 0, sessions = 0;
    const byProv = new Map<string, { input: number; output: number; costUsd: number; models: Map<string, { tokens: number; costUsd: number }> }>();
    const byMach = new Map<string, { tokens: number; costUsd: number }>();

    for (const { machine, bucket: b } of keptBuckets) {
      const input = b.uncachedInputTokens + b.cachedInputTokens + b.cacheCreationTokens;
      const total = input + b.outputTokens;
      uncached += b.uncachedInputTokens;
      cached += b.cachedInputTokens;
      cacheCreation += b.cacheCreationTokens;
      output += b.outputTokens;
      reasoning += b.reasoningTokens;
      costUsd += b.costUsd;
      cacheSavingsUsd += b.cacheSavingsUsd;
      sessions += b.sessions;

      const p = byProv.get(b.provider) ?? { input: 0, output: 0, costUsd: 0, models: new Map() };
      p.input += input;
      p.output += b.outputTokens;
      p.costUsd += b.costUsd;
      const m = p.models.get(b.model) ?? { tokens: 0, costUsd: 0 };
      m.tokens += total;
      m.costUsd += b.costUsd;
      p.models.set(b.model, m);
      byProv.set(b.provider, p);

      const mc = byMach.get(machine) ?? { tokens: 0, costUsd: 0 };
      mc.tokens += total;
      mc.costUsd += b.costUsd;
      byMach.set(machine, mc);
    }

    const inputTokens = uncached + cached + cacheCreation;
    const totalTokens = inputTokens + output;
    const byProvider = [...byProv.entries()]
      .map(([provider, v]) => {
        const provTotal = v.input + v.output;
        const topModels = [...v.models.entries()]
          .sort((a, b) => b[1].tokens - a[1].tokens)
          .slice(0, 3)
          .map(([model, mv]) => ({ model, totalTokens: mv.tokens, totalTokensFormatted: formatTokens(mv.tokens), costUsd: roundUsd(mv.costUsd) }));
        return {
          provider,
          totalTokens: provTotal,
          totalTokensFormatted: formatTokens(provTotal),
          inputTokens: v.input,
          outputTokens: v.output,
          costUsd: roundUsd(v.costUsd),
          topModels,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byMachine = byMach.size > 1
      ? [...byMach.entries()]
          .map(([machine, v]) => ({ machine, totalTokens: v.tokens, totalTokensFormatted: formatTokens(v.tokens), costUsd: roundUsd(v.costUsd) }))
          .sort((a, b) => b.totalTokens - a.totalTokens)
      : undefined;

    report.tokens = {
      totalTokens,
      totalTokensFormatted: formatTokens(totalTokens),
      inputTokens,
      uncachedInputTokens: uncached,
      cachedInputTokens: cached,
      cacheCreationTokens: cacheCreation,
      outputTokens: output,
      reasoningTokens: reasoning,
      costUsd: roundUsd(costUsd),
      cacheSavingsUsd: roundUsd(cacheSavingsUsd),
      sessions,
      byProvider,
      ...(byMachine ? { byMachine } : {}),
      ...(accessNeeded.size ? { accessNeeded: [...accessNeeded] } : {}),
      ...(errors.length ? { errors } : {}),
    };
  }

  if (wantLimits) {
    const errors: string[] = [];
    const merged = new Map<string, { account: UsageLimitAccount; machines: Set<string>; checkedMs: number }>();

    const dedupeKeyOf = (a: UsageLimitAccount): string => {
      if (a.accountKey) return `key:${a.accountKey}:${a.source ?? ""}`;
      const winSig = a.windows.map((w) => `${w.id}:${Math.round(w.usedPercent)}:${w.resetsAt ?? ""}`).join("|");
      return `sig:${norm(a.provider)}:${norm(a.driver ?? "")}:${norm(a.source ?? "")}:${winSig}`;
    };

    for (const snap of filtered) {
      const mLabel = snap.machine ?? "this computer";
      if (snap.limitsError) errors.push(`${mLabel}: ${snap.limitsError}`);
      for (const acc of snap.limits ?? []) {
        if (providerFilter && !matchesProvider(acc.provider, acc.driver, providerFilter)) continue;
        // Skip purely unsupported providers with no windows unless explicitly asked for by name.
        if (!providerFilter && acc.windows.length === 0 && acc.unavailable?.reason === "unsupported" && !acc.needsUsageAccess) continue;
        const k = dedupeKeyOf(acc);
        const checkedMs = acc.checkedAt ? Date.parse(acc.checkedAt) || 0 : 0;
        const existing = merged.get(k);
        if (!existing) {
          merged.set(k, { account: acc, machines: new Set([mLabel]), checkedMs });
        } else {
          existing.machines.add(mLabel);
          if (checkedMs > existing.checkedMs) {
            existing.account = acc;
            existing.checkedMs = checkedMs;
          }
        }
      }
    }

    const accounts = [...merged.values()].map(({ account, machines: ms }) => ({
      provider: account.provider,
      ...(account.source ? { source: account.source } : {}),
      ...(account.plan ? { plan: account.plan } : {}),
      machines: [...ms],
      ...(account.checkedAt ? { checkedAt: account.checkedAt } : {}),
      windows: account.windows.map((w) => analyzeWindow(w, opts.nowMs)),
      ...(account.zeroSpendCap ? { zeroSpendCap: true } : {}),
      ...(account.resetCredits ? { resetCredits: account.resetCredits } : {}),
      ...(account.needsUsageAccess ? { needsUsageAccess: true } : {}),
      ...(account.unavailable ? { unavailable: account.unavailable } : {}),
    }));

    report.limits = {
      accounts,
      ...(errors.length ? { errors } : {}),
    };
  }

  return report;
}
