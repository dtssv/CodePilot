// Provider catalog: vendor templates (GitHub JSON + daily cache), selectable
// model listing, user-config persistence, and apiKey redaction for clients.

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { bedrockRegion } from "./sessionProviders.js";
import type { ProviderName } from "@codepilot/contracts/provider.js";
import { providerCatalogAuth } from "./providerPorts.js";
import { type ModelCapabilities, type ModelModality } from "./schemaModels.js";
import { DEFAULT_MODEL_MAX_OUTPUT_TOKENS } from "@codepilot/contracts/modelCapabilities.js";
import { resolveModelAlias, useProvider, type ProviderSwitchedConfig } from "./activeProvider.js";
import { findProviderIdForFlat, resolveConfiguredModelCapabilities } from "./activeProvider.js";
import type { RemoteModelInfo, SelectableModel } from "./providerTemplates.js";
import { listLocalRuntimeModels } from "./localDiscovery.js";
import { validateVirtualModel, VIRTUAL_MODEL_PREFIX, type VirtualModelDef } from "./virtualModels.js";

export { findProviderIdForFlat, resolveConfiguredModelCapabilities };

/** One row in the cross-provider model picker. */
export function nextProviderId(base: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const root = base.trim() || "endpoint";
  if (!taken.has(root)) return root;
  let i = 2;
  while (taken.has(`${root}-${i}`)) i++;
  return `${root}-${i}`;
}

const SYNTHETIC_ACTIVE_ID = "_active";

/**
 * Pick a concrete chat model when the caller did not pass one. Prefer flat
 * `config.model`, then `activeProvider`'s preset, then the first selectable
 * chat model from `providers`. Never invent a vendor default.
 */
export function resolveDefaultModel(config: CodepilotConfig | ProviderSwitchedConfig): { model: string; providerId?: string | undefined } | undefined {
  const extended = config as ProviderSwitchedConfig;
  if (config.model) {
    return {
      model: resolveModelAlias(extended) ?? config.model,
      providerId: findProviderIdForFlat(extended),
    };
  }
  const activeId =
    typeof (extended as { activeProvider?: string | undefined }).activeProvider === "string"
      ? (extended as { activeProvider?: string | undefined }).activeProvider
      : undefined;
  if (activeId && extended.providers?.[activeId]) {
    const preset = extended.providers[activeId]!;
    const model = preset.model ?? preset.models?.[0];
    if (model) return { model, providerId: activeId };
  }
  const chat = listSelectableModels(config).filter((m) => m.kind === "chat");
  if (chat[0]) return { model: chat[0].model, providerId: chat[0].providerId };
  return undefined;
}

/** List every (providerId, model) pair the UI/CLI can switch to. */
import { clampContextWindow } from "./providerRedact.js";
export {
  redactApiKey,
  redactProviderPreset,
  clampContextWindow,
} from "./providerRedact.js";
export {
  BUNDLED_PROVIDER_TEMPLATES,
  PROVIDER_TEMPLATES,
  listProviderTemplates,
} from "./providerTemplates.js";
export type {
  ProviderTemplate,
  RemoteModelInfo,
  SelectableModel,
} from "./providerTemplates.js";
export {
  deleteUserProvider,
  normalizeProviderPreset,
  readUserConfigFile,
  setUserActiveEndpoint,
  templateToPreset,
  upsertUserProvider,
  writeUserConfigFile,
} from "./providerUserConfig.js";
export {
  discoverLocalRuntimes,
  persistDiscoveredLocalRuntimes,
} from "./localDiscovery.js";
export type { UserConfigFile } from "./providerUserConfig.js";

export type { RedactedProviderPreset } from "./providerRedact.js";

export function listSelectableModels(config: CodepilotConfig | ProviderSwitchedConfig): SelectableModel[] {
  const extended = config as ProviderSwitchedConfig;
  const out: SelectableModel[] = [];
  const seen = new Set<string>();

  const push = (providerId: string, providerLabel: string, model: string, kind: "chat" | "small" = "chat"): void => {
    const id = `${providerId}/${model}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, providerId, providerLabel, model, kind });
  };

  const providers = extended.providers ?? {};
  for (const [id, preset] of Object.entries(providers)) {
    const label = preset.displayName ?? id;
    const models = new Set<string>();
    for (const m of preset.models ?? []) models.add(m);
    if (preset.model) models.add(preset.model);
    if (preset.smallModel) models.add(preset.smallModel);
    if (models.size === 0 && preset.model) models.add(preset.model);
    for (const m of models) {
      const kind = preset.smallModel && m === preset.smallModel && m !== preset.model ? "small" : "chat";
      push(id, label, m, kind);
    }
  }

  // Flat top-level config as a synthetic preset when it isn't already covered.
  if (config.model) {
    const flatId = findProviderIdForFlat(extended) ?? SYNTHETIC_ACTIVE_ID;
    const label = flatId === SYNTHETIC_ACTIVE_ID ? "Active" : (providers[flatId]?.displayName ?? flatId);
    push(flatId, label, config.model, "chat");
  }
  if (config.smallModel && config.smallModel !== config.model) {
    const flatId = findProviderIdForFlat(extended) ?? SYNTHETIC_ACTIVE_ID;
    const label = flatId === SYNTHETIC_ACTIVE_ID ? "Active" : (providers[flatId]?.displayName ?? flatId);
    push(flatId, label, config.smallModel, "small");
  }

  // Aliases as selectable chat models under the active provider.
  const aliases = extended.models?.aliases ?? {};
  const activeId = findProviderIdForFlat(extended) ?? SYNTHETIC_ACTIVE_ID;
  const activeLabel = activeId === SYNTHETIC_ACTIVE_ID ? "Active" : (providers[activeId]?.displayName ?? activeId);
  for (const [alias, target] of Object.entries(aliases)) {
    push(activeId, activeLabel, alias, "chat");
    push(activeId, activeLabel, target, "chat");
  }

  // Virtual models list under the provider hosting their default route — the
  // same-provider routing contract makes it owner of every dispatch target.
  // Invalid definitions never become rows the picker can only fail to select.
  const virtuals = (config as { virtualModels?: Record<string, VirtualModelDef> | undefined }).virtualModels ?? {};
  for (const [name, def] of Object.entries(virtuals)) {
    if (validateVirtualModel(name, def) !== null) continue;
    let hostId: string | undefined;
    for (const [pid, preset] of Object.entries(providers)) {
      if (def.levels.default && new Set([preset.model, ...(preset.models ?? [])]).has(def.levels.default)) {
        hostId = pid;
        break;
      }
    }
    push(hostId ?? activeId, hostId ? (providers[hostId]?.displayName ?? hostId) : activeLabel, `${VIRTUAL_MODEL_PREFIX}${name}`, "chat");
  }

  return out;
}

const ALL_MODALITIES: readonly ModelModality[] = ["text", "image", "audio", "video"];

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

function nestedNumber(obj: Record<string, unknown>, ...path: string[]): number | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return asPositiveInt(cur);
}

/** Normalize modality tokens from vendor-specific `/models` payloads. */
export function parseModalities(raw: unknown): ModelModality[] | undefined {
  const found = new Set<ModelModality>();
  const add = (token: string): void => {
    const t = token.toLowerCase().trim();
    if (!t) return;
    if (t === "text" || t === "language" || t.includes("text")) found.add("text");
    if (t === "image" || t === "vision" || t.includes("image") || t.includes("vision")) {
      found.add("image");
    }
    if (t === "audio" || t === "speech" || t.includes("audio") || t.includes("speech")) {
      found.add("audio");
    }
    if (t === "video" || t.includes("video")) found.add("video");
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") add(item);
    }
  } else if (typeof raw === "string") {
    for (const part of raw.split(/[+|,/\s->]+/)) add(part);
  } else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (o.input_text || o.text) found.add("text");
    if (o.input_image || o.vision || o.image) found.add("image");
    if (o.input_audio || o.audio) found.add("audio");
    if (o.input_video || o.video) found.add("video");
  }
  if (found.size === 0) return undefined;
  if (!found.has("text")) found.add("text");
  return ALL_MODALITIES.filter((m) => found.has(m));
}

/** Parse one `/models` data entry into RemoteModelInfo. */
export function parseRemoteModelEntry(raw: Record<string, unknown>): RemoteModelInfo | undefined {
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  if (!id) return undefined;

  const contextWindowMax =
    asPositiveInt(raw.context_length) ??
    asPositiveInt(raw.context_window) ??
    asPositiveInt(raw.max_model_len) ??
    asPositiveInt(raw.max_context_length) ??
    nestedNumber(raw, "architecture", "context_length") ??
    nestedNumber(raw, "limits", "context_window") ??
    nestedNumber(raw, "limits", "max_context_tokens") ??
    nestedNumber(raw, "meta", "context_length") ??
    // Anthropic-style / some gateways
    asPositiveInt(raw.max_input_tokens) ??
    undefined;

  const maxOutputTokens =
    asPositiveInt(raw.max_output_tokens) ?? asPositiveInt(raw.max_completion_tokens) ?? nestedNumber(raw, "limits", "max_output_tokens") ?? undefined;

  const modalities =
    parseModalities(raw.modalities) ??
    parseModalities(raw.supported_modalities) ??
    parseModalities(raw.input_modalities) ??
    parseModalities((raw.architecture as Record<string, unknown> | undefined)?.modality) ??
    parseModalities((raw.architecture as Record<string, unknown> | undefined)?.input_modalities) ??
    parseModalities((raw.capabilities as Record<string, unknown> | undefined)?.modalities) ??
    (() => {
      const caps = raw.capabilities;
      if (caps && typeof caps === "object") {
        const c = caps as Record<string, unknown>;
        if (c.vision === true || c.image === true) return ["text", "image"] as ModelModality[];
      }
      return undefined;
    })();

  return {
    id,
    ...(contextWindowMax !== undefined ? { contextWindowMax } : {}),
    ...(modalities ? { modalities } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

/**
 * Build effective model capabilities from `/models` (and optional prior edits).
 * Provider max is only set when the gateway reports it — we do not invent one
 * from a local model table. When neither source states a window, it stays unset.
 */
export function resolveModelCapabilities(
  _modelId: string,
  remote?: Pick<RemoteModelInfo, "contextWindowMax" | "modalities" | "maxOutputTokens">,
  existing?: ModelCapabilities,
): ModelCapabilities {
  const max = remote?.contextWindowMax ?? existing?.contextWindowMax;
  let contextWindow = existing?.contextWindow;
  if (max !== undefined) {
    // First-time with a reported max: start at the provider ceiling.
    if (existing?.contextWindow === undefined && remote?.contextWindowMax !== undefined) {
      contextWindow = max;
    } else if (contextWindow !== undefined) {
      contextWindow = clampContextWindow(contextWindow, max);
    }
  }
  // Modalities: prior user edit → live `/models` probe → text-only default.
  // No static vendor catalog — new models/providers need not edit core.
  const modalities: ModelModality[] = existing?.modalities?.length ? existing.modalities : remote?.modalities?.length ? remote.modalities : ["text"];
  const normalized = modalities.includes("text") ? modalities : (["text", ...modalities] as ModelModality[]);
  const maxOutputTokens = remote?.maxOutputTokens ?? existing?.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS;
  return {
    ...(max !== undefined ? { contextWindowMax: max } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    modalities: normalized,
    maxOutputTokens,
    ...(existing?.reasoningEffortChoices?.length ? { reasoningEffortChoices: existing.reasoningEffortChoices } : {}),
    ...(existing?.reasoningReplay ? { reasoningReplay: existing.reasoningReplay } : {}),
    ...(existing?.truncationPolicy ? { truncationPolicy: existing.truncationPolicy } : {}),
    ...(existing?.retryBudget ? { retryBudget: existing.retryBudget } : {}),
    ...(existing?.autoCompactScope ? { autoCompactScope: existing.autoCompactScope } : {}),
    ...(existing?.instructionsRef ? { instructionsRef: existing.instructionsRef } : {}),
  };
}

/** True when `window` equals some entry in any provider's modelCapabilities. */
function contextWindowMirroredInCaps(cfg: ProviderSwitchedConfig, window: number | undefined): boolean {
  if (typeof window !== "number") return false;
  for (const preset of Object.values(cfg.providers ?? {})) {
    for (const caps of Object.values(preset.modelCapabilities ?? {})) {
      if (caps.contextWindow === window) return true;
    }
  }
  return false;
}

/** Apply a named provider + model onto a config copy. */
export function applyProviderAndModel(
  config: CodepilotConfig,
  providerId: string | undefined,
  model: string,
): { config: CodepilotConfig; providerId?: string | undefined; model: string } {
  let next = { ...config };
  let resolvedProviderId = providerId;
  if (providerId && providerId !== SYNTHETIC_ACTIVE_ID) {
    next = useProvider(next, providerId);
  } else if (!providerId) {
    resolvedProviderId = findProviderIdForFlat(next as ProviderSwitchedConfig);
  }
  const withModel = { ...next, model };
  const resolved = resolveModelAlias(withModel) ?? model;
  const extended = withModel as ProviderSwitchedConfig;
  const caps = (resolvedProviderId && extended.providers?.[resolvedProviderId]?.modelCapabilities?.[resolved]) || undefined;
  const out: CodepilotConfig = { ...withModel, model: resolved };
  if (caps) {
    if (caps.contextWindow !== undefined) out.contextWindow = caps.contextWindow;
    else if (contextWindowMirroredInCaps(extended, config.contextWindow)) delete out.contextWindow;
    if (caps.maxOutputTokens !== undefined) {
      out.maxTokens = caps.maxOutputTokens;
    }
  } else if (contextWindowMirroredInCaps(extended, config.contextWindow)) {
    // Previous selection wrote another model's caps onto this config object.
    // Drop that peer window so gauges/compaction don't keep a stale budget;
    // keep a user/global contextWindow that isn't mirrored in any capability.
    delete out.contextWindow;
  }
  return {
    config: out,
    providerId: resolvedProviderId,
    model: resolved,
  };
}

function modelIdFromPublisher(name: string): string | undefined {
  const idx = name.lastIndexOf("/models/");
  return idx >= 0 ? name.slice(idx + "/models/".length) : undefined;
}

/** Vertex publisher models (Anthropic or Google) via the regional Model
 * Garden API. Listing is dynamic; no model ids are bundled. */
async function listVertexPublisherModels(baseURL: string, apiKey?: string): Promise<RemoteModelInfo[]> {
  const token = await providerCatalogAuth().resolveVertexAccessToken(apiKey);
  const url = `${baseURL}${baseURL.includes("?") ? "&" : "?"}pageSize=200`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Vertex models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
  }
  const body = (await res.json()) as {
    publisherModels?: Array<{ name?: string | undefined }> | undefined;
    models?: Array<{ name?: string | undefined }> | undefined;
  };
  const rows = body.publisherModels ?? body.models ?? [];
  return rows
    .map((row) => (row.name ? modelIdFromPublisher(row.name) : undefined))
    .filter((id): id is string => !!id)
    .map((id) => ({ id }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Bedrock foundation models via the control-plane ListFoundationModels API
 * (SigV4). Bedrock's API-key runtime does not cover management calls. */
async function listBedrockModels(baseURL?: string, apiKey?: string): Promise<RemoteModelInfo[]> {
  const region = bedrockRegion(baseURL);
  const runtimeBase = baseURL ?? (region ? `https://bedrock-runtime.${region}.amazonaws.com/openai/v1` : undefined);
  // If the caller supplied a Bedrock API key, try the runtime's
  // OpenAI-compatible `/models` first; otherwise use the signed control plane.
  if (apiKey && runtimeBase) {
    try {
      const res = await fetch(`${runtimeBase.replace(/\/+$/, "")}/models`, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
        },
      });
      if (res.ok) {
        const body = (await res.json()) as {
          data?: Array<Record<string, unknown>> | undefined;
        };
        if (body.data?.length) {
          return body.data
            .map((m) => parseRemoteModelEntry(m))
            .filter((m): m is RemoteModelInfo => !!m)
            .sort((a, b) => a.id.localeCompare(b.id));
        }
      }
    } catch {
      /* fall through to the control plane */
    }
  }
  if (!region) throw new Error("Bedrock: set baseURL or AWS_REGION to list models");
  const signedFetch = providerCatalogAuth().createBedrockSignedFetch({
    region,
    service: "bedrock",
  });
  const res = await signedFetch(`https://bedrock.${region}.amazonaws.com/foundation-models?byOutputModality=TEXT`, { headers: { accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`Bedrock models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
  }
  const body = (await res.json()) as {
    modelSummaries?:
      | Array<{
          modelId?: string | undefined;
          outputModalities?: string[] | undefined;
        }>
      | undefined;
  };
  return (body.modelSummaries ?? [])
    .filter((m) => m.modelId && (!m.outputModalities || m.outputModalities.includes("TEXT")))
    .map((m) => ({ id: m.modelId! }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Probe a provider for available models (OpenAI-compatible `/models`
 * or Anthropic Models API), including context window + modalities when
 * the vendor reports them. Used by settings UI — never logs the apiKey.
 */
export async function listRemoteModels(opts: {
  provider: ProviderName;
  baseURL?: string | undefined;
  apiKey?: string | undefined;
  /** Extra request headers (gateway auth / proxies). */
  headers?: Record<string, string> | undefined;
}): Promise<RemoteModelInfo[]> {
  const provider = opts.provider;
  const apiKey = opts.apiKey?.trim();
  const extraHeaders = opts.headers ?? {};
  if (provider === "bedrock") {
    return listBedrockModels(opts.baseURL, apiKey);
  }
  if (opts.baseURL && providerCatalogAuth().isVertexAnthropicBaseURL(opts.baseURL)) {
    return listVertexPublisherModels(opts.baseURL.replace(/\/+$/, ""), apiKey);
  }
  if (provider === "gemini" && opts.baseURL && providerCatalogAuth().isVertexGeminiBaseURL(opts.baseURL)) {
    return listVertexPublisherModels(opts.baseURL.replace(/\/+$/, ""), apiKey);
  }
  if (provider === "copilot") {
    const githubToken = apiKey ?? process.env.GITHUB_TOKEN;
    if (!githubToken) throw new Error("GitHub token required to list Copilot models");
    const { token } = await providerCatalogAuth().exchangeCopilotToken(githubToken);
    const res = await fetch(`${providerCatalogAuth().copilotBaseURL}/models`, {
      headers: {
        ...extraHeaders,
        ...providerCatalogAuth().copilotHeaders,
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(`Copilot models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const body = (await res.json()) as {
      data?: Array<Record<string, unknown>> | undefined;
    };
    return (body.data ?? [])
      .map((m) => parseRemoteModelEntry(m))
      .filter((m): m is RemoteModelInfo => !!m)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  const local =
    !!opts.baseURL &&
    (() => {
      try {
        const host = new URL(opts.baseURL!).hostname;
        return host === "127.0.0.1" || host === "localhost";
      } catch {
        return false;
      }
    })();
  if (!apiKey && !local) {
    throw new Error("apiKey required to list models");
  }
  if (opts.baseURL) {
    const localModels = await listLocalRuntimeModels(opts.baseURL);
    if (localModels) return localModels;
  }
  if (provider === "anthropic") {
    if (!apiKey) throw new Error("apiKey required to list Anthropic models");
    const root = (opts.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    // Official API is `/v1/models`; some proxies already include `/v1` in baseURL.
    const url = /\/v1$/i.test(root) ? `${root}/models?limit=100` : `${root}/v1/models?limit=100`;
    const res = await fetch(url, {
      headers: {
        ...extraHeaders,
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
    });
    if (!res.ok) {
      throw new Error(`Anthropic models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const body = (await res.json()) as {
      data?: Array<Record<string, unknown>> | undefined;
    };
    // Leave context/modalities blank when the vendor omits them — do not invent
    // values from a local model table.
    return (body.data ?? [])
      .map((m) => parseRemoteModelEntry(m))
      .filter((m): m is RemoteModelInfo => !!m)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  if (provider === "gemini") {
    const root = (opts.baseURL ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const url = apiKey ? `${root}/models?key=${encodeURIComponent(apiKey)}` : `${root}/models`;
    const res = await fetch(url, {
      headers: { ...extraHeaders, Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Gemini models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const body = (await res.json()) as {
      models?:
        | Array<{
            name?: string | undefined;
            inputTokenLimit?: number | undefined;
            outputTokenLimit?: number | undefined;
          }>
        | undefined;
    };
    return (body.models ?? [])
      .map((m) => {
        const raw = typeof m.name === "string" ? m.name : "";
        const id = raw.startsWith("models/") ? raw.slice("models/".length) : raw;
        if (!id) return null;
        const info: RemoteModelInfo = { id };
        if (typeof m.inputTokenLimit === "number" && m.inputTokenLimit > 0) {
          info.contextWindowMax = Math.floor(m.inputTokenLimit);
        }
        if (typeof m.outputTokenLimit === "number" && m.outputTokenLimit > 0) {
          info.maxOutputTokens = Math.floor(m.outputTokenLimit);
        }
        return info;
      })
      .filter((m): m is RemoteModelInfo => !!m)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  // openai-compatible (chat completions + responses share /models)
  const base = (opts.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const url = `${base}/models`;
  const headers: Record<string, string> = {
    ...extraHeaders,
    Accept: "application/json",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`List models HTTP ${res.status}: ${await res.text().catch(() => "")}`);
  }
  const body = (await res.json()) as {
    data?: Array<Record<string, unknown>> | undefined;
  };
  return (body.data ?? [])
    .map((m) => parseRemoteModelEntry(m))
    .filter((m): m is RemoteModelInfo => !!m)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveModelTarget(config: CodepilotConfig | ProviderSwitchedConfig, target: string): { model: string; providerId?: string | undefined } {
  const selectable = listSelectableModels(config);
  const byId = selectable.find((m) => m.id === target);
  if (byId) return { model: byId.model, providerId: byId.providerId };
  const byModel = selectable.filter((m) => m.model === target);
  const concrete = byModel.filter((m) => m.providerId !== SYNTHETIC_ACTIVE_ID);
  if (concrete.length === 1) {
    return { model: concrete[0]!.model, providerId: concrete[0]!.providerId };
  }
  if (byModel.length === 1) {
    return { model: byModel[0]!.model, providerId: byModel[0]!.providerId };
  }
  const providerIds = Object.keys((config as ProviderSwitchedConfig).providers ?? {});
  const matched = providerIds.filter((pid) => target.startsWith(`${pid}/`)).sort((a, b) => b.length - a.length)[0];
  if (matched) {
    return { providerId: matched, model: target.slice(matched.length + 1) };
  }
  return { model: target };
}
