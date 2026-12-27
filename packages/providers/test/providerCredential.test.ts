// Provider credential lifecycle: persistProviderApiKey creates or preserves a
// preset, clearProviderCredential strips only the credential — sign-out is a
// truthful no-op when nothing was stored.

import { describe, expect, it } from "vitest";
import { readUserConfigFile, upsertUserProvider, type ProviderPreset } from "@codepilot/providers/providerCatalog.js";
import { clearProviderCredential, persistProviderApiKey } from "@codepilot/providers/providerCredentials.js";

async function readPreset(id: string): Promise<Record<string, unknown> | undefined> {
  const { raw } = await readUserConfigFile();
  return (raw.providers as Record<string, Record<string, unknown>> | undefined)?.[id];
}

describe("provider credential lifecycle", () => {
  it("persistProviderApiKey creates a preset from the catalog template when absent", async () => {
    await persistProviderApiKey("copilot", "tok-1");
    const preset = await readPreset("copilot");
    expect(preset?.apiKey).toBe("tok-1");
    expect(typeof preset?.provider).toBe("string");
  });

  it("persistProviderApiKey keeps existing preset fields intact", async () => {
    await upsertUserProvider("copilot", {
      provider: "copilot",
      model: "gpt-4o-custom",
      apiKey: "old",
    } as ProviderPreset);
    await persistProviderApiKey("copilot", "tok-2");
    const preset = await readPreset("copilot");
    expect(preset?.apiKey).toBe("tok-2");
    expect(preset?.model).toBe("gpt-4o-custom");
  });

  it("clearProviderCredential strips only the credential", async () => {
    await upsertUserProvider("copilot", {
      provider: "copilot",
      model: "gpt-4o-custom",
      apiKey: "tok",
    } as ProviderPreset);
    const removed = await clearProviderCredential("copilot");
    expect(removed).toBe(true);
    const preset = await readPreset("copilot");
    expect(preset?.apiKey).toBeUndefined();
    expect(preset?.model).toBe("gpt-4o-custom");
  });

  it("clearProviderCredential is a truthful no-op without a stored credential", async () => {
    await upsertUserProvider("copilot", {
      provider: "copilot",
    } as ProviderPreset);
    expect(await clearProviderCredential("copilot")).toBe(false);
  });

  it("clearProviderCredential is a truthful no-op for unknown providers", async () => {
    expect(await clearProviderCredential("never-configured")).toBe(false);
  });

  it("credential churn preserves sibling providers and the stripped copilot preset shape", async () => {
    await upsertUserProvider("openai-main", {
      provider: "openai",
      displayName: "OpenAI main",
      apiKey: "sk-openai",
      model: "gpt-5.2",
      models: [{ id: "gpt-5.2", name: "gpt-5.2" }],
    } as ProviderPreset);
    await upsertUserProvider("copilot", {
      provider: "copilot",
      apiKey: "tok",
      model: "gpt-4.1",
      models: [{ id: "gpt-4.1", name: "gpt-4.1" }],
      modelCapabilities: {
        "gpt-4.1": { contextWindow: 128000, modalities: ["text"] },
      },
    } as ProviderPreset);

    expect(await clearProviderCredential("copilot")).toBe(true);

    const { raw } = await readUserConfigFile();
    const providers = raw.providers as Record<string, Record<string, unknown>>;
    expect(providers["openai-main"]?.apiKey).toBe("sk-openai");
    expect(providers["openai-main"]?.model).toBe("gpt-5.2");
    expect(providers.copilot?.apiKey).toBeUndefined();
    expect(providers.copilot?.model).toBe("gpt-4.1");
    expect(providers.copilot?.modelCapabilities).toEqual({
      "gpt-4.1": { contextWindow: 128000, modalities: ["text"] },
    });
  });
});
