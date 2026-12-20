import { describe, expect, it } from "vitest";
import { buildChatBody } from "@codepilot/providers/openaiChatApi.js";
import { buildResponsesBody } from "@codepilot/providers/openaiResponsesApi.js";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";

function opts(overrides: Partial<StreamChatOptions>): StreamChatOptions {
  return {
    model: "gpt-test",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

describe("OpenAI output ceiling clamping", () => {
  it("clamps chat-completions max_tokens to hard model metadata", () => {
    const body = buildChatBody(opts({ maxTokens: 64_000, maxOutputTokens: 32_000 }));
    expect(body.max_tokens).toBe(32_000);
  });

  it("clamps responses max_output_tokens to hard model metadata", () => {
    const body = buildResponsesBody(opts({ maxTokens: 64_000, maxOutputTokens: 32_000 }));
    expect(body.max_output_tokens).toBe(32_000);
  });

  it("does not invent an OpenAI output ceiling when the caller omitted one", () => {
    expect(buildChatBody(opts({ maxOutputTokens: 32_000 })).max_tokens).toBeUndefined();
    expect(buildResponsesBody(opts({ maxOutputTokens: 32_000 })).max_output_tokens).toBeUndefined();
  });
});
