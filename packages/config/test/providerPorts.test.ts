import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigWithSources } from "../src/load.js";
import { listRemoteModels } from "@codepilot/providers/providerCatalog.js";
import { registerCredentialRefresher, registerProviderCatalogAuth } from "@codepilot/providers/providerPorts.js";

describe("provider runtime ports", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("config refresh delegates to the injected credential refresher", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-port-config-"));
    dirs.push(dir);
    registerCredentialRefresher(async (config) => ({
      ...config,
      model: "injected-model",
    }));

    const { config } = await loadConfigWithSources(dir);
    expect(config.model).toBe("injected-model");
  });

  it("catalog auth uses the injected provider implementation", async () => {
    let exchanged = "";
    registerProviderCatalogAuth({
      createBedrockSignedFetch: () => fetch,
      resolveVertexAccessToken: async () => "vertex-token",
      isVertexAnthropicBaseURL: () => false,
      isVertexGeminiBaseURL: () => false,
      exchangeCopilotToken: async (githubToken) => {
        exchanged = githubToken;
        return { token: "copilot-token" };
      },
      copilotBaseURL: "https://copilot.example",
      copilotHeaders: { "x-test-client": "cp" },
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://copilot.example/models");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer copilot-token");
      expect(headers.get("x-test-client")).toBe("cp");
      return new Response(JSON.stringify({ data: [{ id: "gpt-test" }] }), {
        status: 200,
      });
    });

    const models = await listRemoteModels({
      provider: "copilot",
      apiKey: "gh-token",
    });
    expect(exchanged).toBe("gh-token");
    expect(models.map((m) => m.id)).toEqual(["gpt-test"]);
  });
});
