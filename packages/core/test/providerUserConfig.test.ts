import { describe, expect, it } from "vitest";
import { normalizeProviderPreset, templateToPreset } from "@codepilot/providers/providerUserConfig.js";

describe("provider user config", () => {
  it("clamps effective context budgets and guarantees text modality", () => {
    const normalized = normalizeProviderPreset({
      provider: "openai",
      modelCapabilities: {
        "model-x": {
          contextWindow: 200_000,
          contextWindowMax: 128_000,
          modalities: [],
        },
      },
    });
    expect(normalized.modelCapabilities?.["model-x"]).toMatchObject({
      contextWindow: 128_000,
      modalities: ["text"],
    });
  });

  it("converts a template into a preset without sharing the models array", () => {
    const template = {
      id: "acme",
      displayName: "Acme",
      provider: "openai" as const,
      baseURL: "https://acme.example/v1",
      models: ["one", "two"],
      smallModel: "one",
      apiStyle: "responses" as const,
    };
    const preset = templateToPreset(template);
    expect(preset).toMatchObject({
      provider: "openai",
      displayName: "Acme",
      baseURL: "https://acme.example/v1",
      model: "one",
      smallModel: "one",
      models: ["one", "two"],
      apiStyle: "responses",
    });
    expect(preset.models).not.toBe(template.models);
  });
});
