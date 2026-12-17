import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  reasoningEffortChoicesForModel,
  reasoningEffortFromChoice,
  supportsReasoningEffort,
} from "@codepilot/providers/reasoningEffort.js";
import { resolveModelCapabilities } from "@codepilot/providers/providerCatalog.js";
import { resetModelReasoningCatalogForTests } from "@codepilot/providers/modelReasoning.js";

beforeEach(() => resetModelReasoningCatalogForTests());
afterEach(() => resetModelReasoningCatalogForTests());

// Tier lists come from the `model-reasoning` catalog (GitHub, daily refresh);
// the bundled seed is what runs offline. These assertions pin the seed so a
// catalog edit that changes UX has to be intentional.
describe("reasoningEffortChoicesForModel", () => {
  it("uses the catalog tiers for OpenAI o-series and gpt", () => {
    expect(reasoningEffortChoicesForModel("o3-mini")).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortChoicesForModel("o1")).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortChoicesForModel("gpt-5")).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningEffortChoicesForModel("gpt-6")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(reasoningEffortChoicesForModel("gpt-6.1-mini")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(supportsReasoningEffort("gpt-5")).toBe(true);
  });

  it("keeps per-model tier narrowing from the catalog (pro / mini / codex)", () => {
    expect(reasoningEffortChoicesForModel("gpt-5-pro")).toEqual(["medium", "high", "xhigh"]);
    expect(reasoningEffortChoicesForModel("gpt-5-mini")).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortChoicesForModel("gpt-5-codex")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    // The catalog marks chat-latest as knob-less.
    expect(reasoningEffortChoicesForModel("gpt-5-chat-latest")).toEqual([]);
  });

  it("hides effort for non-reasoning GPT families", () => {
    expect(reasoningEffortChoicesForModel("gpt-4o")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gpt-4.1-mini")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gpt-4-turbo")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gpt-3.5-turbo")).toEqual([]);
  });

  it("exposes off+levels for Claude Sonnet/Opus; hides plain haiku", () => {
    expect(reasoningEffortChoicesForModel("claude-sonnet-4-5", "anthropic")).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
    expect(reasoningEffortChoicesForModel("claude-opus-4", "anthropic")[0]).toBe("off");
    expect(reasoningEffortChoicesForModel("claude-haiku-3-5", "anthropic")).toEqual([]);
  });

  it("tolerates provider prefixes on the id", () => {
    expect(reasoningEffortChoicesForModel("openrouter/openai/gpt-6")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningEffortChoicesForModel("openrouter/anthropic/claude-sonnet-4", "anthropic")).toEqual(
      ["off", "low", "medium", "high"],
    );
  });

  it("covers DeepSeek reasoner and Gemini ≥ 2.5 / thinking", () => {
    expect(reasoningEffortChoicesForModel("deepseek-reasoner")).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortChoicesForModel("deepseek-chat")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gemini-2.5-pro")).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
    expect(reasoningEffortChoicesForModel("gemini-3-pro")).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(reasoningEffortChoicesForModel("gemini-2.0-flash")).toEqual([]);
  });

  it("covers gateway-hosted reasoning families behind vendor prefixes", () => {
    // Vendors with a restricted level set keep it (DeepSeek-V / GLM-5: high|max).
    expect(reasoningEffortChoicesForModel("radfree/DeepSeek-V4.1-Flash")).toEqual(["high", "max"]);
    expect(reasoningEffortChoicesForModel("st/deepseek-v4.1-flash")).toEqual(["high", "max"]);
    expect(reasoningEffortChoicesForModel("jdcloud/GLM-5.2")).toEqual(["high", "max"]);
    expect(reasoningEffortChoicesForModel("nvfree/z-ai/glm-5.3-flash")).toEqual(["high", "max"]);
    // kimi-k2 only toggles thinking on/off, so `off` + a single "on" level.
    expect(reasoningEffortChoicesForModel("nvfree/moonshotai/kimi-k2.6")).toEqual(["off", "high"]);
    // Full-range families.
    for (const id of [
      "st/kimi-k3",
      "jdcloud/MiniMax-M3",
      "radfree/MiMo-V2.6-Flash",
      "radfree/Qwen3.8-Flash-Next",
      "orfree/nvidia/nemotron-3-ultra-550b-a55b:free",
      "grok-4",
    ]) {
      expect(reasoningEffortChoicesForModel(id), id).toEqual(["low", "medium", "high"]);
    }
    // Non-reasoning chat variants of the same vendor stay knob-less.
    expect(reasoningEffortChoicesForModel("grok-2")).toEqual([]);
    expect(reasoningEffortChoicesForModel("glm")).toEqual([]);
  });

  it("lets a gateway model opt out of the family default", () => {
    expect(
      reasoningEffortChoicesForModel("jdcloud/GLM-5.2", "openai", {
        reasoningEffortChoices: [],
      }),
    ).toEqual([]);
  });

  it("falls back to id heuristics when the catalog has no row", () => {
    expect(reasoningEffortChoicesForModel("custom-reasoning-7b")).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
    expect(reasoningEffortChoicesForModel("mystery-model-9000")).toEqual([]);
  });

  it("lets modelCapabilities.reasoningEffortChoices override the catalog", () => {
    expect(
      reasoningEffortChoicesForModel("mystery-model-9000", undefined, {
        reasoningEffortChoices: ["low", "high"],
      }),
    ).toEqual(["low", "high"]);
    // Empty override means no effort knob (explicit disable) — even for a model
    // the catalog would otherwise give tiers.
    expect(
      reasoningEffortChoicesForModel("gpt-6", undefined, { reasoningEffortChoices: [] }),
    ).toEqual([]);
  });

  it("maps UI choice to config", () => {
    expect(reasoningEffortFromChoice("off")).toBeUndefined();
    expect(reasoningEffortFromChoice("high")).toBe("high");
    expect(reasoningEffortFromChoice("max")).toBe("max");
  });
  it("covers plain GPT and Gemini version-id heuristics", () => {
    expect(reasoningEffortChoicesForModel("gpt-4")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gpt-5")).toContain("high");
    expect(reasoningEffortChoicesForModel("gemini-2-5-flash")).toContain("off");
    expect(reasoningEffortChoicesForModel("gemini-2.0-flash")).toEqual([]);
    expect(reasoningEffortChoicesForModel("gemini-3-pro")).toContain("off");
  });

});

describe("resolveModelCapabilities without a static catalog", () => {
  it("defaults unprobed models to text-only", () => {
    expect(resolveModelCapabilities("gpt-4o").modalities).toEqual(["text"]);
    expect(resolveModelCapabilities("mystery-model-9000").modalities).toEqual(["text"]);
  });

  it("still lets a live probe win", () => {
    const caps = resolveModelCapabilities("gpt-4o", { modalities: ["text", "image"] });
    expect(caps.modalities).toEqual(["text", "image"]);
  });

  it("preserves reasoningEffortChoices from existing caps", () => {
    const caps = resolveModelCapabilities(
      "custom",
      { modalities: ["text"] },
      {
        contextWindow: 200_000,
        modalities: ["text"],
        reasoningEffortChoices: ["off", "high"],
      },
    );
    expect(caps.reasoningEffortChoices).toEqual(["off", "high"]);
  });
});
