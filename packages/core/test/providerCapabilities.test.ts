import { describe, expect, it } from "vitest";

import { withProviderCapabilities } from "@codepilot/providers/capabilities.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "../src/types.js";

function stubProvider(model: string, calls?: StreamChatOptions[]): ChatProvider {
  return {
    name: "stub",
    defaultModel: model,
    smallModel: model,
    async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
      calls?.push(opts);
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

function configWithCaps(model: string, caps: Record<string, unknown>): CodepilotConfig {
  return {
    provider: "openai",
    model,
    providers: {
      work: {
        provider: "openai",
        model,
        modelCapabilities: { [model]: caps },
      },
    },
  } as CodepilotConfig;
}

describe("provider capability enforcement", () => {
  it("NEVER rewrites image blocks — the model on the wire is the truth about image input", async () => {
    // The design contract: modality enumeration cannot be complete (gateways
    // rarely advertise it), so a declared text-only entry is not negative
    // evidence either — catalogues go stale, providers do not. Images pass
    // through byte-identical even for a model declared ["text"]; a genuinely
    // text-only endpoint rejects them with its own error, which surfaces.
    const calls: StreamChatOptions[] = [];
    const base = stubProvider("text-model", calls);
    const config = configWithCaps("text-model", {
      contextWindow: 1000,
      modalities: ["text"],
    });
    const wrapped = withProviderCapabilities(base, config);
    const messages = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "what is this?" },
          { type: "image" as const, mediaType: "image/png", base64: "abc" },
        ],
      },
    ];
    for await (const _ of wrapped.stream({ model: "text-model", messages })) void _;
    const wire = calls[0]!.messages[0]!.content;
    expect(wire).toEqual([
      { type: "text", text: "what is this?" },
      { type: "image", mediaType: "image/png", base64: "abc" },
    ]);
  });

  it("emits no image-input degradation events, even for declared text-only models", async () => {
    const base: ChatProvider = {
      name: "mock",
      defaultModel: "text-model",
      smallModel: "text-model",
      async *stream() {
        yield { kind: "text_delta", messageId: "m1", text: "ok" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const config = {
      provider: "mock",
      providers: {
        mock: {
          modelCapabilities: {
            "text-model": { contextWindow: 1000, modalities: ["text"] },
          },
        },
      },
    } as unknown as CodepilotConfig;
    const wrapped = withProviderCapabilities(base, config);
    const events: StreamEvent[] = [];
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "image" as const, mediaType: "image/png", base64: "abc" }],
      },
    ];
    for await (const ev of wrapped.stream({
      messages,
      model: "text-model",
    } as never))
      events.push(ev);
    expect(events.filter((e) => e.kind === "provider_capability_degraded")).toHaveLength(0);
  });

  it("caps requested output tokens at the declared model maximum", async () => {
    const calls: StreamChatOptions[] = [];
    const base = stubProvider("small-output", calls);
    const config = configWithCaps("small-output", {
      contextWindow: 1000,
      modalities: ["text"],
      maxOutputTokens: 128,
    });
    const wrapped = withProviderCapabilities(base, config);
    for await (const _ of wrapped.stream({
      model: "small-output",
      messages: [],
      maxTokens: 8192,
    }))
      void _;
    expect(calls[0]?.maxTokens).toBe(128);
    expect(calls[0]?.maxOutputTokens).toBe(128);
    calls.length = 0;
    for await (const _ of wrapped.stream({
      model: "small-output",
      messages: [],
      maxTokens: 64,
    }))
      void _;
    expect(calls[0]?.maxTokens).toBe(64);
    expect(calls[0]?.maxOutputTokens).toBe(128);
  });

  it("emits provider_capability_degraded when maxTokens is clamped", async () => {
    const base: ChatProvider = {
      name: "mock",
      defaultModel: "small-output",
      smallModel: "small-output",
      async *stream() {
        yield { kind: "text_delta", messageId: "m1", text: "ok" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const config = {
      provider: "mock",
      providers: {
        mock: {
          modelCapabilities: {
            "small-output": {
              contextWindow: 1000,
              modalities: ["text"],
              maxOutputTokens: 128,
            },
          },
        },
      },
    } as unknown as CodepilotConfig;
    const wrapped = withProviderCapabilities(base, config);
    const events: StreamEvent[] = [];
    for await (const ev of wrapped.stream({
      messages: [],
      model: "small-output",
      maxTokens: 8192,
    } as never))
      events.push(ev);
    const degraded = events.filter((e) => e.kind === "provider_capability_degraded");
    expect(degraded).toHaveLength(1);
    expect((degraded[0] as { capability: string }).capability).toBe("max_output_tokens");
    expect(events.findIndex((e) => e.kind === "provider_capability_degraded")).toBeLessThan(events.findIndex((e) => e.kind === "text_delta"));
  });

  it("passes countTokens messages through byte-identical (no rewriting anywhere)", async () => {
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
    const config = configWithCaps("text-model", {
      contextWindow: 1000,
      modalities: ["text"],
    });
    await withProviderCapabilities(base, config).countTokens!({
      model: "text-model",
      messages: [
        {
          role: "user",
          content: [{ type: "image", mediaType: "image/png", base64: "abc" }],
        },
      ],
    });
    expect((counted as Array<{ content: Array<{ type: string }> }>)[0]?.content[0]?.type).toBe("image");
  });
});
