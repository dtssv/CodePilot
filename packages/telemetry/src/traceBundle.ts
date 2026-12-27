/**
 * Per-session local JSON trace bundle: the offline diagnostic artifact for
 * sessions that never had (or no longer reach) an OTLP endpoint. The durable
 * JSONL transcript is the source of truth, so the bundle is a pure
 * projection over the event stream — nothing here requires the session to
 * still exist, only its transcript.
 *
 * Contents are deliberately content-free: timing, structure, outcomes and
 * the canonical metric series — never message text or tool payloads. A
 * bundle that copied transcript content would be a second redaction
 * boundary to audit; a diagnostic artifact must be safe to hand around.
 *
 * Metric names come from the ONE shared projection (metricsProjection.ts)
 * folded onto a local meter, so the bundle can never drift into a second
 * metrics dialect — the same fold feeds the live OTLP export and
 * `codepilot stats`.
 */

import { Meter } from "./meter.js";
import { MetricsProjection } from "./metricsProjection.js";

export interface TraceToolSpan {
  kind: "tool";
  name: string;
  toolCallId: string;
  startTs: number;
  endTs?: number | undefined;
  durationMs?: number | undefined;
  outcome: "ok" | "error" | "open";
}

export interface TraceAttempt {
  turn: number;
  attemptIndex: number;
  outcome: string;
  failureKind?: string | undefined;
  ts?: number | undefined;
}

export interface TraceBundle {
  format: "codepilot-trace/1";
  session: {
    eventCount: number;
    firstTs?: number | undefined;
    lastTs?: number | undefined;
  };
  spans: TraceToolSpan[];
  attempts: TraceAttempt[];
  metrics: {
    counters: Record<string, number>;
    histograms: Record<string, { count: number; sum: number }>;
  };
}

interface FrameLike {
  type?: unknown | undefined;
  ts?: unknown | undefined;
  [key: string]: unknown;
}

/** Fold one event stream into a trace bundle. Unknown or malformed frames
 * are tolerated — a diagnostic projection must never throw away a whole
 * transcript because one line is corrupt. */
export function buildTraceBundle(events: Iterable<unknown>): TraceBundle {
  const meter = new Meter({ enabled: false });
  const projection = new MetricsProjection(meter);
  const spans: TraceToolSpan[] = [];
  const openByCallId = new Map<string, TraceToolSpan>();
  const attempts: TraceAttempt[] = [];
  let eventCount = 0;
  let firstTs: number | undefined;
  let lastTs: number | undefined;

  for (const input of events) {
    eventCount += 1;
    projection.event(input);
    const e = input as FrameLike | null;
    if (!e || typeof e !== "object") continue;
    if (typeof e.ts === "number") {
      if (firstTs === undefined || e.ts < firstTs) firstTs = e.ts;
      if (lastTs === undefined || e.ts > lastTs) lastTs = e.ts;
    }
    switch (e.type) {
      case "tool_started": {
        if (typeof e.toolCallId !== "string" || typeof e.ts !== "number") break;
        const span: TraceToolSpan = {
          kind: "tool",
          name: String(e.name ?? "unknown"),
          toolCallId: e.toolCallId,
          startTs: e.ts,
          outcome: "open",
        };
        spans.push(span);
        openByCallId.set(e.toolCallId, span);
        break;
      }
      case "tool_result": {
        if (typeof e.toolCallId !== "string") break;
        const open = openByCallId.get(e.toolCallId);
        if (!open) break;
        openByCallId.delete(e.toolCallId);
        if (typeof e.ts === "number") {
          open.endTs = e.ts;
          open.durationMs = e.ts - open.startTs;
        }
        open.outcome = e.isError === true ? "error" : "ok";
        break;
      }
      case "attempt": {
        if (typeof e.turn !== "number" || typeof e.attemptIndex !== "number") break;
        attempts.push({
          turn: e.turn,
          attemptIndex: e.attemptIndex,
          outcome: String(e.outcome ?? "unknown"),
          ...(typeof e.failureKind === "string" ? { failureKind: e.failureKind } : {}),
          ...(typeof e.ts === "number" ? { ts: e.ts } : {}),
        });
        break;
      }
    }
  }

  const snap = meter.snapshot();
  return {
    format: "codepilot-trace/1",
    session: {
      eventCount,
      ...(firstTs !== undefined ? { firstTs } : {}),
      ...(lastTs !== undefined ? { lastTs } : {}),
    },
    spans,
    attempts,
    metrics: snap,
  };
}
