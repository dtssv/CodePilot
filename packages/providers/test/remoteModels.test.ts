// Dynamic model listing for cloud providers (no hardcoded model catalog).

import { afterEach, describe, expect, it, vi } from "vitest";

import { listRemoteModels } from "@codepilot/providers/providerCatalog.js";
import "@codepilot/providers/sessionProviders.js";
import { resetAwsCredentialCache } from "../src/awsSigV4.js";
import { resetVertexTokenCache } from "../src/vertexAuth.js";

describe("cloud model listing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetAwsCredentialCache();
    resetVertexTokenCache();
  });

  it("lists Bedrock foundation models through the signed control plane", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    vi.stubEnv("AWS_REGION", "us-east-1");
    let url = "";
    let headers: Headers | undefined;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      headers = new Headers(init.headers);
      return new Response(
        JSON.stringify({
          modelSummaries: [
            {
              modelId: "us.anthropic.claude-sonnet-4-6",
              outputModalities: ["TEXT"],
            },
            {
              modelId: "amazon.titan-embed-text-v2:0",
              outputModalities: ["EMBEDDING"],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const models = await listRemoteModels({ provider: "bedrock" });
    expect(url).toBe("https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT");
    expect(headers?.get("authorization")).toContain("/us-east-1/bedrock/aws4_request");
    expect(models.map((m) => m.id)).toEqual(["us.anthropic.claude-sonnet-4-6"]);
  });

  it("uses a Bedrock API key against the runtime model list when present", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1");
    let url = "";
    let auth = "";
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      auth = new Headers(init.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ data: [{ id: "anthropic.claude-sonnet-4-6" }] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const models = await listRemoteModels({
      provider: "bedrock",
      apiKey: "bedrock-key",
    });
    expect(url).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1/models");
    expect(auth).toBe("Bearer bedrock-key");
    expect(models.map((m) => m.id)).toEqual(["anthropic.claude-sonnet-4-6"]);
  });

  it("lists Copilot models with the exchanged Copilot token", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      calls.push(input);
      const auth = new Headers(init.headers).get("authorization");
      if (input.includes("copilot_internal")) {
        expect(auth).toBe("token gh-token");
        return new Response(JSON.stringify({ token: "cop-token", expires_at: 2_000_000_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      expect(auth).toBe("Bearer cop-token");
      return new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "gpt-4o" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const models = await listRemoteModels({
      provider: "copilot",
      apiKey: "gh-token",
    });
    expect(calls).toHaveLength(2);
    expect(models.map((m) => m.id)).toEqual(["gpt-4.1", "gpt-4o"]);
  });

  it("lists Vertex publisher models with an OAuth token", async () => {
    vi.stubEnv("GOOGLE_VERTEX_ACCESS_TOKEN", "tok-1");
    const base = "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/anthropic/models";
    let url = "";
    let auth = "";
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      auth = new Headers(init.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          publisherModels: [{ name: "publishers/anthropic/models/claude-sonnet-4-6" }, { name: "publishers/anthropic/models/claude-opus-4-6" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const models = await listRemoteModels({
      provider: "anthropic",
      baseURL: base,
    });
    expect(url).toBe(`${base}?pageSize=200`);
    expect(auth).toBe("Bearer tok-1");
    expect(models.map((m) => m.id)).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);
  });

  it("lists Vertex Gemini publisher models", async () => {
    vi.stubEnv("GOOGLE_VERTEX_ACCESS_TOKEN", "tok-2");
    const base = "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models";
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "publishers/google/models/gemini-2.5-pro" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const models = await listRemoteModels({
      provider: "gemini",
      baseURL: base,
    });
    expect(models.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);
  });
});
