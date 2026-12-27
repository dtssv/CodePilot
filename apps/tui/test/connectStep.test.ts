import { describe, expect, it } from "vitest";
import { firstStepFor, hasStoredKey, matchConfiguredEndpoint } from "../src/ui/connectStep.js";
import type { ProviderTemplate } from "@codepilot/core";

const tmpl = (over: Partial<ProviderTemplate>): ProviderTemplate => ({
  id: "x",
  displayName: "X",
  provider: "openai",
  ...over,
});

describe("firstStepFor", () => {
  it("routes Copilot to the device grant, never the api-key prompt", () => {
    // Copilot has no paste-able key; the wizard must ask GitHub for a token.
    expect(firstStepFor(tmpl({ provider: "copilot" }))).toEqual({
      kind: "copilot-auth",
    });
  });

  it("prefers the device grant even if the template also asks for a baseURL", () => {
    expect(firstStepFor(tmpl({ provider: "copilot", requiresBaseURL: true }))).toEqual({ kind: "copilot-auth" });
  });

  it("asks for a baseURL on custom gateways", () => {
    expect(firstStepFor(tmpl({ requiresBaseURL: true }))).toEqual({
      kind: "base-url",
    });
  });

  it("asks for a key on built-in vendors", () => {
    expect(firstStepFor(tmpl({ provider: "anthropic" }))).toEqual({
      kind: "api-key",
    });
  });
});

describe("matchConfiguredEndpoint", () => {
  it("matches a built-in vendor at its own endpoint, so it is marked configured", () => {
    const deepseek = tmpl({
      id: "deepseek",
      provider: "openai",
      baseURL: "https://api.deepseek.com/v1",
    });
    expect(
      matchConfiguredEndpoint(deepseek, {
        deepseek: {
          provider: "openai",
          baseURL: "https://api.deepseek.com/v1",
          apiKey: "sk-x",
          model: "deepseek-chat",
          models: ["deepseek-chat", "deepseek-reasoner"],
        },
      }),
    ).toEqual({
      id: "deepseek",
      provider: "openai",
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "sk-x",
      hasApiKey: false,
      model: "deepseek-chat",
      models: ["deepseek-chat", "deepseek-reasoner"],
    });
  });

  it("tolerates a trailing slash on the stored baseURL", () => {
    const openai = tmpl({
      provider: "openai",
      baseURL: "https://api.openai.com/v1",
    });
    expect(
      matchConfiguredEndpoint(openai, {
        main: {
          provider: "openai",
          baseURL: "https://api.openai.com/v1/",
          apiKey: "sk-x",
        },
      })?.id,
    ).toBe("main");
  });

  it("matches a vendor that declares no baseURL from its provider alone", () => {
    // Copilot / Gemini ship no baseURL, so the provider name is the identity.
    const copilot = tmpl({ provider: "copilot" });
    expect(
      matchConfiguredEndpoint(copilot, {
        copilot: { provider: "copilot", hasApiKey: true },
      }),
    ).toMatchObject({ id: "copilot", hasApiKey: true });
  });

  it("does not mark a vendor whose endpoint points at a custom gateway", () => {
    // An id holding a proxy is that proxy's endpoint, not the vendor's.
    const deepseek = tmpl({
      provider: "openai",
      baseURL: "https://api.deepseek.com/v1",
    });
    expect(
      matchConfiguredEndpoint(deepseek, {
        proxy: {
          provider: "openai",
          baseURL: "http://127.0.0.1:3456/v1",
          apiKey: "sk-x",
        },
      }),
    ).toBeUndefined();
    expect(
      matchConfiguredEndpoint(deepseek, {
        bare: { provider: "openai", apiKey: "sk-x" },
      }),
    ).toBeUndefined();
  });

  it("never matches a custom template — each pick adds a new endpoint", () => {
    const custom = tmpl({ provider: "openai", requiresBaseURL: true });
    expect(
      matchConfiguredEndpoint(custom, {
        "custom-openai": {
          provider: "openai",
          baseURL: "http://127.0.0.1:3456/v1",
          apiKey: "sk-x",
        },
      }),
    ).toBeUndefined();
  });

  it("ignores endpoints of a different provider", () => {
    const anthropic = tmpl({ provider: "anthropic" });
    expect(
      matchConfiguredEndpoint(anthropic, {
        o: { provider: "openai", apiKey: "sk-x" },
      }),
    ).toBeUndefined();
  });

  it("treats an absent providers map as nothing configured", () => {
    expect(matchConfiguredEndpoint(tmpl({ provider: "openai" }), undefined)).toBeUndefined();
  });
});

describe("hasStoredKey", () => {
  it("is true only when a readable token is present", () => {
    expect(hasStoredKey({ id: "a", provider: "openai", apiKey: "sk-x" })).toBe(true);
  });

  it("is false for a redacted snapshot or a blank token", () => {
    // A remote `config/get` snapshot redacts the value to `hasApiKey`.
    expect(hasStoredKey({ id: "a", provider: "copilot", hasApiKey: true })).toBe(false);
    expect(hasStoredKey({ id: "a", provider: "openai", apiKey: "  " })).toBe(false);
    expect(hasStoredKey(undefined)).toBe(false);
  });
});
