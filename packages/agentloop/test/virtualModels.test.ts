import { describe, expect, it } from "vitest";
import { streamOnce } from "../src/streamOnce.js";
import type { ChatProvider, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "../src/agent.js";
import {
  assertVirtualModelConfig,
  isVirtualModelId,
  resolveRoute,
  resolveWireModel,
  validateVirtualModel,
  type VirtualModelDef,
} from "@codepilot/providers/virtualModels.js";

const AUTO: VirtualModelDef = {
  name: "Auto",
  levels: {
    default: "big-model",
    low: "small-model",
    minimal: "small-model",
    off: "small-model",
  },
};

describe("virtual model validation", () => {
  it("accepts a default-only mapping", () => {
    expect(validateVirtualModel("auto", { levels: { default: "x" } })).toBeNull();
  });
  it("accepts full level coverage without a default", () => {
    const levels = Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => [l, "x"]));
    expect(validateVirtualModel("auto", { levels })).toBeNull();
  });
  it("rejects empty mappings, empty targets, and virtual chains", () => {
    expect(validateVirtualModel("auto", { levels: {} })).toMatch(/maps no effort level/);
    expect(validateVirtualModel("auto", { levels: { default: " " } })).toMatch(/empty target/);
    expect(validateVirtualModel("auto", { levels: { default: "virtual/other" } })).toMatch(/another virtual/);
  });
  it("rejects partial coverage without a default and names the unrouted levels", () => {
    const err = validateVirtualModel("auto", { levels: { high: "x" } });
    expect(err).toMatch(/no default mapping/);
    expect(err).toMatch(/medium/);
  });
  it("isVirtualModelId matches only the virtual/ prefix", () => {
    expect(isVirtualModelId("virtual/auto")).toBe(true);
    expect(isVirtualModelId("gpt-5")).toBe(false);
    expect(isVirtualModelId(undefined)).toBe(false);
  });
});

describe("resolveRoute / resolveWireModel", () => {
  it("routes explicit levels and falls back to default for unrouted ones", () => {
    expect(resolveRoute(AUTO, "low")).toBe("small-model");
    expect(resolveRoute(AUTO, "high")).toBe("big-model");
    expect(resolveRoute(AUTO, undefined)).toBe("big-model");
    expect(resolveRoute(AUTO, "off")).toBe("small-model");
  });
  it("passes non-virtual selections through untouched", () => {
    expect(resolveWireModel({ model: "gpt-5" }, "fallback")).toBe("gpt-5");
    expect(resolveWireModel({}, "fallback")).toBe("fallback");
  });
  it("resolves a virtual selection by configured effort", () => {
    const config = {
      model: "virtual/auto",
      virtualModels: { auto: AUTO },
      reasoningEffort: "low" as const,
    };
    expect(resolveWireModel(config, "fallback")).toBe("small-model");
    expect(resolveWireModel({ ...config, reasoningEffort: "xhigh" as const }, "fallback")).toBe("big-model");
  });
  it("never throws on an unknown or invalid virtual id — validation owns that failure", () => {
    expect(resolveWireModel({ model: "virtual/ghost" }, "fallback")).toBe("virtual/ghost");
    expect(resolveWireModel({ model: "virtual/auto", virtualModels: { auto: { levels: {} } } }, "fallback")).toBe("virtual/auto");
  });
});

describe("assertVirtualModelConfig", () => {
  it("passes non-virtual and valid virtual selections", () => {
    expect(() => assertVirtualModelConfig({ model: "gpt-5" })).not.toThrow();
    expect(() =>
      assertVirtualModelConfig({
        model: "virtual/auto",
        virtualModels: { auto: AUTO },
      }),
    ).not.toThrow();
  });
  it("throws for unknown and malformed virtual selections", () => {
    expect(() => assertVirtualModelConfig({ model: "virtual/ghost", virtualModels: {} })).toThrow(/not defined/);
    expect(() =>
      assertVirtualModelConfig({
        model: "virtual/auto",
        virtualModels: { auto: { levels: {} } },
      }),
    ).toThrow(/maps no effort level/);
  });
});

function captureModel(): {
  provider: ChatProvider;
  captured: () => StreamChatOptions | undefined;
} {
  let captured: StreamChatOptions | undefined;
  const provider = {
    defaultModel: "phys-default",
    smallModel: "phys-small",
    // biome-ignore lint/correctness/useYield: mock provider only captures the request
    async *stream(opts: StreamChatOptions) {
      captured = opts;
    },
  } as unknown as ChatProvider;
  return { provider, captured: () => captured };
}

async function drain(it: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of it) void _;
}

function depsFor(config: Record<string, unknown>): AgentDeps {
  return {
    config,
    systemPrompt: {
      staticPrefix: "s",
      dynamicSuffix: "",
      stableContext: "",
      volatileSuffix: "",
      full: "",
    },
  } as unknown as AgentDeps;
}

describe("streamOnce dispatch", () => {
  it("puts the physical model on the wire for a virtual selection", async () => {
    const { provider, captured } = captureModel();
    const deps = depsFor({
      model: "virtual/auto",
      virtualModels: { auto: AUTO },
      reasoningEffort: "low",
    });
    await drain(streamOnce(provider, deps, [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "x"));
    expect(captured()?.model).toBe("small-model");
  });

  it("keeps a non-virtual selection byte-identical on the wire", async () => {
    const { provider, captured } = captureModel();
    await drain(streamOnce(provider, depsFor({ model: "gpt-5" }), [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], "x"));
    expect(captured()?.model).toBe("gpt-5");
  });

  it("re-resolves per request when the effort changes between runs", async () => {
    // Deterministic routing: the same effort always lands on the same
    // physical model, so tool follow-ups and retries stay coherent without
    // sticky bookkeeping — and a new run at a new effort re-routes.
    const { provider, captured } = captureModel();
    const base = { model: "virtual/auto", virtualModels: { auto: AUTO } };
    await drain(streamOnce(provider, depsFor({ ...base, reasoningEffort: "high" }), [{ role: "user", content: [{ type: "text", text: "a" }] }], [], "x"));
    expect(captured()?.model).toBe("big-model");
    await drain(streamOnce(provider, depsFor({ ...base, reasoningEffort: "minimal" }), [{ role: "user", content: [{ type: "text", text: "b" }] }], [], "x"));
    expect(captured()?.model).toBe("small-model");
  });
});
