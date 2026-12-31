import { describe, expect, it } from "vitest";
import { toAnthropicMessage } from "../src/anthropicWire.js";
import { toGeminiContents } from "../src/gemini.js";
import { buildOpenAIMessages } from "../src/openaiChatApi.js";
import { buildResponsesInput } from "../src/openaiResponsesApi.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

const history: ProviderMessage[] = [
  { role: "user", content: [{ type: "text", text: "list files" }] },
  {
    role: "assistant",
    content: [
      {
        type: "reasoning",
        text: "need a directory listing",
        signature: "sig-1",
        id: "rs_1",
      },
      {
        type: "tool_use",
        id: "call_1",
        name: "bash",
        input: { command: "ls" },
      },
    ],
  },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolCallId: "call_1",
        content: "a.txt",
        name: "bash",
      },
    ],
  },
];

describe("reasoning replay recordings", () => {
  it("Anthropic puts the signed thinking block back before the tool call", () => {
    const assistant = toAnthropicMessage(history[1]!);
    expect(assistant.content).toEqual([
      {
        type: "thinking",
        thinking: "need a directory listing",
        signature: "sig-1",
      },
      {
        type: "tool_use",
        id: "call_1",
        name: "bash",
        input: { command: "ls" },
      },
    ]);
  });

  it("Responses replays the encrypted reasoning item", () => {
    const input = buildResponsesInput(history) as Array<Record<string, unknown>>;
    expect(input.find((item) => item.type === "reasoning")).toMatchObject({
      id: "rs_1",
      encrypted_content: "sig-1",
      summary: [{ type: "summary_text", text: "need a directory listing" }],
    });
  });

  it("Chat Completions replays reasoning_content on the assistant tool turn", () => {
    const messages = buildOpenAIMessages(undefined, history) as Array<Record<string, unknown>>;
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant?.reasoning_content).toBe("need a directory listing");
    expect(assistant?.tool_calls).toHaveLength(1);
  });

  it("Chat Completions replays reasoning_content across assistant messages for a stable prefix", () => {
    const messages = buildOpenAIMessages(undefined, [
      ...history,
      { role: "user", content: [{ type: "text", text: "now explain" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "current turn thought" },
          { type: "text", text: "answer" },
        ],
      },
    ]) as Array<Record<string, unknown>>;
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants[0]?.reasoning_content).toBe("need a directory listing");
    expect(assistants[1]?.reasoning_content).toBe("current turn thought");
  });

  it("Chat Completions keeps prior reasoning_content across attachment-only user turns", () => {
    const messages = buildOpenAIMessages(undefined, [
      ...history,
      {
        role: "user",
        content: [{ type: "image", mediaType: "image/png", base64: "AAAA" }],
      },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "after attachment" },
          { type: "text", text: "described" },
        ],
      },
    ]) as Array<Record<string, unknown>>;
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants[0]?.reasoning_content).toBe("need a directory listing");
    expect(assistants[1]?.reasoning_content).toBe("after attachment");
  });

  it("Gemini replays thought text and thoughtSignature on the model turn", () => {
    const contents = toGeminiContents(history) as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    const model = contents.find((c) => c.role === "model");
    expect(model?.parts[0]).toEqual({
      text: "need a directory listing",
      thought: true,
      thoughtSignature: "sig-1",
    });
    expect(model?.parts[1]).toMatchObject({ functionCall: { name: "bash" } });
  });
});
