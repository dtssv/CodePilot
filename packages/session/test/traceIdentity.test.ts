// Trace identity: one turn = one trace correlatable as sessionId:turnN,
// child spans (including sub-agent trees) inherit the parent trace instead of
// starting disconnected ones. No backend required for correlation.

import { describe, expect, it } from "vitest";
import { formatTraceparent, getTracer, parseTraceparent, setTracer, traceIdForTurn, Tracer, type TelemetryConfig } from "@codepilot/telemetry/telemetry.js";
import { startPromptSpan } from "../src/sessionTelemetry.js";

function enabled(): TelemetryConfig {
  return {
    endpoint: "http://localhost:1",
    serviceName: "t",
    resourceAttributes: {},
    enabled: true,
  };
}

describe("semantic trace identity", () => {
  it("explicit OTLP-valid traceId overrides random generation; invalid ids do not reach the wire", () => {
    const tracer = new Tracer(enabled());
    const valid = "11111111111111111111111111111111";
    expect(tracer.startSpan("root", { traceId: valid }).traceId).toBe(valid);
    expect(tracer.startSpan("invalid", { traceId: "sess-1:turn3" }).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("child spans inherit the parent's semantic traceId — cross-subagent chain", () => {
    const tracer = new Tracer(enabled());
    const root = tracer.startSpan("prompt", {
      traceId: traceIdForTurn("sess-1", 3),
    });
    // Simulated nesting: llm_call inside prompt, tool_call inside prompt,
    // sub-agent prompt-span equivalent parented to the tool span.
    const llm = tracer.startSpan("llm", { parentSpanId: root.spanId });
    const tool = tracer.startSpan("tool", { parentSpanId: root.spanId });
    const subagentRoot = tracer.startSpan("subagent", {
      parentSpanId: tool.spanId,
    });
    const subLlm = tracer.startSpan("sub-llm", {
      parentSpanId: subagentRoot.spanId,
    });
    for (const s of [llm, tool, subagentRoot, subLlm]) {
      expect(s.traceId).toBe(root.traceId);
    }
    // The chain reconstructs without any backend: parent ids link the tree.
    expect(subLlm.parentSpanId).toBe(subagentRoot.spanId);
    expect(subagentRoot.parentSpanId).toBe(tool.spanId);
  });

  it("detached child of an evicted/unknown parent falls back to a fresh trace", () => {
    const tracer = new Tracer(enabled());
    const orphan = tracer.startSpan("orphan", {
      parentSpanId: "nonexistent-span-id",
    });
    expect(orphan.traceId).not.toBe("nonexistent-span-id");
    expect(orphan.traceId.length).toBeGreaterThan(0);
  });
});

describe("prompt span composite identity", () => {
  it("startPromptSpan encodes sessionId:turn<N> and turn_seq attribute", () => {
    const prev = getTracer();
    setTracer(new Tracer(enabled()));
    try {
      const span = startPromptSpan("sess-abc", 42, 7);
      expect(span).toBeDefined();
      expect(span!.traceId).toBe(traceIdForTurn("sess-abc", 7));
      expect(span!.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span!.attributes["codepilot.turn_id"]).toBe("sess-abc:turn7");
      expect(span!.attributes["codepilot.turn_seq"]).toBe(7);
      expect(span!.attributes["codepilot.session_id"]).toBe("sess-abc");
    } finally {
      setTracer(prev);
    }
  });
});
describe("W3C trace propagation", () => {
  it("round-trips a span as traceparent and adopts it as a remote parent", () => {
    const tracer = new Tracer(enabled());
    const parent = tracer.startSpan("task", {
      traceId: "22222222222222222222222222222222",
    });
    const carrier = formatTraceparent(parent);
    expect(carrier).toBe(`00-${parent.traceId}-${parent.spanId}-01`);
    expect(parseTraceparent(carrier)).toEqual({
      traceId: parent.traceId,
      parentSpanId: parent.spanId,
    });

    const childTracer = new Tracer(enabled());
    const remote = childTracer.adoptRemoteParent(carrier);
    expect(remote?.traceId).toBe(parent.traceId);
    const child = childTracer.startSpan("chat model", {
      parentSpanId: remote?.spanId,
    });
    expect(child.traceId).toBe(parent.traceId);
    expect(child.parentSpanId).toBe(parent.spanId);
  });

  it("rejects malformed traceparent carriers instead of continuing a bad trace", () => {
    const tracer = new Tracer(enabled());
    for (const carrier of [
      undefined,
      "sess-1:turn3",
      "00-00000000000000000000000000000000-1111111111111111-01",
      "00-11111111111111111111111111111111-0000000000000000-01",
      "01-11111111111111111111111111111111-1111111111111111-01",
    ]) {
      expect(parseTraceparent(carrier)).toBeUndefined();
      expect(tracer.adoptRemoteParent(carrier)).toBeUndefined();
    }
  });
});
