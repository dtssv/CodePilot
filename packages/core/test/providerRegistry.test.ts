// Provider construction is a declarative table lookup — unknown ids fail
// loud (never silently construct the wrong vendor), and the bedrock region
// resolver has exactly one source of truth.
import { describe, expect, it } from "vitest";
import { buildSingleProvider, bedrockRegion } from "@codepilot/providers/sessionProviders.js";

describe("declarative provider registry", () => {
  it("unknown provider ids throw an explicit error naming the registered set", () => {
    expect(() => buildSingleProvider({ provider: "anthropci" } as never)).toThrow(
      /unknown provider "anthropci"/,
    );
    try {
      buildSingleProvider({ provider: "anthropci" } as never);
    } catch (e) {
      // The error must list what IS valid — a typo should self-correct.
      expect((e as Error).message).toContain("anthropic");
      expect((e as Error).message).toContain("openai");
    }
  });

  it("every registered id constructs — the table is total over its keys", () => {
    for (const provider of ["anthropic", "openai", "azure", "copilot", "gemini"]) {
      expect(
        () => buildSingleProvider({ provider, apiKey: "test-key" } as never),
        provider,
      ).not.toThrow();
    }
  });

  it("bedrock region resolution is single-sourced: accepts runtime AND bare hosts plus env fallback", () => {
    expect(bedrockRegion("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1")).toBe("us-east-1");
    expect(bedrockRegion("https://bedrock.eu-west-2.amazonaws.com")).toBe("eu-west-2");
    expect(bedrockRegion(undefined)).toBe(process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION);
    expect(bedrockRegion("not a url")).toBe(process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION);
  });
});
