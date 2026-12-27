// Per-session local JSON trace bundle: the offline diagnostic artifact for
// sessions that never had an OTLP endpoint. The durable JSONL transcript is
// the source of truth, so the bundle is a pure projection — turns, tool
// spans, attempts and canonical metrics reconstructed after the fact.

import { describe, expect, it } from "vitest";
import { buildTraceBundle } from "../src/traceBundle.js";

const toolStarted = {
  type: "tool_started",
  toolCallId: "c1",
  name: "read_file",
  ts: 1000,
};
const toolResult = {
  type: "tool_result",
  toolCallId: "c1",
  name: "read_file",
  isError: false,
  ts: 1250,
};
const assistantMsg = {
  type: "message",
  role: "assistant",
  content: [],
  ts: 1300,
};
const attemptFrame = {
  type: "attempt",
  turn: 1,
  attemptIndex: 0,
  outcome: "retry",
  failureKind: "timeout",
  ts: 1100,
};

describe("buildTraceBundle", () => {
  it("pairs tool_started/tool_result into timed spans with outcomes", () => {
    const bundle = buildTraceBundle([toolStarted, toolResult]);
    expect(bundle.format).toBe("codepilot-trace/1");
    expect(bundle.spans).toHaveLength(1);
    const span = bundle.spans[0]!;
    expect(span.kind).toBe("tool");
    expect(span.name).toBe("read_file");
    expect(span.startTs).toBe(1000);
    expect(span.endTs).toBe(1250);
    expect(span.durationMs).toBe(250);
    expect(span.outcome).toBe("ok");
  });

  it("marks error outcomes and leaves unpaired starts as open spans", () => {
    const bundle = buildTraceBundle([toolStarted, { ...toolResult, isError: true }, { type: "tool_started", toolCallId: "c2", name: "bash", ts: 1400 }]);
    const errSpan = bundle.spans.find((s) => s.toolCallId === "c1")!;
    expect(errSpan.outcome).toBe("error");
    const openSpan = bundle.spans.find((s) => s.toolCallId === "c2")!;
    expect(openSpan.endTs).toBeUndefined();
    expect(openSpan.outcome).toBe("open");
  });

  it("extracts attempt frames as first-class timeline entries", () => {
    const bundle = buildTraceBundle([attemptFrame]);
    expect(bundle.attempts).toHaveLength(1);
    expect(bundle.attempts[0]).toMatchObject({
      turn: 1,
      attemptIndex: 0,
      outcome: "retry",
      failureKind: "timeout",
    });
  });

  it("folds canonical metrics through the shared projection names", () => {
    const bundle = buildTraceBundle([toolStarted, toolResult, assistantMsg, attemptFrame]);
    // Same names as the live meter export — a bundle that renames them is
    // a second metrics dialect, which is exactly what the canonicalization
    // exists to prevent.
    expect(bundle.metrics.counters["codepilot.turns"]).toBe(1);
    // Attribute pairs sort alphabetically into the canonical series key —
    // the projection/meter own this format, the bundle must not invent another.
    expect(bundle.metrics.counters['codepilot.tool.calls{outcome="ok",tool="read_file"}']).toBe(1);
  });

  it("never throws on malformed frames and reports session time range", () => {
    const bundle = buildTraceBundle([
      null,
      "garbage",
      { type: "message", role: "assistant", content: [], ts: 500 },
      { noType: true },
      { type: "message", role: "user", content: [], ts: 900 },
    ]);
    expect(bundle.session.firstTs).toBe(500);
    expect(bundle.session.lastTs).toBe(900);
    expect(bundle.session.eventCount).toBe(5);
  });

  it("carries no message content — the bundle is a diagnostic artifact, not a transcript copy", () => {
    const bundle = buildTraceBundle([
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "secret contents" }],
        ts: 100,
      },
      toolStarted,
      toolResult,
    ]);
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain("secret contents");
  });
});
