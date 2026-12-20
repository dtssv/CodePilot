// Provider matrix: wire dialect, usage/cache attribution, fallback routing,
// native compaction wire shape, and model resolution — proven in the package
// that owns the behavior.

import { describe, expect, it } from "vitest";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import { mapOpenAIUsage } from "@codepilot/providers/openaiUsage.js";
import { classifyFailover, shouldCascadeFailover } from "@codepilot/providers/transientError.js";
import { FallbackProvider } from "@codepilot/providers/fallback.js";
import { toAnthropicMessage, mergeConsecutiveRoles } from "@codepilot/providers/anthropicWire.js";
import { buildResponsesBody } from "@codepilot/providers/openaiResponsesApi.js";
import {
  assertVirtualModelConfig,
  resolveRoute,
  resolveWireModel,
  validateVirtualModel,
} from "@codepilot/providers/virtualModels.js";
import { modelGlobMatch } from "@codepilot/providers/modelGlob.js";

describe("usage/cache attribution (mapOpenAIUsage)", () => {
  it("inclusive dialect subtracts cached tokens from full-price input", () => {
    const info = mapOpenAIUsage({
      prompt_tokens: 1000,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 400 },
    });
    expect(info.input).toBe(600);
    expect(info.cacheRead).toBe(400);
    expect(info.promptTokens).toBe(1000);
    expect(info.output).toBe(50);
  });

  it("anthropic-style exclusive fields never double-discount", () => {
    const info = mapOpenAIUsage({
      input_tokens: 600,
      output_tokens: 50,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 100,
    });
    expect(info.input).toBe(600);
    expect(info.cacheRead).toBe(400);
    expect(info.cacheWrite).toBe(100);
    expect(info.promptTokens).toBe(1100);
  });

  it("absent cache fields report no cache lanes instead of inventing zeros", () => {
    const info = mapOpenAIUsage({ prompt_tokens: 500, completion_tokens: 10 });
    expect(info.input).toBe(500);
    expect(info.cacheRead).toBeUndefined();
    expect(info.cacheWrite).toBeUndefined();
  });
});

describe("fallback routing (classifyFailover / shouldCascadeFailover)", () => {
  // Framed statuses ("NNN:") are authoritative; unframed messages fall back
  // to phrasing families. Both cascade-equivalent labels are pinned as
  // designed — a bare "bad gateway" phrases as overload pressure.
  const matrix: Array<[string, string, boolean]> = [
    ["HTTP 429: rate limit exceeded", "rate_limit", true],
    ["429: quota exceeded for the month", "quota", false],
    ["401: invalid api key", "auth", false],
    ["403: forbidden", "auth", false],
    ["500: internal server error", "server_5xx", true],
    ["503: bad gateway", "server_5xx", true],
    ["529: overloaded", "overloaded", true],
    ["400: invalid request bad json", "invalid_request", false],
    ["socket hang up", "transport", true],
    ["bad gateway", "overloaded", true],
    ["something entirely unknown", "other", false],
  ];
  for (const [message, kind, cascades] of matrix) {
    it(`classifies "${message.slice(0, 30)}" as ${kind} (cascade=${cascades})`, () => {
      expect(classifyFailover(message)).toBe(kind);
      expect(shouldCascadeFailover(classifyFailover(message))).toBe(cascades);
    });
  }

  it("quota cascades only under an explicit next policy", () => {
    expect(shouldCascadeFailover("quota", "fail")).toBe(false);
    expect(shouldCascadeFailover("quota", "next")).toBe(true);
  });
});

function stubProvider(
  name: string,
  plan: Array<StreamEvent | { throwMessage: string }>,
): ChatProvider {
  return {
    name,
    defaultModel: `${name}-default`,
    smallModel: `${name}-small`,
    async *stream() {
      for (const step of plan) {
        if ("throwMessage" in step) throw new Error(step.throwMessage);
        yield step;
      }
    },
  } as ChatProvider;
}

async function drain(provider: ChatProvider): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of provider.stream({
    model: "m",
    systemPrompt: "s",
    messages: [],
    tools: [],
  } as never)) {
    events.push(ev);
  }
  return events;
}

describe("FallbackProvider chain semantics", () => {
  it("cascades a pre-content transient failure to the next provider", async () => {
    const failovers: string[] = [];
    const chain = new FallbackProvider(
      [
        stubProvider("primary", [{ kind: "error", message: "429 rate limit" } as StreamEvent]),
        stubProvider("backup", [
          { kind: "text_delta", messageId: "m1", text: "ok" },
          { kind: "done", finishReason: "stop" },
        ] as StreamEvent[]),
      ],
      (from, to) => failovers.push(`${from}->${to}`),
    );
    const events = await drain(chain);
    expect(failovers).toEqual(["primary->backup"]);
    expect(events.some((e) => e.kind === "text_delta")).toBe(true);
  });

  it("never cascades once content has streamed (mid-stream corruption guard)", async () => {
    const failovers: string[] = [];
    const chain = new FallbackProvider(
      [
        stubProvider("primary", [
          { kind: "text_delta", messageId: "m1", text: "partial" },
          { kind: "error", message: "429 rate limit" },
        ] as StreamEvent[]),
        stubProvider("backup", [
          { kind: "text_delta", messageId: "m2", text: "backup content" },
          { kind: "done", finishReason: "stop" },
        ] as StreamEvent[]),
      ],
      (from, to) => failovers.push(`${from}->${to}`),
    );
    const events = await drain(chain);
    expect(failovers).toEqual([]);
    const text = events.filter((e) => e.kind === "text_delta").map((e) => (e as { text?: string }).text);
    expect(text).not.toContain("backup content");
  });

  it("auth failures do not cascade even with a backup available", async () => {
    const failovers: string[] = [];
    const chain = new FallbackProvider(
      [
        stubProvider("primary", [{ kind: "error", message: "401 invalid api key" } as StreamEvent]),
        stubProvider("backup", [{ kind: "text_delta", messageId: "m2", text: "backup" }] as StreamEvent[]),
      ],
      (from, to) => failovers.push(`${from}->${to}`),
    );
    await drain(chain);
    expect(failovers).toEqual([]);
  });
});

describe("wire dialect (anthropic)", () => {
  it("routes pdf attachments to document blocks and images to vision blocks", () => {
    const message: ProviderMessage = {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", mediaType: "image/png", base64: "AAAA" } as never,
        { type: "document", mediaType: "application/pdf", base64: "UERG", fileName: "a.pdf" } as never,
      ],
    } as never;
    const out = toAnthropicMessage(message) as { content: Array<Record<string, unknown>> };
    const types = out.content.map((b) => b.type);
    expect(types).toContain("image");
    expect(types).toContain("document");
  });

  it("merges consecutive same-role wire messages with array content", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "user", content: [{ type: "text", text: "b" }] },
      { role: "assistant", content: [{ type: "text", text: "c" }] },
    ];
    const merged = mergeConsecutiveRoles(messages);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.role).toBe("user");
    expect((merged[0]!.content as unknown[]).length).toBe(2);
    // Different roles never merge.
    expect(merged[1]!.role).toBe("assistant");
  });
});

describe("native compaction wire shape (responses dialect)", () => {
  it("serializes context_management with the compaction threshold", () => {
    const body = buildResponsesBody({
      model: "gpt-5",
      systemPrompt: "s",
      messages: [],
      tools: [],
      contextManagement: { type: "compaction", compactThreshold: 123_000 },
    } as never);
    expect(body.context_management).toEqual([
      { type: "compaction", compact_threshold: 123_000 },
    ]);
  });

  it("omits context_management entirely when the session does not opt in", () => {
    const body = buildResponsesBody({
      model: "gpt-5",
      systemPrompt: "s",
      messages: [],
      tools: [],
    } as never);
    expect("context_management" in body).toBe(false);
  });
});

describe("model resolution", () => {
  it("virtual model validation rejects empty, chained, and unrouted definitions", () => {
    expect(validateVirtualModel("v", { levels: {} })).toMatch(/maps no effort level/);
    expect(validateVirtualModel("v", { levels: { default: "  " } })).toMatch(/empty target|maps no effort/);
    expect(validateVirtualModel("v", { levels: { default: "virtual/other" } })).toMatch(/another virtual/);
    expect(validateVirtualModel("v", { levels: { high: "gpt-5" } })).toMatch(/unrouted/);
    expect(validateVirtualModel("v", { levels: { default: "gpt-5" } })).toBeNull();
  });

  it("resolveRoute prefers the explicit level, then default", () => {
    const def = { levels: { default: "base-model", high: "big-model" } };
    expect(resolveRoute(def, "high")).toBe("big-model");
    expect(resolveRoute(def, "low")).toBe("base-model");
    expect(resolveRoute(def, undefined)).toBe("base-model");
  });

  it("resolveWireModel passes physical selections through untouched", () => {
    expect(resolveWireModel({ model: "gpt-5" }, "fallback-default")).toBe("gpt-5");
    expect(resolveWireModel({}, "fallback-default")).toBe("fallback-default");
  });

  it("resolveWireModel resolves a virtual selection through the effort route", () => {
    const wire = resolveWireModel(
      {
        model: "virtual/team",
        reasoningEffort: "high",
        virtualModels: { team: { levels: { default: "base", high: "big" } } },
      } as never,
      "fallback-default",
    );
    expect(wire).toBe("big");
  });

  it("assertVirtualModelConfig fails the build for an undefined virtual model", () => {
    expect(() => assertVirtualModelConfig({ model: "virtual/missing" } as never)).toThrow(/not defined/);
    expect(() =>
      assertVirtualModelConfig({
        model: "virtual/bad",
        virtualModels: { bad: { levels: {} } },
      } as never),
    ).toThrow(/maps no effort level/);
    expect(() => assertVirtualModelConfig({ model: "gpt-5" } as never)).not.toThrow();
  });

  it("modelGlobMatch matches exact, prefix, and substring globs only as anchored", () => {
    expect(modelGlobMatch("gpt-5", "gpt-5")).toBe(true);
    expect(modelGlobMatch("claude-*", "claude-opus-4")).toBe(true);
    expect(modelGlobMatch("claude-*", "gpt-5")).toBe(false);
    expect(modelGlobMatch("*-mini", "gpt-5-mini")).toBe(true);
    expect(modelGlobMatch("gpt", "gpt-5")).toBe(false);
  });
});
