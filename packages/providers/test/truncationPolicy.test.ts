import { describe, expect, it } from "vitest";
import { ModelCapabilitiesSchema } from "@codepilot/providers/schemaModels.js";
import { resolveModelCapabilities } from "@codepilot/providers/providerCatalog.js";

describe("model truncation policy capabilities", () => {
  it("accepts a typed per-turn tool-result budget policy", () => {
    const parsed = ModelCapabilitiesSchema.parse({
      contextWindow: 100_000,
      modalities: ["text"],
      truncationPolicy: {
        toolResults: { unit: "tokens", budget: 12_000, omission: "tail" },
      },
    });
    expect(parsed.truncationPolicy?.toolResults).toEqual({
      unit: "tokens",
      budget: 12_000,
      omission: "tail",
    });
  });

  it("preserves the configured policy when catalog capabilities are refreshed", () => {
    const resolved = resolveModelCapabilities("model-x", undefined, {
      contextWindow: 100_000,
      modalities: ["text"],
      truncationPolicy: {
        toolResults: { unit: "tokens", budget: 12_000, omission: "middle" },
      },
    });
    expect(resolved.truncationPolicy?.toolResults).toEqual({
      unit: "tokens",
      budget: 12_000,
      omission: "middle",
    });
  });
});
