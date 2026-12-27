// Gateway usage accounting.
//
// Storage is an append-only JSONL log, one line per served request. Same
// trade-off as the session log: a torn write can lose at most the last line,
// the file stays greppable, and nothing needs a schema migration. Aggregation
// is a pure function over parsed records so it can be unit-tested without IO.
//
// What we persist is deliberately narrow: counts and durations only. Prompt
// bodies, model output, and API keys never reach this file.

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Hard cap on the view window the UI may ask for. */
export const STATS_MAX_DAYS = 30;
/** Lines older than this are pruned; keeps the file bounded without losing
 * anything inside the 30-day view. */
const STATS_RETENTION_DAYS = 45;
/** Default window when a caller does not specify one. */
const STATS_DEFAULT_DAYS = 7;

/** One served request, as written to the log. Short keys: this file grows with
 * traffic and is read back in full on every stats call. */
export interface GatewayUsageRecord {
  /** Epoch ms when the request finished. */
  t: number;
  /** Endpoint path that served it (`/v1/gateway`, or one of the aliases). */
  ep: string;
  /** Dialect the request was recognised as. */
  d: string;
  /** Upstream provider id (`openai`, `anthropic`, `gemini`, …). */
  p: string;
  /** Upstream model id. */
  m: string;
  /** Prompt tokens billed at the normal rate. */
  i?: number | undefined;
  /** Completion tokens. */
  o?: number | undefined;
  /** Prompt tokens served from cache. */
  cr?: number | undefined;
  /** Prompt tokens written to cache. */
  cw?: number | undefined;
  /** False when the request ended in an error (auth, upstream 5xx, abort). */
  ok: boolean;
  /** Coarse error class only (`auth`, `rate_limit`, `upstream`, `aborted`,
   * `bad_request`). Never an upstream message — those can echo prompts. */
  err?: string | undefined;
  /** Wall-clock ms from accept to last byte written. */
  ms?: number | undefined;
}

/** Aggregated counters for one day × provider × model. */
export interface GatewayStatsBucket {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string;
  provider: string;
  model: string;
  requests: number;
  ok: number;
  failed: number;
  /** `ok / requests`, 0 when no traffic. */
  successRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** `cacheRead / (cacheRead + input)` — the share of prompt tokens that were
   * served from cache instead of being billed and re-read. */
  cacheHitRate: number;
}

/** Per-endpoint roll-up, so “which endpoint is being called” is answerable. */
export interface GatewayStatsEndpoint {
  endpoint: string;
  requests: number;
  failed: number;
  successRate: number;
  totalTokens: number;
}

interface GatewayStatsTotals {
  requests: number;
  ok: number;
  failed: number;
  successRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface GatewayStatsSummary {
  /** Inclusive window bounds, local calendar days. */
  from: string;
  to: string;
  days: number;
  /** Every day in the window, ascending — including days with no traffic, so
   * a chart can render a continuous axis without client-side gap filling. */
  dayList: string[];
  totals: GatewayStatsTotals;
  /** Only day × provider × model combinations that saw traffic. */
  buckets: GatewayStatsBucket[];
  endpoints: GatewayStatsEndpoint[];
}

/** Clamp a requested window into `1..STATS_MAX_DAYS`. */
export function clampDays(days: number | undefined): number {
  if (days === undefined || !Number.isFinite(days)) return STATS_DEFAULT_DAYS;
  return Math.min(STATS_MAX_DAYS, Math.max(1, Math.trunc(days)));
}

/** Local calendar day for an epoch-ms timestamp, as `YYYY-MM-DD`.
 * `tzOffsetMinutes` is minutes ahead of UTC (UTC+8 → 480); it defaults to the
 * host's offset so “today” matches the user's clock. Passing it explicitly is
 * what makes the aggregation testable. */
export function dayKey(ts: number, tzOffsetMinutes?: number): string {
  const off = tzOffsetMinutes ?? -new Date(ts).getTimezoneOffset();
  return new Date(ts + off * 60_000).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → epoch ms of that day's local midnight. */
function dayStartMs(day: string, tzOffsetMinutes: number): number {
  return Date.parse(`${day}T00:00:00.000Z`) - tzOffsetMinutes * 60_000;
}

/** Inclusive list of local days ending at `now`'s day, `days` long. */
export function dayList(now: number, days: number, tzOffsetMinutes?: number): string[] {
  const off = tzOffsetMinutes ?? -new Date(now).getTimezoneOffset();
  const out: string[] = [];
  const today = dayKey(now, off);
  const start = dayStartMs(today, off);
  for (let i = days - 1; i >= 0; i--) {
    out.push(dayKey(start - i * 86_400_000, off));
  }
  return out;
}

function rate(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

function emptyTotals(): GatewayStatsTotals {
  return {
    requests: 0,
    ok: 0,
    failed: 0,
    successRate: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitRate: 0,
  };
}

type MutableBucket = Omit<GatewayStatsBucket, "successRate" | "cacheHitRate">;

/** Pure aggregation. `records` outside the window are ignored, and malformed
 * numbers/ids are tolerated (a bad line must never blank out the whole view). */
export function summarize(
  records: readonly GatewayUsageRecord[],
  opts: {
    days?: number | undefined;
    now?: number | undefined;
    tzOffsetMinutes?: number | undefined;
  } = {},
): GatewayStatsSummary {
  const days = clampDays(opts.days);
  const now = opts.now ?? Date.now();
  const off = opts.tzOffsetMinutes ?? -new Date(now).getTimezoneOffset();
  const list = dayList(now, days, off);
  const window = new Set(list);
  const firstDay = list[0] ?? dayKey(now, off);
  const lastDay = list[list.length - 1] ?? firstDay;

  const buckets = new Map<string, MutableBucket>();
  const endpoints = new Map<string, { endpoint: string; requests: number; failed: number; totalTokens: number }>();
  const totals = emptyTotals();

  for (const rec of records) {
    if (!Number.isFinite(rec?.t)) continue;
    const day = dayKey(rec.t, off);
    if (day < firstDay || day > lastDay || !window.has(day)) continue;

    const provider = rec.p || "unknown";
    const model = rec.m || "unknown";
    const input = rec.i ?? 0;
    const output = rec.o ?? 0;
    const cacheRead = rec.cr ?? 0;
    const cacheWrite = rec.cw ?? 0;
    const ok = rec.ok !== false;

    const key = `${day}\u0000${provider}\u0000${model}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        day,
        provider,
        model,
        requests: 0,
        ok: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.requests += 1;
    if (ok) bucket.ok += 1;
    else bucket.failed += 1;
    bucket.inputTokens += input;
    bucket.outputTokens += output;
    bucket.totalTokens += input + output;
    bucket.cacheReadTokens += cacheRead;
    bucket.cacheWriteTokens += cacheWrite;

    const epKey = rec.ep || "unknown";
    let ep = endpoints.get(epKey);
    if (!ep) {
      ep = { endpoint: epKey, requests: 0, failed: 0, totalTokens: 0 };
      endpoints.set(epKey, ep);
    }
    ep.requests += 1;
    if (!ok) ep.failed += 1;
    ep.totalTokens += input + output;

    totals.requests += 1;
    if (ok) totals.ok += 1;
    else totals.failed += 1;
    totals.inputTokens += input;
    totals.outputTokens += output;
    totals.totalTokens += input + output;
    totals.cacheReadTokens += cacheRead;
    totals.cacheWriteTokens += cacheWrite;
  }

  const outBuckets: GatewayStatsBucket[] = [...buckets.values()]
    .map((b) => ({
      ...b,
      successRate: rate(b.ok, b.requests),
      cacheHitRate: rate(b.cacheReadTokens, b.cacheReadTokens + b.inputTokens),
    }))
    // Newest day first, then busiest, then stable id order — a stable sort is
    // what keeps the UI from reshuffling rows between refreshes.
    .sort((a, b) => b.day.localeCompare(a.day) || b.requests - a.requests || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

  const outEndpoints: GatewayStatsEndpoint[] = [...endpoints.values()]
    .map((e) => ({
      ...e,
      successRate: rate(e.requests - e.failed, e.requests),
    }))
    .sort((a, b) => b.requests - a.requests || a.endpoint.localeCompare(b.endpoint));

  return {
    from: firstDay,
    to: lastDay,
    days,
    dayList: list,
    totals: {
      ...totals,
      successRate: rate(totals.ok, totals.requests),
      cacheHitRate: rate(totals.cacheReadTokens, totals.cacheReadTokens + totals.inputTokens),
    },
    buckets: outBuckets,
    endpoints: outEndpoints,
  };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** `~/.codepilot/gateway/` — beside the config file, not inside the state dir
 * that gets wiped on upgrade. */
export function statsDir(): string {
  return join(homedir(), ".codepilot", "gateway");
}

function statsFile(dir: string = statsDir()): string {
  return join(dir, "usage.jsonl");
}

let lastPruneAt = 0;

/** Append one record. Never throws: accounting must not fail a gateway
 * request, and a read-only home directory is a valid (if degraded) setup. */
export async function appendUsage(rec: GatewayUsageRecord, opts: { dir?: string | undefined; now?: number | undefined } = {}): Promise<void> {
  const dir = opts.dir ?? statsDir();
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(statsFile(dir), `${JSON.stringify(rec)}\n`, "utf-8");
  } catch {
    return;
  }
  // Opportunistic retention: once an hour at most, so the hot path stays a
  // single append.
  const now = opts.now ?? Date.now();
  if (now - lastPruneAt > 3_600_000) {
    lastPruneAt = now;
    void pruneUsage({ dir, now }).catch(() => {});
  }
}

/** Read every record inside the retention window. Malformed lines are skipped
 * individually — one corrupt append must not hide the rest of the history. */
export async function readUsage(
  opts: { dir?: string | undefined; now?: number | undefined; retentionDays?: number | undefined } = {},
): Promise<GatewayUsageRecord[]> {
  const dir = opts.dir ?? statsDir();
  const now = opts.now ?? Date.now();
  const retention = opts.retentionDays ?? STATS_RETENTION_DAYS;
  let raw: string;
  try {
    raw = await readFile(statsFile(dir), "utf-8");
  } catch {
    return [];
  }
  const cutoff = now - retention * 86_400_000;
  const out: GatewayUsageRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec: GatewayUsageRecord;
    try {
      rec = JSON.parse(line) as GatewayUsageRecord;
    } catch {
      continue;
    }
    if (!Number.isFinite(rec?.t) || rec.t < cutoff) continue;
    out.push(rec);
  }
  return out;
}

/** Rewrite the log without lines older than `days`. Atomic: write a sibling
 * temp file, then rename over the original. */
export async function pruneUsage(
  opts: { dir?: string | undefined; now?: number | undefined; days?: number | undefined } = {},
): Promise<{ kept: number; dropped: number }> {
  const dir = opts.dir ?? statsDir();
  const now = opts.now ?? Date.now();
  const days = opts.days ?? STATS_RETENTION_DAYS;
  const cutoff = now - days * 86_400_000;
  const file = statsFile(dir);
  let raw: string;
  try {
    raw = await readFile(file, "utf-8");
  } catch {
    return { kept: 0, dropped: 0 };
  }
  const kept: string[] = [];
  let dropped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as GatewayUsageRecord;
      if (Number.isFinite(rec?.t) && rec.t >= cutoff) kept.push(line);
      else dropped += 1;
    } catch {
      dropped += 1;
    }
  }
  if (dropped === 0) return { kept: kept.length, dropped: 0 };
  const tmp = `${file}.tmp`;
  await writeFile(tmp, kept.length ? `${kept.join("\n")}\n` : "", "utf-8");
  await rename(tmp, file);
  return { kept: kept.length, dropped };
}

/** Read + aggregate in one call — the shape the RPC handler returns. */
export async function loadStats(
  opts: { dir?: string | undefined; days?: number | undefined; now?: number | undefined; tzOffsetMinutes?: number | undefined } = {},
): Promise<GatewayStatsSummary> {
  const now = opts.now ?? Date.now();
  const records = await readUsage({ dir: opts.dir, now });
  return summarize(records, {
    days: opts.days,
    now,
    tzOffsetMinutes: opts.tzOffsetMinutes,
  });
}
