// Provider template catalog: the SelectableModel/ProviderTemplate vocabulary,
// bundled vendor templates, GitHub-catalog merge, and template listing.
// Pure data + merge logic; user-config persistence lives in
// providerUserConfig.ts, remote model probing in the catalog root.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderName } from "@codepilot/contracts/provider.js";
import type { ModelModality } from "@codepilot/contracts/modelCapabilities.js";
import { loadCatalogDocument } from "./remoteCatalog.js";

export interface SelectableModel {
  /** Stable id: `${providerId}/${model}`. */
  id: string;
  providerId: string;
  providerLabel: string;
  model: string;
  kind: "chat" | "small";
}

/** Built-in vendor template (no secrets). */
export interface ProviderTemplate {
  id: string;
  displayName: string;
  provider: ProviderName;
  baseURL?: string | undefined;
  models?: string[] | undefined;
  smallModel?: string | undefined;
  /** Default OpenAI dialect when `provider` is openai. */
  apiStyle?: "chat" | "responses" | undefined;
  /** Bedrock wire when `provider` is bedrock. */
  bedrockApi?: "openai" | "messages" | undefined;
  /** Hint shown in the settings UI. */
  description?: string | undefined;
  /**
   * When true the settings UI requires the user to supply `baseURL`
   * (custom OpenAI-compatible gateways). Built-ins hide baseURL.
   */
  requiresBaseURL?: boolean | undefined;
}

/** One model row from a provider `/models` probe (context + modalities). */
export interface RemoteModelInfo {
  id: string;
  /** Provider-reported context ceiling in tokens, when known. */
  contextWindowMax?: number | undefined;
  modalities?: ModelModality[] | undefined;
  maxOutputTokens?: number | undefined;
}

/** Desensitized preset for `config/get`. */

interface ProviderTemplatesDoc {
  version?: number | undefined;
  updatedAt?: string | undefined;
  templates?: ProviderTemplate[] | undefined;
}

/**
 * Offline seed, shipped inside the bundle. Kept equal to
 * `catalog/provider-templates.json` (enforced by test). A compiled binary has no
 * `catalog/` directory next to the module, so the on-disk read fails there and
 * this constant is what the vendor pickers actually list.
 */
export const BUNDLED_PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
  {
    id: "anthropic",
    displayName: "Anthropic",
    provider: "anthropic",
    description: "Claude Messages API",
  },
  {
    id: "openai",
    displayName: "OpenAI",
    provider: "openai",
    baseURL: "https://api.openai.com/v1",
    description: "OpenAI Chat Completions",
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    provider: "openai",
    baseURL: "https://api.deepseek.com/v1",
    description: "OpenAI-compatible",
  },
  {
    id: "tongyi",
    displayName: "通义千问",
    provider: "openai",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    description: "DashScope OpenAI-compatible",
  },
  {
    id: "moonshot",
    displayName: "Moonshot / Kimi",
    provider: "openai",
    baseURL: "https://api.moonshot.cn/v1",
    description: "OpenAI-compatible",
  },
  {
    id: "zhipu",
    displayName: "智谱 GLM",
    provider: "openai",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    description: "OpenAI-compatible",
  },
  {
    id: "siliconflow",
    displayName: "SiliconFlow",
    provider: "openai",
    baseURL: "https://api.siliconflow.cn/v1",
    description: "OpenAI-compatible aggregator",
  },
  {
    id: "ollama",
    displayName: "Ollama",
    provider: "openai",
    baseURL: "http://127.0.0.1:11434/v1",
    description: "Local OpenAI-compatible",
  },
  {
    id: "lmstudio",
    displayName: "LM Studio",
    provider: "openai",
    baseURL: "http://127.0.0.1:1234/v1",
    description: "Local OpenAI-compatible",
  },
  {
    id: "llamacpp",
    displayName: "llama.cpp",
    provider: "openai",
    baseURL: "http://127.0.0.1:8080/v1",
    description: "Local OpenAI-compatible",
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    provider: "openai",
    baseURL: "https://openrouter.ai/api/v1",
    description: "OpenAI-compatible multi-vendor gateway",
  },
  {
    id: "groq",
    displayName: "Groq",
    provider: "openai",
    baseURL: "https://api.groq.com/openai/v1",
    description: "OpenAI-compatible",
  },
  {
    id: "custom-openai",
    displayName: "Custom (OpenAI Chat Completions)",
    provider: "openai",
    apiStyle: "chat",
    models: [],
    requiresBaseURL: true,
    description: "OpenAI Chat Completions (/v1/chat/completions). Requires a baseURL; optional custom headers.",
  },
  {
    id: "custom-openai-responses",
    displayName: "Custom (OpenAI Responses)",
    provider: "openai",
    apiStyle: "responses",
    models: [],
    requiresBaseURL: true,
    description: "OpenAI Responses API (/v1/responses). Requires a baseURL; optional custom headers.",
  },
  {
    id: "custom-anthropic",
    displayName: "Custom (Anthropic Messages)",
    provider: "anthropic",
    models: [],
    requiresBaseURL: true,
    description: "Anthropic Messages (/v1/messages). Requires a baseURL; optional custom headers.",
  },
  {
    id: "custom-gemini",
    displayName: "Custom (Google Gemini)",
    provider: "gemini",
    models: [],
    requiresBaseURL: true,
    description: "Gemini generateContent (/v1beta/models/<model>:streamGenerateContent). Requires a baseURL.",
  },
  {
    id: "amazon-bedrock-openai",
    displayName: "Amazon Bedrock (OpenAI-compatible)",
    provider: "openai",
    apiStyle: "chat",
    models: [],
    requiresBaseURL: true,
    description:
      "Bedrock Chat Completions. baseURL: https://bedrock-runtime.<region>.amazonaws.com/openai/v1; API key: Bedrock API key (AWS_BEARER_TOKEN_BEDROCK).",
  },
  {
    id: "amazon-bedrock-sigv4",
    displayName: "Amazon Bedrock (SigV4)",
    provider: "bedrock",
    models: [],
    description:
      "Bedrock OpenAI-compatible endpoint signed with AWS SigV4. Uses AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY (+ session token), ~/.aws/credentials, ECS, or EC2 IMDSv2; baseURL defaults to https://bedrock-runtime.<AWS_REGION>.amazonaws.com/openai/v1.",
  },
  {
    id: "amazon-bedrock-claude",
    displayName: "Amazon Bedrock (Claude Messages)",
    provider: "bedrock",
    bedrockApi: "messages",
    models: [],
    description:
      "Native Anthropic Messages API on Bedrock (invoke-with-response-stream) with SigV4 or a Bedrock API key. Region from baseURL or AWS_REGION; model is a Bedrock Claude model id.",
  },
  {
    id: "google-vertex-openai",
    displayName: "Google Vertex AI (OpenAI-compatible)",
    provider: "openai",
    apiStyle: "chat",
    models: [],
    requiresBaseURL: true,
    description:
      "Vertex AI Chat Completions. baseURL: https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/endpoints/openai; API key: OAuth access token.",
  },
  {
    id: "google-vertex-gemini",
    displayName: "Google Vertex AI (Gemini)",
    provider: "gemini",
    models: [],
    requiresBaseURL: true,
    description:
      "Gemini on Vertex via generateContent. baseURL: https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/publishers/google/models; apiKey: OAuth access token, or omit it to use Application Default Credentials.",
  },
  {
    id: "google-vertex-claude",
    displayName: "Google Vertex AI (Claude)",
    provider: "anthropic",
    models: [],
    requiresBaseURL: true,
    description:
      "Claude on Vertex via the Anthropic Messages API. baseURL: https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/publishers/anthropic/models; apiKey: OAuth access token, or omit it to use Application Default Credentials.",
  },
  {
    id: "azure-openai",
    displayName: "Azure OpenAI",
    provider: "azure",
    models: [],
    requiresBaseURL: true,
    description: "Azure OpenAI. baseURL is the endpoint, model is the deployment name.",
  },
  {
    id: "copilot",
    displayName: "GitHub Copilot",
    provider: "copilot",
    description: "Requires GITHUB_TOKEN",
  },
  {
    id: "gemini",
    displayName: "Google Gemini",
    provider: "gemini",
    description: "Gemini generateContent API (GEMINI_API_KEY / GOOGLE_API_KEY)",
  },
];

function bundledProviderTemplates(): ProviderTemplate[] {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // Catalog JSONs are dev-time data in the composition root's `core/catalog`;
    // the package-local candidate covers any future package-bundled copy.
    for (const base of [join(here, ".."), join(here, "..", "..", "core")]) {
      try {
        const doc = JSON.parse(readFileSync(join(base, "catalog", "provider-templates.json"), "utf-8")) as ProviderTemplatesDoc;
        if (Array.isArray(doc.templates) && doc.templates.length > 0) return doc.templates;
      } catch {
        /* try the next candidate, else the embedded seed */
      }
    }
  } catch {
    /* A compiled binary has no catalog/ directory — fall through to the seed. */
  }
  return [...BUNDLED_PROVIDER_TEMPLATES];
}

/** Offline / boot fallback (bundled JSON, else the embedded seed). Prefer
 * {@link listProviderTemplates}. */
export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = bundledProviderTemplates();

function mergeTemplates(base: readonly ProviderTemplate[], overlay: ProviderTemplate[]): ProviderTemplate[] {
  const map = new Map<string, ProviderTemplate>();
  for (const t of base) map.set(t.id, t);
  for (const t of overlay) {
    if (!t?.id) continue;
    const prev = map.get(t.id);
    // Bundled custom wire-protocol templates (Chat / Responses / Anthropic /
    // Gemini) win over a stale ~/.codepilot/catalog cache that still has the
    // old two-protocol list and legacy display names.
    if (prev?.requiresBaseURL && t.requiresBaseURL && prev.id.startsWith("custom-")) {
      map.set(t.id, {
        ...t,
        ...prev,
        // Remote may still contribute a fresher description when present.
        description: prev.description ?? t.description,
      });
      continue;
    }
    map.set(t.id, t);
  }
  return [...map.values()];
}

/**
 * GitHub catalog (update daily; keep local forever on failure). `overlay` merges
 * extra templates on top of bundled+remote and wins on id clash; plugin ids are
 * namespaced `<plugin>/<id>` so collisions with built-ins don't occur.
 */
export async function listProviderTemplates(opts?: { force?: boolean | undefined; overlay?: ProviderTemplate[] | undefined }): Promise<ProviderTemplate[]> {
  const overlay = opts?.overlay ?? [];
  try {
    const { data } = await loadCatalogDocument<ProviderTemplatesDoc>("provider-templates", opts);
    const remote = Array.isArray(data.templates) ? data.templates : [];
    return mergeTemplates(mergeTemplates(PROVIDER_TEMPLATES, remote), overlay);
  } catch {
    return mergeTemplates(PROVIDER_TEMPLATES, overlay);
  }
}

/** Allocate a unique providers-map id from a template / base name. */
