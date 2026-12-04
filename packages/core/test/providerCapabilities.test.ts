import { describe, expect, it } from "vitest";

import { constrainMessagesForCapabilities, withProviderCapabilities } from "../src/providers/capabilities.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "../src/providers/types.js";
import type { CodepilotConfig } from "../src/types.js";

describe("provider capability enforcement", () => {
  it("replaces image blocks with an explicit text placeholder for text-only models", () => {
    const messages = [{
      role: "user" as const,
      content: [
        { type: "text" as const, text: "what is this?" },
        { type: "image" as const, mediaType: "image/png", base64: "abc" },
      ],
    }];
    const out = constrainMessagesForCapabilities(
      messages,
      { contextWindow: 1000, modalities: ["text"] },
      "text-model",
    );
    expect(out[0]?.content).toEqual([
      { type: "text", text: "what is this?" },
      { type: "text", text: '[image omitted: model "text-model" does not advertise image input]' },
    ]);
    expect(messages[0]?.content[1]?.type).toBe("image");
  });

  it("passes image-capable and unknown-capability messages through unchanged", () => {
    const messages = [{
      role: "user" as const,
      content: [{ type: "image" as const, mediaType: "image/png", base64: "abc" }],
    }];
    expect(constrainMessagesForCapabilities(messages, { contextWindow: 1000, modalities: ["text", "image"] }, "vision")).toBe(messages);
    expect(constrainMessagesForCapabilities(messages, undefined, "unknown")).toBe(messages);
  });

  it("caps requested output tokens at the declared model maximum", async () => {
    const calls: StreamChatOptions[] = [];
    const base: ChatProvider = {
      name: "stub",
      defaultModel: "small-output",
      smallModel: "small-output",
      async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        calls.push(opts);
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const config: CodepilotConfig = {
      provider: "openai",
      model: "small-output",
      providers: {
        work: {
          provider: "openai",
          model: "small-output",
          modelCapabilities: {
            "small-output": { contextWindow: 1000, modalities: ["text"], maxOutputTokens: 128 },
          },
        },
      },
    } as CodepilotConfig;
    const wrapped = withProviderCapabilities(base, config);
    for await (const _ of wrapped.stream({ model: "small-output", messages: [], maxTokens: 8192 })) void _;
    expect(calls[0]?.maxTokens).toBe(128);
    calls.length = 0;
    for await (const _ of wrapped.stream({ model: "small-output", messages: [], maxTokens: 64 })) void _;
    expect(calls[0]?.maxTokens).toBe(64);
  });

  it("wraps provider stream options using the selected request model capabilities", async () => {
    const calls: StreamChatOptions[] = [];
    const base: ChatProvider = {
      name: "stub",
      defaultModel: "text-model",
      smallModel: "text-model",
      async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        calls.push(opts);
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const config: CodepilotConfig = {
      provider: "openai",
      model: "text-model",
      providers: {
        work: {
          provider: "openai",
          model: "text-model",
          modelCapabilities: {
            "text-model": { contextWindow: 1000, modalities: ["text"] },
          },
        },
      },
    } as CodepilotConfig;
    const wrapped = withProviderCapabilities(base, config);
    for await (const _ of wrapped.stream({
      model: "text-model",
      messages: [{
        role: "user",
        content: [{ type: "image", mediaType: "image/png", base64: "abc" }],
      }],
    })) void _;
    expect(calls[0]?.messages[0]?.content[0]?.type).toBe("text");
  });

  it("uses the same wire-safe messages for exact provider token counts", async () => {
    let counted: unknown;
    const base: ChatProvider = {
      name: "stub",
      defaultModel: "text-model",
      smallModel: "text-model",
      async *stream(): AsyncIterable<StreamEvent> {
        yield { kind: "done", finishReason: "stop" };
      },
      async countTokens(opts) {
        counted = opts.messages;
        return { inputTokens: 1 };
      },
    };
    const config: CodepilotConfig = {
      provider: "openai",
      model: "text-model",
      providers: {
        work: {
          provider: "openai",
          model: "text-model",
          modelCapabilities: {
            "text-model": { contextWindow: 1000, modalities: ["text"] },
          },
        },
      },
    } as CodepilotConfig;
    await withProviderCapabilities(base, config).countTokens!({
      model: "text-model",
      messages: [{
        role: "user",
        content: [{ type: "image", mediaType: "image/png", base64: "abc" }],
      }],
    });
    expect((counted as Array<{ content: Array<{ type: string }> }>)[0]?.content[0]?.type).toBe("text");
  });
});
