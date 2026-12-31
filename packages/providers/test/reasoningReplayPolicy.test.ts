import { describe, expect, it } from "vitest";
import {
  applyNativeCompactionMechanismOverrides,
  configNativeCompactionMechanisms,
  configSupportsNativeCompaction,
  providerNativeCompactionMechanisms,
  providerSupportsNativeCompaction,
  resolveReasoningReplayPolicy,
  resolveReasoningReplayPolicyForConfig,
} from "../src/activeProvider.js";

describe("reasoning replay policy resolution", () => {
  it("maps adapter dialects to the wire replay rules", () => {
    expect(resolveReasoningReplayPolicy({ name: "anthropic", describeConfiguration: () => ({}) })).toBe("signed");
    expect(resolveReasoningReplayPolicy({ name: "gemini", describeConfiguration: () => ({}) })).toBe("full");
    expect(resolveReasoningReplayPolicy({ name: "openai", describeConfiguration: () => ({ apiStyle: "responses" }) })).toBe("encrypted");
    expect(resolveReasoningReplayPolicy({ name: "openai", describeConfiguration: () => ({ apiStyle: "openai" }) })).toBe("full");
    expect(resolveReasoningReplayPolicy({ name: "azure", describeConfiguration: () => ({}) })).toBe("full");
    expect(resolveReasoningReplayPolicy({ name: "custom", describeConfiguration: () => ({}) })).toBe("full");
  });

  it("maps flattened config and native compaction support consistently", () => {
    expect(resolveReasoningReplayPolicyForConfig({ provider: "anthropic" })).toBe("signed");
    expect(resolveReasoningReplayPolicyForConfig({ provider: "bedrock", bedrockApi: "messages" })).toBe("signed");
    expect(resolveReasoningReplayPolicyForConfig({ provider: "bedrock" })).toBe("full");
    expect(resolveReasoningReplayPolicyForConfig({ provider: "openai", apiStyle: "responses" })).toBe("encrypted");
    expect(resolveReasoningReplayPolicyForConfig({ provider: "openai", apiStyle: "chat" })).toBe("full");
    expect(
      resolveReasoningReplayPolicyForConfig(
        {
          provider: "openai",
          apiStyle: "responses",
          providers: {
            gw: {
              provider: "openai",
              model: "custom-model",
              modelCapabilities: { "custom-model": { modalities: ["text"], reasoningReplay: "full" } },
            },
          },
        },
        "custom-model",
      ),
    ).toBe("full");
    expect(resolveReasoningReplayPolicy({ name: "openai", describeConfiguration: () => ({ apiStyle: "responses" }) }, "current-turn")).toBe("current-turn");
    expect(configSupportsNativeCompaction({ provider: "openai", apiStyle: "responses" })).toBe(true);
    expect(configSupportsNativeCompaction({ provider: "openai", apiStyle: "chat" })).toBe(false);
    expect(
      configSupportsNativeCompaction({
        provider: "openai",
        apiStyle: "responses",
        fallbacks: [{ provider: "anthropic" }],
      }),
    ).toBe(false);
    expect(providerSupportsNativeCompaction({ name: "openai", describeConfiguration: () => ({ apiStyle: "responses" }) })).toBe(true);
    expect(providerSupportsNativeCompaction({ name: "openai", describeConfiguration: () => ({ apiStyle: "openai" }) })).toBe(false);
  });

  it("splits trigger and endpoint native-compaction capabilities", () => {
    const withEndpoint = {
      name: "openai" as const,
      describeConfiguration: () => ({ apiStyle: "responses" }),
      compactContext: async () => ({ items: [] }),
    };
    const withoutEndpoint = {
      name: "openai" as const,
      describeConfiguration: () => ({ apiStyle: "responses" }),
    };
    expect(providerNativeCompactionMechanisms(withEndpoint)).toEqual({ trigger: true, endpoint: true });
    expect(providerNativeCompactionMechanisms(withoutEndpoint)).toEqual({ trigger: true, endpoint: false });
    expect(configNativeCompactionMechanisms({ provider: "openai", apiStyle: "responses" })).toEqual({ trigger: true, endpoint: true });
    expect(applyNativeCompactionMechanismOverrides({ trigger: true, endpoint: true }, { trigger: false })).toEqual({ trigger: false, endpoint: true });
    expect(
      configSupportsNativeCompaction({
        provider: "openai",
        apiStyle: "responses",
        nativeCompactionMechanisms: { trigger: false, endpoint: false },
      }),
    ).toBe(false);
  });
});
