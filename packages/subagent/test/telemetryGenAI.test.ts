// GenAI span conformance: provider/tool spans carry the shared semantic
// attributes and durable request rows keep the trace correlation locally.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { getTracer, setTracer, Tracer, type Span, type TelemetryConfig } from "@codepilot/telemetry/telemetry.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  calls: StreamChatOptions[] = [];
  private idx = 0;

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    for (const ev of this.responses[this.idx++] ?? []) yield ev;
  }
}

class CapturingTracer extends Tracer {
  readonly spans: Span[] = [];
  override startSpan(name: string, opts: Parameters<Tracer["startSpan"]>[1] = {}): Span {
    const span = super.startSpan(name, opts);
    this.spans.push(span);
    return span;
  }
}

function enabled(): TelemetryConfig {
  return {
    endpoint: "http://localhost:1",
    serviceName: "t",
    resourceAttributes: {},
    enabled: true,
  };
}

describe("GenAI telemetry semantics", () => {
  it("emits standard llm/tool attributes and persists request trace ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-genai-otel-"));
    const prior = getTracer();
    const tracer = new CapturingTracer(enabled());
    setTracer(tracer);
    try {
      const provider = new MockProvider();
      provider.responses = [
        [
          {
            kind: "tool_call",
            messageId: "m1",
            toolCall: {
              type: "tool_use",
              id: "call_1",
              name: "echo",
              input: { x: "one" },
            },
          },
          {
            kind: "usage",
            usage: {
              input: 100,
              output: 4,
              cacheRead: 40,
              cacheWrite: 5,
              costUSD: 0.01,
            },
          },
          { kind: "done", finishReason: "tool_use" },
        ],
        [
          { kind: "text_delta", messageId: "m2", text: "done" },
          {
            kind: "usage",
            usage: {
              input: 200,
              output: 10,
              cacheRead: 150,
              cacheWrite: 0,
              costUSD: 0.02,
            },
          },
          { kind: "done", finishReason: "stop" },
        ],
      ];
      const tools = new ToolRegistry();
      tools.register({
        name: "echo",
        description: "mock echo",
        inputSchema: z.object({ x: z.string() }),
        permission: "read",
        async execute() {
          return { content: "ok" };
        },
      });
      const artifacts = new ArtifactStore(join(dir, "artifacts"));
      const root = tracer.startSpan("codepilot.prompt", {
        traceId: "33333333333333333333333333333333",
      });
      const deps: AgentDeps = {
        provider,
        tools,
        artifacts,
        permissions: new PermissionEngine({ permissionMode: "auto" }),
        redactText: redactSecrets,
        config: { provider: "anthropic" },
        cwd: dir,
        sessionId: "sess-telemetry",
        maxTurns: 3,
        parentSpan: root,
      };

      const result = await runAgent({ history: [], userText: "go" }, deps);
      expect(result.finalText).toBe("done");

      const llmSpans = tracer.spans.filter((s) => s.name === "chat mock-large");
      expect(llmSpans).toHaveLength(2);
      for (const span of llmSpans) {
        expect(span.traceId).toBe(root.traceId);
        expect(span.parentSpanId).toBe(root.spanId);
        expect(span.kind).toBe(3);
        expect(span.attributes["gen_ai.operation.name"]).toBe("chat");
        expect(span.attributes["gen_ai.provider.name"]).toBe("mock");
        expect(span.attributes["gen_ai.request.model"]).toBe("mock-large");
      }
      expect(llmSpans[0]?.attributes["gen_ai.usage.cache_read.input_tokens"]).toBe(40);
      expect(llmSpans[0]?.attributes["gen_ai.usage.cache_write.input_tokens"]).toBe(5);
      expect(llmSpans[0]?.attributes["gen_ai.response.finish_reasons"]).toEqual(["tool_use"]);
      expect(llmSpans[1]?.attributes["gen_ai.response.finish_reasons"]).toEqual(["stop"]);
      expect(llmSpans[1]?.attributes["codepilot.usage.cost_usd"]).toBe(0.02);
      expect(llmSpans[1]?.attributes["gen_ai.response.time_to_first_chunk"]).toEqual(expect.any(Number));

      const toolSpan = tracer.spans.find((s) => s.name === "codepilot.tool_call");
      expect(toolSpan?.traceId).toBe(root.traceId);
      expect(toolSpan?.attributes["gen_ai.tool.name"]).toBe("echo");
      expect(toolSpan?.attributes["gen_ai.tool.call.id"]).toBe("call_1");
      expect(toolSpan?.attributes["gen_ai.conversation.id"]).toBe("sess-telemetry");
      expect(toolSpan?.attributes["gen_ai.agent.name"]).toBe("codepilot");

      const requestRows = result.events.filter((e) => e.type === "request");
      expect(requestRows).toHaveLength(2);
      expect(requestRows.map((r) => (r.type === "request" ? r.traceId : undefined))).toEqual(llmSpans.map((s) => s.traceId));
      expect(requestRows.map((r) => (r.type === "request" ? r.spanId : undefined))).toEqual(llmSpans.map((s) => s.spanId));
    } finally {
      setTracer(prior);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
