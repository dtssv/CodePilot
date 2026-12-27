import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { withProviderCapabilities } from "@codepilot/providers/capabilities.js";
import { withProviderErrorTaxonomy } from "@codepilot/providers/errorTaxonomy.js";
import { FallbackProvider } from "@codepilot/providers/fallback.js";
import { GeminiProvider } from "@codepilot/providers/gemini.js";

describe("provider configuration description", () => {
  it("describes Anthropic cache/retry construction without credentials", () => {
    const provider = new AnthropicProvider({
      apiKey: "secret-key",
      baseURL: "https://gateway.example.test",
      defaultModel: "claude-main",
      smallModel: "claude-small",
      cacheTtl: "1h",
      cacheControlOnTools: false,
      headers: { "x-custom-auth": "secret-header", "x-trace": "trace-id" },
      maxRetries: 3,
    });
    const description = provider.describeConfiguration();
    expect(description).toMatchObject({
      provider: "anthropic",
      baseURL: "https://gateway.example.test",
      defaultModel: "claude-main",
      smallModel: "claude-small",
      cache: { enabled: true, controlOnTools: false, ttl: "1h" },
      retry: { maxRetries: 3 },
      headerKeys: ["x-custom-auth", "x-trace"],
    });
    expect(JSON.stringify(description)).not.toContain("secret-key");
    expect(JSON.stringify(description)).not.toContain("secret-header");
  });

  it("wrap descriptions preserve the inner adapter and composition order", () => {
    const inner = new GeminiProvider({
      apiKey: "secret",
      defaultModel: "gemini-main",
    });
    const wrapped = withProviderErrorTaxonomy(withProviderCapabilities(inner, { provider: "gemini" }));
    const description = wrapped.describeConfiguration?.();
    expect(description).toMatchObject({
      provider: "gemini",
      defaultModel: "gemini-main",
    });
    expect(description?.wrappers).toEqual(["capabilities", "error-taxonomy"]);
    expect(JSON.stringify(description)).not.toContain("secret");
  });

  it("fallback exposes the ordered chain and quota policy", () => {
    const a = new GeminiProvider({ apiKey: "a", defaultModel: "gemini-a" });
    const b = new AnthropicProvider({ apiKey: "b", defaultModel: "claude-b" });
    const fallback = new FallbackProvider([a, b], undefined, "next");
    const description = fallback.describeConfiguration();
    expect(description).toMatchObject({
      provider: "fallback",
      onQuota: "next",
    });
    const chain = description.chain as Array<{
      provider?: string;
      defaultModel?: string;
    }>;
    expect(chain.map((entry) => entry.provider)).toEqual(["gemini", "anthropic"]);
    expect(chain.map((entry) => entry.defaultModel)).toEqual(["gemini-a", "claude-b"]);
    expect(JSON.stringify(description)).not.toContain('"a"');
    expect(JSON.stringify(description)).not.toContain('"b"');
  });
});
