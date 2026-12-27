import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUNDLED_PROVIDER_TEMPLATES,
  applyProviderAndModel,
  clampContextWindow,
  listSelectableModels,
  findProviderIdForFlat,
  parseModalities,
  parseRemoteModelEntry,
  redactProviderPreset,
  resolveModelCapabilities,
  resolveModelTarget,
  PROVIDER_TEMPLATES,
  templateToPreset,
  nextProviderId,
  listProviderTemplates,
} from "@codepilot/providers/providerCatalog.js";
import type { ResolvedCodepilotConfig } from "../src/config.js";

describe("listSelectableModels", () => {
  it("lists models across named providers", () => {
    const cfg: ResolvedCodepilotConfig = {
      provider: "openai",
      model: "deepseek-chat",
      providers: {
        deepseek: {
          provider: "openai",
          displayName: "DeepSeek",
          baseURL: "https://api.deepseek.com/v1",
          model: "deepseek-chat",
          models: ["deepseek-chat", "deepseek-reasoner"],
        },
        tongyi: {
          provider: "openai",
          displayName: "通义",
          baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          models: ["qwen-plus", "qwen-turbo"],
        },
      },
    };
    const rows = listSelectableModels(cfg);
    expect(rows.some((r) => r.id === "deepseek/deepseek-reasoner")).toBe(true);
    expect(rows.some((r) => r.id === "tongyi/qwen-plus")).toBe(true);
    expect(findProviderIdForFlat(cfg)).toBe("deepseek");
  });

  it("lists valid virtual models under the provider hosting their default route", () => {
    const cfg: ResolvedCodepilotConfig = {
      provider: "openai",
      model: "deepseek-chat",
      providers: {
        deepseek: {
          provider: "openai",
          displayName: "DeepSeek",
          baseURL: "https://api.deepseek.com/v1",
          models: ["deepseek-chat", "deepseek-reasoner"],
        },
        tongyi: {
          provider: "openai",
          displayName: "Tongyi",
          baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          models: ["qwen-plus"],
        },
      },
      virtualModels: {
        auto: {
          levels: { default: "deepseek-chat", low: "deepseek-reasoner" },
        },
      },
    } as unknown as ResolvedCodepilotConfig;
    const rows = listSelectableModels(cfg);
    const virt = rows.find((r) => r.model === "virtual/auto");
    expect(virt).toBeDefined();
    expect(virt!.providerId).toBe("deepseek");
    expect(virt!.kind).toBe("chat");
    expect(virt!.id).toBe("deepseek/virtual/auto");
  });

  it("falls back to the active provider when no preset hosts the route, and skips invalid definitions", () => {
    const cfg = {
      model: "gpt-x",
      virtualModels: {
        unrouted: { levels: { default: "nowhere-known" } },
        broken: { levels: { low: "x" } },
        chain: { levels: { default: "virtual/unrouted" } },
      },
    } as unknown as ResolvedCodepilotConfig;
    const rows = listSelectableModels(cfg);
    expect(rows.find((r) => r.model === "virtual/unrouted")).toBeDefined();
    // Partial mapping without a default and virtual-chain routes are invalid —
    // they must not become selectable rows the user can only fail to pick.
    expect(rows.find((r) => r.model === "virtual/broken")).toBeUndefined();
    expect(rows.find((r) => r.model === "virtual/chain")).toBeUndefined();
  });
});

describe("listProviderTemplates overlay (plugin templates)", () => {
  it("merges overlay templates on top of the bundled set", async () => {
    const overlay = [
      {
        id: "acme/gw",
        displayName: "Acme Gateway",
        provider: "openai" as const,
        baseURL: "https://acme.example/v1",
        models: ["acme-large"],
      },
    ];
    const templates = await listProviderTemplates({ overlay });
    // The overlay template is present alongside the built-ins.
    expect(templates.some((t) => t.id === "acme/gw")).toBe(true);
    for (const base of PROVIDER_TEMPLATES) {
      expect(templates.some((t) => t.id === base.id)).toBe(true);
    }
  });

  it("an overlay id wins on clash with a built-in", async () => {
    const first = PROVIDER_TEMPLATES[0];
    if (!first) return; // no bundled templates → nothing to clash with
    const templates = await listProviderTemplates({
      overlay: [{ ...first, displayName: "OVERRIDDEN" }],
    });
    const row = templates.find((t) => t.id === first.id);
    expect(row?.displayName).toBe("OVERRIDDEN");
  });
});

describe("applyProviderAndModel", () => {
  it("switches baseURL when selecting another provider", () => {
    const cfg: ResolvedCodepilotConfig = {
      provider: "openai",
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "sk-a",
      model: "deepseek-chat",
      providers: {
        deepseek: {
          provider: "openai",
          baseURL: "https://api.deepseek.com/v1",
          apiKey: "sk-a",
          model: "deepseek-chat",
        },
        tongyi: {
          provider: "openai",
          baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          apiKey: "sk-b",
          model: "qwen-plus",
          models: ["qwen-plus"],
        },
      },
    };
    const next = applyProviderAndModel(cfg, "tongyi", "qwen-plus");
    expect(next.config.baseURL).toContain("dashscope");
    expect(next.config.apiKey).toBe("sk-b");
    expect(next.model).toBe("qwen-plus");
    expect(next.providerId).toBe("tongyi");
  });

  it("applies user-capped contextWindow and maxTokens from modelCapabilities", () => {
    const cfg: ResolvedCodepilotConfig = {
      provider: "openai",
      baseURL: "https://api.example.com/v1",
      model: "big-model",
      providers: {
        custom: {
          provider: "openai",
          baseURL: "https://api.example.com/v1",
          model: "big-model",
          models: ["big-model"],
          modelCapabilities: {
            "big-model": {
              contextWindowMax: 256_000,
              contextWindow: 200_000,
              modalities: ["text", "image"],
              maxOutputTokens: 32_000,
            },
          },
        },
      },
    };
    const next = applyProviderAndModel(cfg, "custom", "big-model");
    expect(next.config.contextWindow).toBe(200_000);
    expect(next.config.maxTokens).toBe(32_000);
  });

  it("drops a peer model's injected contextWindow when the new model has no caps", () => {
    const cfg: ResolvedCodepilotConfig = {
      provider: "openai",
      baseURL: "https://api.example.com/v1",
      model: "big-model",
      contextWindow: 1_000_000,
      providers: {
        custom: {
          provider: "openai",
          baseURL: "https://api.example.com/v1",
          model: "big-model",
          models: ["big-model", "tiny-model"],
          modelCapabilities: {
            "big-model": {
              contextWindowMax: 1_000_000,
              contextWindow: 1_000_000,
              modalities: ["text"],
            },
          },
        },
      },
    };
    const next = applyProviderAndModel(cfg, "custom", "tiny-model");
    expect(next.model).toBe("tiny-model");
    expect(next.config.contextWindow).toBeUndefined();
  });
});

describe("model capabilities from /models", () => {
  it("parses OpenRouter-style context_length and modalities", () => {
    const info = parseRemoteModelEntry({
      id: "vendor/model-256k",
      context_length: 262_144,
      architecture: { modality: "text+image" },
    });
    expect(info).toEqual({
      id: "vendor/model-256k",
      contextWindowMax: 262_144,
      modalities: ["text", "image"],
    });
  });

  it("clamps user context to provider max", () => {
    expect(clampContextWindow(300_000, 256_000)).toBe(256_000);
    expect(clampContextWindow(200_000, 256_000)).toBe(200_000);
    const caps = resolveModelCapabilities(
      "x",
      { contextWindowMax: 256_000, modalities: ["text"] },
      {
        contextWindowMax: 256_000,
        contextWindow: 300_000,
        modalities: ["text"],
      },
    );
    expect(caps.contextWindow).toBe(256_000);
    expect(caps.contextWindowMax).toBe(256_000);
  });

  it("keeps a lowered user budget when remote max is unchanged", () => {
    const caps = resolveModelCapabilities(
      "x",
      { contextWindowMax: 256_000 },
      {
        contextWindowMax: 256_000,
        contextWindow: 200_000,
        modalities: ["text", "audio"],
      },
    );
    expect(caps.contextWindow).toBe(200_000);
    expect(caps.modalities).toEqual(["text", "audio"]);
  });

  it("leaves the window unknown when /models omits limits", () => {
    const caps = resolveModelCapabilities("deepseek-v4.1-flash");
    expect(caps.contextWindowMax).toBeUndefined();
    expect(caps.contextWindow).toBeUndefined();
    expect(caps.maxOutputTokens).toBe(32_000);
    expect(caps.modalities).toEqual(["text"]);
  });

  it("uses provider max when /models reports it", () => {
    const caps = resolveModelCapabilities("x", {
      contextWindowMax: 1_000_000,
      modalities: ["text", "image"],
      maxOutputTokens: 64_000,
    });
    expect(caps.contextWindowMax).toBe(1_000_000);
    expect(caps.contextWindow).toBe(1_000_000);
    expect(caps.maxOutputTokens).toBe(64_000);
    expect(caps.modalities).toEqual(["text", "image"]);
  });

  it("parses modality strings", () => {
    expect(parseModalities("text+image+audio")).toEqual(["text", "image", "audio"]);
  });
});

describe("templates", () => {
  it("keeps the bundled seed equal to catalog/provider-templates.json", () => {
    // The JSON ships to GitHub; the TS constant is what a compiled binary lists
    // (it has no catalog/ directory). Drift would give offline users other vendors.
    const here = dirname(fileURLToPath(import.meta.url));
    const onDisk = JSON.parse(readFileSync(join(here, "..", "..", "core", "catalog", "provider-templates.json"), "utf-8")) as { templates: unknown[] };
    expect(onDisk.templates).toEqual([...BUNDLED_PROVIDER_TEMPLATES]);
  });

  it("ships no hardcoded model catalog in provider templates", () => {
    // Model ids come from each vendor's live list endpoint; templates only
    // carry endpoints/descriptions so they cannot go stale.
    for (const template of PROVIDER_TEMPLATES) {
      expect(template.models ?? []).toEqual([]);
    }
  });

  it("includes common vendors", () => {
    const ids = PROVIDER_TEMPLATES.map((t) => t.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "anthropic",
        "openai",
        "deepseek",
        "tongyi",
        "moonshot",
        "zhipu",
        "ollama",
        "lmstudio",
        "llamacpp",
        "custom-openai",
        "custom-anthropic",
      ]),
    );
    const preset = templateToPreset(PROVIDER_TEMPLATES.find((t) => t.id === "deepseek")!);
    expect(preset.provider).toBe("openai");
    expect(preset.baseURL).toContain("deepseek");
    const anthropicCustom = PROVIDER_TEMPLATES.find((t) => t.id === "custom-anthropic")!;
    expect(anthropicCustom.provider).toBe("anthropic");
    expect(anthropicCustom.requiresBaseURL).toBe(true);

    const bedrock = PROVIDER_TEMPLATES.find((t) => t.id === "amazon-bedrock-openai")!;
    expect(bedrock.provider).toBe("openai");
    expect(bedrock.requiresBaseURL).toBe(true);
    expect(bedrock.description).toContain("bedrock-runtime");
    const vertex = PROVIDER_TEMPLATES.find((t) => t.id === "google-vertex-openai")!;
    expect(vertex.provider).toBe("openai");
    expect(vertex.requiresBaseURL).toBe(true);
    expect(vertex.description).toContain("aiplatform.googleapis.com");
  });

  it("allocates unique endpoint ids for multiple keys", () => {
    expect(nextProviderId("deepseek", [])).toBe("deepseek");
    expect(nextProviderId("deepseek", ["deepseek"])).toBe("deepseek-2");
    expect(nextProviderId("deepseek", ["deepseek", "deepseek-2"])).toBe("deepseek-3");
  });

  it("redacts api keys", () => {
    const r = redactProviderPreset({
      provider: "openai",
      apiKey: "sk-abcdefghijklmnop",
      model: "x",
    });
    expect(r.hasApiKey).toBe(true);
    expect(r.apiKeyHint).toBe("mnop");
    expect(r).not.toHaveProperty("apiKey");
  });
});

describe("resolveModelTarget", () => {
  const cfg: ResolvedCodepilotConfig = {
    provider: "openai",
    model: "deepseek-chat",
    providers: {
      deepseek: {
        provider: "openai",
        baseURL: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        models: ["deepseek-chat", "deepseek-reasoner"],
      },
      siliconflow: {
        provider: "openai",
        baseURL: "https://api.siliconflow.cn/v1",
        models: ["deepseek-ai/DeepSeek-V3"],
      },
    },
  };

  it("resolves selectable id", () => {
    expect(resolveModelTarget(cfg, "deepseek/deepseek-reasoner")).toEqual({
      model: "deepseek-reasoner",
      providerId: "deepseek",
    });
  });

  it("keeps slash inside model when provider id matches longest prefix", () => {
    expect(resolveModelTarget(cfg, "siliconflow/deepseek-ai/DeepSeek-V3")).toEqual({
      model: "deepseek-ai/DeepSeek-V3",
      providerId: "siliconflow",
    });
  });

  it("falls back to bare model name", () => {
    expect(resolveModelTarget(cfg, "gpt-4o")).toEqual({ model: "gpt-4o" });
  });

  it("attributes a model listed by a provider preset when flat provider fields are unset", () => {
    const presetOnly = {
      activeProvider: "local",
      model: "vision-one",
      providers: { local: { provider: "openai", baseURL: "http://127.0.0.1:1/v1", model: "vision-one", models: ["vision-one"] } },
    } as ResolvedCodepilotConfig;
    expect(resolveModelTarget(presetOnly, "vision-one")).toEqual({ model: "vision-one", providerId: "local" });
  });

  it("resolves the flat config.model with alias and provider attribution", async () => {
    const { resolveDefaultModel } = await import("@codepilot/providers/providerCatalog.js");
    const flat = resolveDefaultModel({
      model: "gpt-5",
      provider: "openai",
    } as never);
    expect(flat?.model).toBe("gpt-5");
    const aliased = resolveDefaultModel({
      model: "fast",
      provider: "openai",
      models: { aliases: { fast: "gpt-5-mini" } },
    } as never);
    expect(aliased?.model).toBe("gpt-5-mini");
  });

  it("parseModalities accepts array and object wire shapes", () => {
    expect(parseModalities(["text", "image"])).toEqual(["text", "image"]);
    expect(
      parseModalities({
        input_text: true,
        input_image: true,
        input_audio: true,
      }),
    ).toEqual(expect.arrayContaining(["text", "image", "audio"]));
    expect(parseModalities(42)).toBeUndefined();
  });
});
