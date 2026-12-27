// End-to-end output-budget fault injection. These scenarios drive the agent
// loop with truncated provider completions and assert both the recovery
// semantics and the request controls sent on the next attempt.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { OUTPUT_STARVED_TRUNCATION_RESUME } from "@codepilot/agentloop/agentResume.js";
import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

function baseDeps(dir: string, provider: ChatProvider, events: Event[]): AgentDeps {
  return {
    provider,
    tools: new ToolRegistry(),
    artifacts: new ArtifactStore(join(dir, "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: {
      provider: "anthropic",
      model: "mock",
      maxTurns: 10,
      reasoningEffort: "high",
      thinkingBudget: 8_192,
    },
    cwd: dir,
    systemPrompt: {
      staticPrefix: "static instructions",
      stableContext: "<env>stable</env>",
      volatileSuffix: "now: 2026-01-01T00:00:00Z",
      dynamicSuffix: "",
      full: "",
    },
    onEvent: (e) => void events.push(e),
  };
}

async function withDeps<T>(name: string, provider: ChatProvider, fn: (deps: AgentDeps, events: Event[]) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), `output-budget-fault-${name}-`));
  try {
    const events: Event[] = [];
    return await fn(baseDeps(dir, provider, events), events);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function thinkingOnlyMaxTokens(messageId = "m_thinking"): StreamEvent[] {
  return [
    {
      kind: "thinking_delta",
      messageId,
      text: "private analysis that consumed the ceiling",
    },
    { kind: "done", finishReason: "max_tokens" },
  ];
}

function visibleLengthTurn(text: string, messageId = "m_partial"): StreamEvent[] {
  return [
    { kind: "text_delta", messageId, text },
    { kind: "done", finishReason: "length" },
  ];
}

async function runScripted(provider: ScriptedChatProvider): Promise<void> {
  await withDeps("scripted", provider, async (deps) => {
    await runAgent({ history: [], userText: "hello" }, deps);
  });
}

describe("output-budget fault injection corpus", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("thinking exhaustion disables reasoning controls on the recovery request", async () => {
    const provider = new ScriptedChatProvider([thinkingOnlyMaxTokens(), textTurn("visible answer")]);
    await runScripted(provider);

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]?.thinkingBudget).toBe(8_192);
    expect(provider.calls[0]?.reasoningEffort).toBe("high");
    expect(provider.calls[1]?.thinkingBudget).toBe(0);
    expect(provider.calls[1]?.reasoningEffort).toBeUndefined();
    const texts = provider.calls[1]?.messages.flatMap((m) => m.content).map((b) => (b.type === "text" ? b.text : "")) ?? [];
    expect(texts).toContain(OUTPUT_STARVED_TRUNCATION_RESUME);
  });

  it("plain visible-text truncation uses the ordinary continuation and keeps reasoning controls", async () => {
    const provider = new ScriptedChatProvider([visibleLengthTurn("partial visible answer"), textTurn(" completion")]);
    await runScripted(provider);

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.thinkingBudget).toBe(8_192);
    expect(provider.calls[1]?.reasoningEffort).toBe("high");
    const texts = provider.calls[1]?.messages.flatMap((m) => m.content).map((b) => (b.type === "text" ? b.text : "")) ?? [];
    expect(texts).not.toContain(OUTPUT_STARVED_TRUNCATION_RESUME);
  });

  it("tool-arguments truncation counts as output starvation because no complete action was emitted", async () => {
    const provider = new ScriptedChatProvider([
      [
        {
          kind: "tool_input_delta",
          messageId: "m_args",
          toolCallId: "toolu_1",
          partialJson: '{"path":"incomplete',
        },
        { kind: "done", finishReason: "length" },
      ],
      textTurn("recovered"),
    ]);
    await runScripted(provider);

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.thinkingBudget).toBe(0);
    expect(provider.calls[1]?.reasoningEffort).toBeUndefined();
    const texts = provider.calls[1]?.messages.flatMap((m) => m.content).map((b) => (b.type === "text" ? b.text : "")) ?? [];
    expect(texts).toContain(OUTPUT_STARVED_TRUNCATION_RESUME);
  });

  it("consecutive truncations are bounded and do not keep spending thinking budget", async () => {
    const provider = new ScriptedChatProvider([
      thinkingOnlyMaxTokens("m_t1"),
      thinkingOnlyMaxTokens("m_t2"),
      thinkingOnlyMaxTokens("m_t3"),
      thinkingOnlyMaxTokens("m_t4"),
      thinkingOnlyMaxTokens("m_t5"),
      thinkingOnlyMaxTokens("m_t6"),
    ]);
    await runScripted(provider);

    // Initial response plus three bounded continuation attempts.
    expect(provider.calls).toHaveLength(4);
    expect(provider.calls[0]?.thinkingBudget).toBe(8_192);
    for (const call of provider.calls.slice(1)) {
      expect(call.thinkingBudget).toBe(0);
      expect(call.reasoningEffort).toBeUndefined();
    }
  });
});

// Anthropic wire-level end-to-end coverage uses the real adapter rather than
// the scripted provider: the first request must already be budget-safe, and
// the injected max_tokens response then proves the loop's recovery request.
describe("Anthropic output-budget fault injection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function sseResponse(frames: string[]): Response {
    const enc = new TextEncoder();
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < frames.length) controller.enqueue(enc.encode(frames[i]!));
        else controller.close();
        i++;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  function frame(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  function anthropicThinkingExhaustionFrames(): string[] {
    return [
      frame("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 10 } },
      }),
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking" },
      }),
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "analysis only" },
      }),
      frame("content_block_stop", { type: "content_block_stop", index: 0 }),
      frame("message_delta", {
        type: "message_delta",
        usage: { output_tokens: 32_000 },
        delta: { stop_reason: "max_tokens" },
      }),
      frame("message_stop", { type: "message_stop" }),
    ];
  }

  function anthropicTextFrames(text: string): string[] {
    return [
      frame("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 10 } },
      }),
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }),
      frame("content_block_stop", { type: "content_block_stop", index: 0 }),
      frame("message_delta", {
        type: "message_delta",
        usage: { output_tokens: 12 },
        delta: { stop_reason: "end_turn" },
      }),
      frame("message_stop", { type: "message_stop" }),
    ];
  }

  it("pre-clamps a 32k hard cap, then recovery omits thinking after thinking-only exhaustion", async () => {
    const bodies: Record<string, unknown>[] = [];
    const responses = [anthropicThinkingExhaustionFrames(), anthropicTextFrames("direct answer")];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return sseResponse(responses.shift() ?? anthropicTextFrames("fallback"));
    });

    const provider = new AnthropicProvider({ apiKey: "test-key" });
    await withDeps("anthropic", provider, async (deps) => {
      deps.providerCall = {
        purpose: "primary",
        adapter: provider,
        model: "claude-test",
        wireModel: "claude-test",
        contextWindow: 200_000,
        defaults: {
          maxTokens: 32_000,
          maxOutputTokens: 32_000,
          thinkingBudget: 32_000,
        },
        headers: {},
      };
      const result = await runAgent({ history: [], userText: "hello" }, deps);
      expect(result.finalText).toBe("direct answer");
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.max_tokens).toBe(32_000);
    expect(bodies[0]?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 27_904,
    });
    expect(bodies[1]?.max_tokens).toBe(32_000);
    expect(bodies[1]?.thinking).toBeUndefined();
    expect(JSON.stringify(bodies[1]?.messages)).toContain("Extended reasoning has been disabled");
  });
});
