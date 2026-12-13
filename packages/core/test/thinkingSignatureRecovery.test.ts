// Thinking signatures bind to the exact request prefix they were minted
// under; once the prefix shifts (tool list, system prompt, compacted
// history) the replay is a guaranteed 400 on every retry. The recovery
// strips signed reasoning from the SEND VIEW only — the transcript keeps
// the blocks — and retries once.

import { describe, expect, it } from "vitest";

import { buildProviderMessages } from "@codepilot/agentloop/agent-messages.js";
import { isInvalidThinkingSignatureError } from "@codepilot/agentloop/agent-run/streamAttempt.js";
import type { Event } from "../src/types.js";

function assistantWithReasoning(id: string): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [
      { type: "reasoning", text: "let me think", signature: "sig-abc" },
      { type: "text", text: "answer" },
      { type: "tool_use", id: "call-1", name: "bash", input: { command: "ls" } },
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
    expect(
      isInvalidThinkingSignatureError(
        "anthropic 400: Invalid signature in thinking block 2 — bound to a different conversation",
      ),
    ).toBe(true);
    expect(
      isInvalidThinkingSignatureError(
        "400: thinking block at index 1 is bound to a different conversation",
      ),
    ).toBe(true);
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
    const wire = buildProviderMessages(history, [], "next", undefined, { dropReasoning: true });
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
    const event = assistantWithReasoning("a1") as { content: { type: string }[] };
    const history = [userMessage("u1", "hi"), event as unknown as Event];
    buildProviderMessages(history, [], "next", undefined, { dropReasoning: true });
    expect(event.content.some((b) => b.type === "reasoning")).toBe(true);
  });
});
