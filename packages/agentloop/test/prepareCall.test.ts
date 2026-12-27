import { describe, expect, it } from "vitest";
import { prepareCall } from "@codepilot/providers/sessionProviders.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { ChatProvider, PreparedProviderCall, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { streamOnce } from "../src/streamOnce.js";

function config(overrides: Record<string, unknown>): CodepilotConfig {
  return {
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-test",
    ...overrides,
  } as CodepilotConfig;
}

function stubProvider(model: string, calls: StreamChatOptions[]): ChatProvider {
  return {
    name: "stub",
    defaultModel: model,
    smallModel: model,
    async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
      calls.push(opts);
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of stream) void _;
}

describe("prepareCall", () => {
  it("binds adapter, wire model, defaults, and headers from one config snapshot", () => {
    const headers = { "x-test-header": "bound" };
    const prepared = prepareCall(
      config({
        contextWindow: 64_000,
        maxTokens: 2_048,
        reasoningEffort: "high",
        thinkingBudget: 4_096,
        headers,
      }),
      "primary",
    );
    headers["x-test-header"] = "mutated-after-preparation";

    expect(prepared.purpose).toBe("primary");
    expect(prepared.adapter.name).toBe("openai");
    expect(prepared.model).toBe("gpt-test");
    expect(prepared.wireModel).toBe("gpt-test");
    expect(prepared.contextWindow).toBe(64_000);
    expect(prepared.defaults).toEqual({
      maxTokens: 2_048,
      reasoningEffort: "high",
      thinkingBudget: 4_096,
    });
    expect(prepared.headers).toEqual({ "x-test-header": "bound" });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.defaults)).toBe(true);
    expect(Object.isFrozen(prepared.headers)).toBe(true);
  });

  it("resolves declared model capabilities onto the same prepared object", () => {
    const prepared = prepareCall(
      config({
        model: "capability-model",
        providers: {
          work: {
            provider: "openai",
            model: "capability-model",
            modelCapabilities: {
              "capability-model": {
                contextWindow: 123_000,
                modalities: ["text"],
                maxOutputTokens: 4_096,
              },
            },
          },
        },
      }),
    );

    expect(prepared.contextWindow).toBe(123_000);
    expect(prepared.defaults.maxOutputTokens).toBe(4_096);
  });

  it("leaves contextWindow undefined when neither config nor catalog declares one", () => {
    const prepared = prepareCall(config({ model: "definitely-unlisted-model-xyz" }));
    expect(prepared.contextWindow).toBeUndefined();
  });

  it("captures the reasoning wire through the injected catalog resolver", () => {
    const wire = {
      kind: "effort" as const,
      field: "reasoning.effort",
      summary: "auto",
    };
    const seen: string[] = [];
    const prepared = prepareCall(config({ model: "gpt-reasoning" }), "primary", {
      resolveReasoningWire: (wireModel) => {
        seen.push(wireModel);
        return wire;
      },
    });

    expect(seen).toEqual(["gpt-reasoning"]);
    expect(prepared.defaults.reasoningWire).toEqual(wire);
  });

  it("small purpose binds the small-model generation", () => {
    const prepared = prepareCall(
      config({
        model: "gpt-main",
        smallModel: "gpt-small",
      }),
      "small",
    );

    expect(prepared.purpose).toBe("small");
    expect(prepared.model).toBe("gpt-small");
    expect(prepared.wireModel).toBe("gpt-small");
    expect(prepared.adapter.defaultModel).toBe("gpt-small");
  });

  it("keeps the virtual selection visible while binding the physical wire model", () => {
    const prepared = prepareCall(
      config({
        model: "virtual/auto",
        reasoningEffort: "high",
        virtualModels: {
          auto: {
            levels: {
              default: "gpt-physical-medium",
              high: "gpt-physical-high",
            },
          },
        },
      }),
    );

    expect(prepared.model).toBe("virtual/auto");
    expect(prepared.wireModel).toBe("gpt-physical-high");
    expect(prepared.adapter.defaultModel).toBe("gpt-physical-high");
  });
});

describe("prepared call consumption at the wire boundary", () => {
  it("streamOnce uses the prepared wire model and request defaults for the bound adapter", async () => {
    const calls: StreamChatOptions[] = [];
    const adapter = stubProvider("adapter-default", calls);
    const providerCall: PreparedProviderCall = {
      purpose: "primary",
      adapter,
      model: "logical-model",
      wireModel: "prepared-wire-model",
      defaults: {
        maxTokens: 321,
        reasoningEffort: "low",
        thinkingBudget: 654,
        reasoningWire: { kind: "effort", field: "reasoning.effort" },
      },
      headers: {},
    };
    const deps = {
      config: {
        model: "config-model",
        maxTokens: 9_999,
        reasoningEffort: "high",
      },
      providerCall,
    } as unknown as AgentDeps;

    await drain(streamOnce(adapter, deps, [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "m"));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("prepared-wire-model");
    expect(calls[0]?.maxTokens).toBe(321);
    expect(calls[0]?.reasoningEffort).toBe("low");
    expect(calls[0]?.thinkingBudget).toBe(654);
    expect(calls[0]?.reasoningWire).toEqual({
      kind: "effort",
      field: "reasoning.effort",
    });
  });

  it("streamOnce forwards the model hard output cap and can suppress reasoning for one recovery stream", async () => {
    const calls: StreamChatOptions[] = [];
    const adapter = stubProvider("adapter-default", calls);
    const providerCall: PreparedProviderCall = {
      purpose: "primary",
      adapter,
      model: "logical-model",
      wireModel: "prepared-wire-model",
      defaults: {
        maxTokens: 32_000,
        maxOutputTokens: 32_000,
        reasoningEffort: "high",
        thinkingBudget: 24_000,
      },
      headers: {},
    };
    const deps = {
      config: { model: "config-model" },
      providerCall,
    } as unknown as AgentDeps;

    await drain(streamOnce(adapter, deps, [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "m"));
    await drain(
      streamOnce(adapter, deps, [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "m", {
        disableReasoning: true,
      }),
    );

    expect(calls[0]?.maxOutputTokens).toBe(32_000);
    expect(calls[0]?.reasoningEffort).toBe("high");
    expect(calls[0]?.thinkingBudget).toBe(24_000);
    expect(calls[1]?.maxOutputTokens).toBe(32_000);
    expect(calls[1]?.reasoningEffort).toBeUndefined();
    expect(calls[1]?.thinkingBudget).toBe(0);
  });

  it("streamOnce ignores a preparation bound to a different adapter generation", async () => {
    const calls: StreamChatOptions[] = [];
    const adapter = stubProvider("adapter-default", calls);
    const other = stubProvider("other-default", []);
    const providerCall: PreparedProviderCall = {
      purpose: "primary",
      adapter: other,
      model: "logical-model",
      wireModel: "wrong-generation-model",
      defaults: { maxTokens: 321 },
      headers: {},
    };
    const deps = {
      config: { model: "config-model", maxTokens: 9_999 },
      providerCall,
    } as unknown as AgentDeps;

    await drain(streamOnce(adapter, deps, [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "m"));

    expect(calls[0]?.model).toBe("config-model");
    expect(calls[0]?.maxTokens).toBe(9_999);
  });
});
