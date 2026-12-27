/**
 * Metrics projection: folds the session event stream onto meter instruments.
 *
 * ONE implementation, two consumers — a live session projects events as they
 * are emitted (feeding the OTLP meter), and `codepilot stats` projects the
 * durable JSONL transcripts (feeding local consumption). Because both consume
 * the same durable frames through the same fold, the live export and the
 * retroactive ledger cannot diverge — correctness is testable once.
 *
 * Metric inventory (attribute cardinality kept bounded deliberately):
 * - codepilot.turns            counter   assistant turns completed
 * - codepilot.tool.calls       counter   {tool, outcome=ok|error}
 * - codepilot.tool.latency_ms  histogram {tool}            started→result wall time
 * - codepilot.permission.denied counter  {tool}            deny decisions on record
 * - codepilot.compactions      counter   {kind}            compaction frames
 * - codepilot.tokens           counter   {direction=input|output|cache_read|cache_write, rollup}
 * - codepilot.cost_usd         counter   {rollup}          micro-dollars (int series)
 */

import type { Meter } from "./meter.js";

interface FrameLike {
  type?: unknown | undefined;
  ts?: unknown | undefined;
  [key: string]: unknown;
}

/**
 * Stateful fold: tool latency needs the started/result pairing, so the
 * projection is a class — create one per stream (per session live, per
 * transcript file retroactively).
 */
export class MetricsProjection {
  private readonly startedAtByCall = new Map<string, { ts: number; name: string }>();

  constructor(private readonly meter: Meter) {}

  /** Fold one event. Unknown/malformed frames are ignored — the projection
   * must never throw into the session emission path it observes. */
  event(input: unknown): void {
    try {
      const e = input as FrameLike;
      switch (e.type) {
        case "message": {
          if (e.role === "assistant") this.meter.inc("codepilot.turns");
          break;
        }
        case "tool_started": {
          const id = e.toolCallId;
          if (typeof id === "string" && typeof e.ts === "number") {
            this.startedAtByCall.set(id, {
              ts: e.ts,
              name: String(e.name ?? "unknown"),
            });
          }
          break;
        }
        case "tool_result": {
          const name = String(e.name ?? "unknown");
          const outcome = e.isError === true ? "error" : "ok";
          this.meter.inc("codepilot.tool.calls", 1, { tool: name, outcome });
          const id = e.toolCallId;
          const start = typeof id === "string" ? this.startedAtByCall.get(id) : undefined;
          if (start && typeof e.ts === "number" && e.ts >= start.ts) {
            this.meter.record("codepilot.tool.latency_ms", e.ts - start.ts, {
              tool: name,
            });
            this.startedAtByCall.delete(id as string);
          }
          break;
        }
        case "permission_decision": {
          if (e.decision === "deny") {
            this.meter.inc("codepilot.permission.denied", 1, {
              tool: String(e.tool ?? "unknown"),
            });
          }
          break;
        }
        case "compaction": {
          this.meter.inc("codepilot.compactions", 1, {
            kind: typeof e.kind === "string" ? e.kind : "summary",
          });
          break;
        }
        case "usage": {
          const usage = e.usage as
            | {
                input?: unknown | undefined;
                output?: unknown | undefined;
                costUSD?: unknown | undefined;
                cacheRead?: unknown | undefined;
                cacheWrite?: unknown | undefined;
              }
            | undefined;
          if (!usage) break;
          // Rollup rows copy a finished child's terminal total onto the parent
          // ledger. They are real consumption but disjoint from the parent's
          // direct rows — tagged so cross-session aggregation can slice rather
          // than double-count.
          const rollup = e.rollup === true ? "true" : "false";
          if (typeof usage.input === "number" && usage.input > 0) {
            this.meter.inc("codepilot.tokens", usage.input, {
              direction: "input",
              rollup,
            });
          }
          if (typeof usage.output === "number" && usage.output > 0) {
            this.meter.inc("codepilot.tokens", usage.output, {
              direction: "output",
              rollup,
            });
          }
          if (typeof usage.costUSD === "number" && usage.costUSD > 0) {
            // Integer counter series carry micro-dollars — float accumulation
            // error on a money counter is a reconciliation error.
            this.meter.inc("codepilot.cost_usd_micros", Math.round(usage.costUSD * 1_000_000), { rollup });
          }
          // Cache-hit evidence: providers report cacheRead (served from cache)
          // and cacheWrite (written for future hits) per the normalized usage
          // contract. Hit rate derives downstream as read/(input+read+write) —
          // the raw series stay un-derived so any consumer can pick its window.
          if (typeof usage.cacheRead === "number" && usage.cacheRead > 0) {
            this.meter.inc("codepilot.tokens", usage.cacheRead, {
              direction: "cache_read",
              rollup,
            });
          }
          if (typeof usage.cacheWrite === "number" && usage.cacheWrite > 0) {
            this.meter.inc("codepilot.tokens", usage.cacheWrite, {
              direction: "cache_write",
              rollup,
            });
          }
          break;
        }
      }
    } catch {
      // Observation must never break the observed.
    }
  }

  /** Convenience for retroactive folds over a whole transcript. */
  events(list: Iterable<unknown>): void {
    for (const e of list) this.event(e);
  }
}
