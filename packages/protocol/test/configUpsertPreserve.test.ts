// Guided-setup upsert must never clear what the user already configured:
// keys absent from the payload inherit stored values (including keys the
// schema loader does not know), apiKey survives an empty placeholder, and a
// payload scalar echoing a template default does not overwrite a user
// customization of that same field.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handleConfigUpsertProvider } from "../src/server/handlers/config.js";
import { listProviderTemplates } from "@codepilot/core";

function testHome(): string {
  const home = process.env.CODEPILOT_HOME?.trim();
  if (!home) throw new Error("CODEPILOT_HOME must point at the test temporary directory");
  return home;
}

function configPath(): string {
  return join(testHome(), ".codepilot", "config.json");
}

function seedConfig(providers: Record<string, unknown>): void {
  const dir = join(testHome(), ".codepilot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(), JSON.stringify({ providers }, null, 2));
}

function readProviders(): Record<string, Record<string, unknown>> {
  return (JSON.parse(readFileSync(configPath(), "utf-8")) as { providers: Record<string, Record<string, unknown>> }).providers;
}

const ctx = { initialized: true, defaultCwd: process.env.CODEPILOT_HOME } as never;

describe("handleConfigUpsertProvider preservation", () => {
  it("keeps unknown keys, custom baseURL, and apiKey when the wizard posts template defaults", async () => {
    const tmpl = (await listProviderTemplates({})).find((t) => t.id === "deepseek");
    expect(tmpl?.baseURL).toBeTruthy();
    seedConfig({
      deepseek: {
        provider: "openai",
        baseURL: "https://my-gateway.internal/v1",
        apiKey: "user-secret-key",
        model: "deepseek-chat",
        customForwardCompatibleKey: "keep-me",
      },
    });

    await handleConfigUpsertProvider(ctx, {
      id: "deepseek",
      preset: {
        provider: "openai",
        baseURL: tmpl?.baseURL,
        model: "deepseek-chat",
        models: ["deepseek-chat"],
      } as never,
      setActive: false,
    });

    const stored = readProviders().deepseek;
    expect(stored.customForwardCompatibleKey).toBe("keep-me");
    expect(stored.baseURL).toBe("https://my-gateway.internal/v1");
    expect(typeof stored.apiKey).toBe("string");
    expect((stored.apiKey as string).length).toBeGreaterThan(0);
  });

  it("lets explicit non-template values win over stored ones", async () => {
    seedConfig({
      deepseek: {
        provider: "openai",
        baseURL: "https://my-gateway.internal/v1",
        apiKey: "user-secret-key",
      },
    });

    await handleConfigUpsertProvider(ctx, {
      id: "deepseek",
      preset: {
        provider: "openai",
        baseURL: "https://a-different-gateway.example.com/v1",
        model: "deepseek-chat",
      } as never,
      setActive: false,
    });

    expect(readProviders().deepseek.baseURL).toBe("https://a-different-gateway.example.com/v1");
  });
});
