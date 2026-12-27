/**
 * `codepilot stats` — local-first metrics consumption: fold the durable
 * session transcripts through the same metrics projection that feeds the
 * live OTLP meter and render the aggregates. No endpoint, no daemon, no
 * sidecar — the append-only JSONL ledger is the source of truth, so the
 * numbers are correct for every session the machine ever ran, including
 * ones that predated the meter's existence.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Meter } from "@codepilot/telemetry/meter.js";
import { MetricsProjection } from "@codepilot/telemetry/metricsProjection.js";

function sessionsDir(): string {
  const override = process.env.CODEPILOT_HOME?.trim();
  return join(override || join(homedir(), ".codepilot"), "sessions");
}

interface Aggregate {
  sessions: number;
  events: number;
  counters: Record<string, number>;
  histograms: Record<string, { count: number; sum: number }>;
}

/** Fold every transcript onto a fresh local meter. Reading is newest-first
 * up to the session cap — a stats command that scans ten thousand files is
 * a disk scan, not a stats command. */
export function aggregateSessions(input: {
  dir: string;
  /** Max sessions to scan, newest first. */
  maxSessions?: number | undefined;
}): Aggregate {
  const meter = new Meter({ enabled: false });
  const cap = input.maxSessions ?? 200;
  let entries: string[] = [];
  try {
    entries = readdirSync(input.dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => join(input.dir, f))
      .sort((a, b) => {
        try {
          return statSync(b).mtimeMs - statSync(a).mtimeMs;
        } catch {
          return 0;
        }
      })
      .slice(0, cap);
  } catch {
    return { sessions: 0, events: 0, counters: {}, histograms: {} };
  }
  let events = 0;
  for (const file of entries) {
    const projection = new MetricsProjection(meter);
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      events += 1;
      projection.event(parsed);
    }
  }
  const snap = meter.snapshot();
  return {
    sessions: entries.length,
    events,
    counters: snap.counters,
    histograms: snap.histograms,
  };
}

function renderText(agg: Aggregate): string {
  const lines: string[] = [];
  lines.push(`sessions scanned: ${agg.sessions} (${agg.events} events)`);
  const pick = (key: string): number => agg.counters[key] ?? 0;
  lines.push(`turns:            ${pick("codepilot.turns")}`);
  let toolCalls = 0;
  let toolErrors = 0;
  const byTool = new Map<string, { calls: number; errors: number; latencyMs: number; latencyCount: number }>();
  for (const [key, value] of Object.entries(agg.counters)) {
    // Series keys sort attribute pairs alphabetically (meter.seriesKey) —
    // outcome precedes tool. A regex written in projection-argument order
    // never matches and the per-tool breakdown silently under-reports.
    const m = /^codepilot\.tool\.calls\{outcome="(ok|error)",tool="([^"]+)"\}$/.exec(key);
    if (!m) continue;
    toolCalls += value;
    if (m[1] === "error") toolErrors += value;
    const row = byTool.get(m[2]!) ?? {
      calls: 0,
      errors: 0,
      latencyMs: 0,
      latencyCount: 0,
    };
    row.calls += value;
    if (m[1] === "error") row.errors += value;
    byTool.set(m[2]!, row);
  }
  for (const [key, h] of Object.entries(agg.histograms)) {
    const m = /^codepilot\.tool\.latency_ms\{tool="([^"]+)"\}$/.exec(key);
    if (!m) continue;
    const row = byTool.get(m[1]!) ?? {
      calls: 0,
      errors: 0,
      latencyMs: 0,
      latencyCount: 0,
    };
    row.latencyMs += h.sum;
    row.latencyCount += h.count;
    byTool.set(m[1]!, row);
  }
  lines.push(`tool calls:       ${toolCalls} (${toolErrors} errors)`);
  const ranked = [...byTool.entries()].sort((a, b) => b[1].calls - a[1].calls).slice(0, 8);
  for (const [tool, row] of ranked) {
    const avg = row.latencyCount > 0 ? ` avg ${(row.latencyMs / row.latencyCount).toFixed(0)}ms` : "";
    lines.push(`  ${tool}: ${row.calls} (${row.errors} err${avg})`);
  }
  let denied = 0;
  for (const [key, value] of Object.entries(agg.counters)) {
    if (key.startsWith("codepilot.permission.denied")) denied += value;
  }
  lines.push(`perm. denials:    ${denied}`);
  let compactions = 0;
  for (const [key, value] of Object.entries(agg.counters)) {
    if (key.startsWith("codepilot.compactions")) compactions += value;
  }
  lines.push(`compactions:      ${compactions}`);
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let costMicros = 0;
  for (const [key, value] of Object.entries(agg.counters)) {
    if (key.startsWith('codepilot.tokens{direction="input"')) input += value;
    else if (key.startsWith('codepilot.tokens{direction="output"')) output += value;
    else if (key.startsWith('codepilot.tokens{direction="cache_read"')) cacheRead += value;
    else if (key.startsWith('codepilot.tokens{direction="cache_write"')) cacheWrite += value;
    else if (key.startsWith("codepilot.cost_usd_micros")) costMicros += value;
  }
  lines.push(`tokens:           ${input} in / ${output} out`);
  const promptTotal = input + cacheRead + cacheWrite;
  if (cacheRead > 0 && promptTotal > 0) {
    lines.push(`cache hit rate:   ${((cacheRead / promptTotal) * 100).toFixed(1)}% of prompt tokens`);
  }
  if (costMicros > 0) lines.push(`cost:             $${(costMicros / 1_000_000).toFixed(4)}`);
  return lines.join("\n");
}

export async function cmdStats(_positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const agg = aggregateSessions({
    dir: sessionsDir(),
    maxSessions: typeof flags.sessions === "string" ? Number(flags.sessions) : undefined,
  });
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(agg, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderText(agg)}\n`);
  }
  return 0;
}
