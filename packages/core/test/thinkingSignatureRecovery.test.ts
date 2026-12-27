// Thinking signatures bind to the exact request prefix they were minted
// under; once the prefix shifts (tool list, system prompt, compacted
// history) the replay is a guaranteed 400 on every retry. The recovery
// strips signed reasoning from the SEND VIEW only — the transcript keeps
// the blocks — and retries once.

import { buildAssistantSeal } from "@codepilot/agentloop/agent-run/assistantSeal.js";
import { isInvalidThinkingSignatureError } from "@codepilot/agentloop/agent-run/streamAttempt.js";
import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import type { ChatProvider, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { buildCacheFriendlySummaryPrefix } from "@codepilot/session/compaction/run.js";
import { countPromptTokensForCompaction } from "@codepilot/session/compactionMeasure.js";
import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";

function assistantWithReasoning(id: string): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [
      { type: "reasoning", text: "let me think", signature: "sig-abc" },
      { type: "text", text: "answer" },
      {
        type: "tool_use",
        id: "call-1",
        name: "bash",
        input: { command: "ls" },
      },
    ],
  } as unknown as Event;
}

function userMessage(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  } as unknown as Event;
}

describe("isInvalidThinkingSignatureError", () => {
  it("matches the two server phrasings", () => {
    expect(isInvalidThinkingSignatureError("anthropic 400: Invalid signature in thinking block 2 — bound to a different conversation")).toBe(true);
    expect(isInvalidThinkingSignatureError("400: thinking block at index 1 is bound to a different conversation")).toBe(true);
  });

  it("does not match unrelated 400s or transient errors", () => {
    expect(isInvalidThinkingSignatureError("400: prompt is too long")).toBe(false);
    expect(isInvalidThinkingSignatureError("529 overloaded")).toBe(false);
    expect(isInvalidThinkingSignatureError("user cancelled")).toBe(false);
  });
});

describe("buildProviderMessages dropReasoning", () => {
  it("strips signed reasoning from the send view while keeping text and tool use", () => {
    const history = [userMessage("u1", "hi"), assistantWithReasoning("a1")];
    const wire = buildProviderMessages(history, [], "next", undefined, {
      dropReasoning: true,
    });
    const assistant = wire.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    const types = (assistant!.content as { type: string }[]).map((b) => b.type);
    expect(types).not.toContain("reasoning");
    expect(types).toContain("text");
    expect(types).toContain("tool_use");
  });

  it("keeps signed reasoning by default", () => {
    const history = [userMessage("u1", "hi"), assistantWithReasoning("a1")];
    const wire = buildProviderMessages(history, [], "next", undefined, {});
    const assistant = wire.find((m) => m.role === "assistant");
    const types = (assistant!.content as { type: string }[]).map((b) => b.type);
    expect(types).toContain("reasoning");
  });

  it("does not mutate the persisted transcript events", () => {
    const event = assistantWithReasoning("a1") as {
      content: { type: string }[];
    };
    const history = [userMessage("u1", "hi"), event as unknown as Event];
    buildProviderMessages(history, [], "next", undefined, {
      dropReasoning: true,
    });
    expect(event.content.some((b) => b.type === "reasoning")).toBe(true);
  });

  it("drops reasoning minted by a different model", () => {
    const history = [userMessage("u1", "hi"), { ...assistantWithReasoning("a1"), model: "model-a" } as Event];
    const same = buildProviderMessages(history, [], "next", undefined, {
      model: "model-a",
    });
    const switched = buildProviderMessages(history, [], "next", undefined, {
      model: "model-b",
    });
    expect((same.find((m) => m.role === "assistant")!.content as { type: string }[]).map((b) => b.type)).toContain("reasoning");
    expect(
      (
        switched.find((m) => m.role === "assistant")!.content as {
          type: string;
        }[]
      ).map((b) => b.type),
    ).not.toContain("reasoning");
  });

  it("drops reasoning on provider or endpoint switch even when the model id matches", () => {
    const history = [
      userMessage("u1", "hi"),
      {
        ...assistantWithReasoning("a1"),
        model: "shared-model",
        provider: "openai",
        endpoint: "https://api.openai.com/v1",
      } as Event,
    ];
    const same = buildProviderMessages(history, [], "next", undefined, {
      model: "shared-model",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
    });
    const otherProvider = buildProviderMessages(history, [], "next", undefined, {
      model: "shared-model",
      provider: "anthropic",
      endpoint: "https://api.openai.com/v1",
    });
    const otherEndpoint = buildProviderMessages(history, [], "next", undefined, {
      model: "shared-model",
      provider: "openai",
      endpoint: "https://gateway.example/v1",
    });
    const assistantTypes = (msgs: ReturnType<typeof buildProviderMessages>) =>
      ((msgs.find((m) => m.role === "assistant")?.content ?? []) as { type: string }[]).map((b) => b.type);
    expect(assistantTypes(same)).toContain("reasoning");
    expect(assistantTypes(otherProvider)).not.toContain("reasoning");
    expect(assistantTypes(otherEndpoint)).not.toContain("reasoning");
  });

  it("assistant seal records provider and endpoint provenance", async () => {
    const seal = await buildAssistantSeal({
      messageId: "a1",
      model: "shared-model",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      sealedReasoning: [{ text: "let me think", signature: "sig" }],
      assistantReasoning: [],
      assistantText: ["answer"],
      toolCalls: [],
      writeArtifact: async () => "art",
    });
    expect(seal.message).toMatchObject({
      type: "message",
      role: "assistant",
      model: "shared-model",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
    });
  });
});

describe("compaction provenance", () => {
  const recorded = {
    model: "shared-model",
    provider: "openai",
    endpoint: "https://api.openai.com/v1",
  };

  function recordedHistory(): Event[] {
    return [
      userMessage("u1", "hi"),
      {
        ...assistantWithReasoning("a1"),
        ...recorded,
      } as Event,
    ];
  }

  function makeHost(opts: { model?: string; providerName?: string; endpoint?: string; countMessages?: StreamChatOptions[] }): Record<string, unknown> {
    const model = opts.model ?? recorded.model;
    const provider: ChatProvider = {
      name: opts.providerName ?? recorded.provider,
      defaultModel: recorded.model,
      smallModel: recorded.model,
      describeConfiguration: () => ({ baseURL: opts.endpoint ?? recorded.endpoint }),
      async *stream() {},
      async countTokens(req: StreamChatOptions) {
        opts.countMessages?.push(req);
        return { inputTokens: 7 };
      },
    } as ChatProvider;
    return {
      id: "sess",
      cwd: "/work",
      config: { provider: "openai", model },
      model,
      mode: "agent",
      events: recordedHistory(),
      toolRegistry: new ToolRegistry(),
      advertisedToolNames: new Set<string>(),
      activatedToolNames: new Set<string>(),
      systemPromptCache: null,
      rebuildSystemPrompt: async () => undefined,
      providerOverride: provider,
    };
  }

  function assistantTypesFrom(host: Record<string, unknown>): string[] {
    const prefix = buildCacheFriendlySummaryPrefix(host as never)!;
    const assistant = prefix.messages.find((m) => m.role === "assistant");
    return ((assistant?.content ?? []) as { type: string }[]).map((b) => b.type);
  }

  it("replays reasoning in summary prefixes only for the same model, provider, and endpoint", () => {
    expect(assistantTypesFrom(makeHost({}))).toContain("reasoning");
    expect(assistantTypesFrom(makeHost({ model: "other-model" }))).not.toContain("reasoning");
    expect(assistantTypesFrom(makeHost({ providerName: "anthropic" }))).not.toContain("reasoning");
    expect(assistantTypesFrom(makeHost({ endpoint: "https://gateway.example/v1" }))).not.toContain("reasoning");
  });

  it("applies the same provenance filter to compaction token counting", async () => {
    const same: StreamChatOptions[] = [];
    await countPromptTokensForCompaction(makeHost({ countMessages: same }) as never);
    const sameAssistant = same[0]?.messages.find((m) => m.role === "assistant");
    expect(((sameAssistant?.content ?? []) as { type: string }[]).map((b) => b.type)).toContain("reasoning");

    const switched: StreamChatOptions[] = [];
    await countPromptTokensForCompaction(makeHost({ model: "other-model", countMessages: switched }) as never);
    const switchedAssistant = switched[0]?.messages.find((m) => m.role === "assistant");
    expect(((switchedAssistant?.content ?? []) as { type: string }[]).map((b) => b.type)).not.toContain("reasoning");
  });
});
