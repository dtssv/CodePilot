// Local model runtime discovery: Ollama, LM Studio, and llama.cpp.
// Reads the live model list and reported context windows. Never downloads models.

import type { RemoteModelInfo } from "./providerTemplates.js";
import type { ModelCapabilities, ModelModality, ProviderPreset, ProvidersConfig } from "./schemaModels.js";
import { normalizeProviderPreset, readUserConfigFile, writeUserConfigFile } from "./providerUserConfig.js";

export type LocalRuntimeId = "ollama" | "lmstudio" | "llamacpp";

export interface LocalRuntimeEndpoint {
  id: LocalRuntimeId;
  origin: string;
}

export interface LocalRuntimeProbe {
  id: LocalRuntimeId;
  origin: string;
  openaiBaseURL: string;
  models: RemoteModelInfo[];
}

const DEFAULT_ENDPOINTS: LocalRuntimeEndpoint[] = [
  { id: "ollama", origin: "http://127.0.0.1:11434" },
  { id: "lmstudio", origin: "http://127.0.0.1:1234" },
  { id: "llamacpp", origin: "http://127.0.0.1:8080" },
];

const PROBE_TIMEOUT_MS = 800;

function originOf(baseURL: string): string {
  const url = new URL(baseURL);
  return `${url.protocol}//${url.host}`;
}

function openaiBase(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/v1`;
}

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ ok: boolean; status: number; body: unknown }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function contextFromModelInfo(info: unknown): number | undefined {
  const rec = asRecord(info);
  if (!rec) return undefined;
  for (const [key, value] of Object.entries(rec)) {
    if (key.endsWith(".context_length") || key === "context_length") {
      const n = positiveInt(value);
      if (n !== undefined) return n;
    }
  }
  return undefined;
}

function addModality(found: Set<ModelModality>, token: string): void {
  const t = token.toLowerCase().trim();
  if (!t) return;
  if (t === "text" || t === "language" || t === "completion" || t.includes("text")) found.add("text");
  if (t === "image" || t === "vision" || t === "vlm" || t.includes("image") || t.includes("vision")) {
    found.add("image");
  }
  if (t === "audio" || t === "speech" || t.includes("audio") || t.includes("speech")) found.add("audio");
  if (t === "video" || t.includes("video")) found.add("video");
}

/** Read advertised input modalities. Returns undefined when the runtime
 * omitted them so the catalog does not invent capabilities. */
function modalitiesFrom(...sources: unknown[]): ModelModality[] | undefined {
  const found = new Set<ModelModality>();
  for (const raw of sources) {
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string") addModality(found, item);
      }
    } else if (typeof raw === "string") {
      for (const part of raw.split(/[+|,/\s->]+/)) addModality(found, part);
    } else {
      const rec = asRecord(raw);
      if (!rec) continue;
      if (rec.vision === true || rec.image === true) found.add("image");
      if (rec.audio === true) found.add("audio");
      if (rec.video === true) found.add("video");
      if (typeof rec.type === "string") addModality(found, rec.type);
    }
  }
  if (found.size === 0) return undefined;
  if (!found.has("text")) found.add("text");
  return (["text", "image", "audio", "video"] as ModelModality[]).filter((m) => found.has(m));
}

async function probeOllama(origin: string): Promise<RemoteModelInfo[] | null> {
  try {
    const tags = await fetchJson(`${origin}/api/tags`);
    const rec = asRecord(tags.body);
    if (!tags.ok || !rec || !Array.isArray(rec.models)) return null;
    const models = (
      await Promise.all(
        rec.models.map(async (raw): Promise<RemoteModelInfo | null> => {
          const row = asRecord(raw);
          const id = typeof row?.name === "string" ? row.name : typeof row?.model === "string" ? row.model : "";
          if (!id) return null;
          const info: RemoteModelInfo = { id };
          try {
            const shown = await fetchJson(`${origin}/api/show`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: id }),
            });
            const shownRec = asRecord(shown.body);
            const window = contextFromModelInfo(shownRec?.model_info) ?? positiveInt(shownRec?.context_length);
            if (window !== undefined) info.contextWindowMax = window;
            const modalities = modalitiesFrom(shownRec?.capabilities, row?.capabilities, shownRec?.details);
            if (modalities) info.modalities = modalities;
          } catch {
            /* tags succeeded; a missing show payload leaves the window unknown */
          }
          return info;
        }),
      )
    ).filter((m): m is RemoteModelInfo => m !== null);
    return models.sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return null;
  }
}

async function probeLmStudio(origin: string): Promise<RemoteModelInfo[] | null> {
  try {
    const listed = await fetchJson(`${origin}/api/v0/models`);
    const rec = asRecord(listed.body);
    const rows = Array.isArray(rec?.data) ? rec.data : Array.isArray(listed.body) ? listed.body : null;
    if (!listed.ok || !rows) return null;
    const models: RemoteModelInfo[] = [];
    for (const raw of rows) {
      const row = asRecord(raw);
      const id = typeof row?.id === "string" ? row.id : "";
      if (!id) continue;
      const info: RemoteModelInfo = { id };
      const window = positiveInt(row?.max_context_length) ?? positiveInt(row?.context_length);
      if (window !== undefined) info.contextWindowMax = window;
      const modalities = modalitiesFrom(row?.capabilities, row?.type, row?.arch);
      if (modalities) info.modalities = modalities;
      models.push(info);
    }
    return models.sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return null;
  }
}

async function probeLlamaCpp(origin: string): Promise<RemoteModelInfo[] | null> {
  try {
    const props = await fetchJson(`${origin}/props`);
    const rec = asRecord(props.body);
    const settings = asRecord(rec?.default_generation_settings);
    const window = positiveInt(settings?.n_ctx) ?? positiveInt(rec?.n_ctx);
    if (!props.ok || window === undefined) return null;
    const modalities = modalitiesFrom(rec?.modalities, rec?.capabilities, rec?.multimodal);
    const listed = await fetchJson(`${origin}/v1/models`);
    const listedRec = asRecord(listed.body);
    const rows = Array.isArray(listedRec?.data) ? listedRec.data : [];
    const models: RemoteModelInfo[] = [];
    for (const raw of rows) {
      const row = asRecord(raw);
      const id = typeof row?.id === "string" ? row.id : "";
      if (!id) continue;
      const info: RemoteModelInfo = { id, contextWindowMax: window };
      const rowModalities = modalitiesFrom(row?.modalities, row?.capabilities) ?? modalities;
      if (rowModalities) info.modalities = rowModalities;
      models.push(info);
    }
    if (models.length === 0) {
      const fallback: RemoteModelInfo = {
        id: "llama.cpp",
        contextWindowMax: window,
      };
      if (modalities) fallback.modalities = modalities;
      models.push(fallback);
    }
    return models.sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return null;
  }
}

async function probeEndpoint(endpoint: LocalRuntimeEndpoint): Promise<LocalRuntimeProbe | null> {
  const origin = endpoint.origin.replace(/\/+$/, "");
  const models = endpoint.id === "ollama" ? await probeOllama(origin) : endpoint.id === "lmstudio" ? await probeLmStudio(origin) : await probeLlamaCpp(origin);
  if (!models) return null;
  return { id: endpoint.id, origin, openaiBaseURL: openaiBase(origin), models };
}

/** Probe the three local runtimes. Unreachable servers are omitted. */
export async function discoverLocalRuntimes(endpoints: LocalRuntimeEndpoint[] = DEFAULT_ENDPOINTS): Promise<LocalRuntimeProbe[]> {
  const found = await Promise.all(endpoints.map((endpoint) => probeEndpoint(endpoint)));
  return found.filter((row): row is LocalRuntimeProbe => row !== null);
}

const RUNTIME_LABEL: Record<LocalRuntimeId, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
};

function capabilitiesFromModels(models: RemoteModelInfo[]): Record<string, ModelCapabilities> {
  const out: Record<string, ModelCapabilities> = {};
  for (const model of models) {
    out[model.id] = {
      modalities: model.modalities?.length ? model.modalities : ["text"],
      ...(model.contextWindowMax
        ? {
            contextWindowMax: model.contextWindowMax,
            contextWindow: model.contextWindowMax,
          }
        : {}),
    };
  }
  return out;
}

/** Probe local runtimes and write reachable ones into the user provider
 * directory. Existing apiKey / chosen model are kept when still valid.
 * Unreachable servers are left untouched — CodePilot never downloads models. */
export async function persistDiscoveredLocalRuntimes(endpoints: LocalRuntimeEndpoint[] = DEFAULT_ENDPOINTS): Promise<LocalRuntimeProbe[]> {
  const found = await discoverLocalRuntimes(endpoints);
  if (found.length === 0) return found;
  const { raw } = await readUserConfigFile();
  const existing = ((raw.providers as ProvidersConfig | undefined) ?? {}) as ProvidersConfig;
  const providers: ProvidersConfig = { ...existing };
  let changed = false;
  for (const probe of found) {
    const prev = existing[probe.id];
    const models = probe.models.map((m) => m.id);
    const preset: ProviderPreset = {
      provider: "openai",
      displayName: prev?.displayName ?? RUNTIME_LABEL[probe.id],
      baseURL: probe.openaiBaseURL,
      apiStyle: "chat",
      models,
      model: prev?.model && models.includes(prev.model) ? prev.model : models[0],
      modelCapabilities: {
        ...(prev?.modelCapabilities ?? {}),
        ...capabilitiesFromModels(probe.models),
      },
      ...(prev?.apiKey ? { apiKey: prev.apiKey } : {}),
      ...(prev?.smallModel && models.includes(prev.smallModel) ? { smallModel: prev.smallModel } : {}),
    };
    const normalized = normalizeProviderPreset(preset);
    if (prev && JSON.stringify(normalizeProviderPreset(prev)) === JSON.stringify(normalized)) continue;
    providers[probe.id] = normalized;
    changed = true;
  }
  if (changed) {
    raw.providers = providers;
    await writeUserConfigFile(raw);
  }
  return found;
}

function runtimeHint(baseURL: string): LocalRuntimeId | undefined {
  try {
    const url = new URL(baseURL);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return undefined;
    if (url.port === "11434") return "ollama";
    if (url.port === "1234") return "lmstudio";
    if (url.port === "8080") return "llamacpp";
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * List models from a local OpenAI-compatible base URL, reading native window
 * metadata when the runtime exposes it. Returns null when the URL is not a
 * recognised local runtime.
 */
export async function listLocalRuntimeModels(baseURL: string): Promise<RemoteModelInfo[] | null> {
  let origin: string;
  try {
    origin = originOf(baseURL);
  } catch {
    return null;
  }
  const hint = runtimeHint(baseURL);
  const order: LocalRuntimeId[] = hint
    ? [hint, ...(["ollama", "lmstudio", "llamacpp"] as LocalRuntimeId[]).filter((id) => id !== hint)]
    : ["ollama", "lmstudio", "llamacpp"];
  for (const id of order) {
    const probe = await probeEndpoint({ id, origin });
    if (probe) return probe.models;
  }
  if (hint) {
    const label = hint === "ollama" ? "Ollama" : hint === "lmstudio" ? "LM Studio" : "llama.cpp";
    throw new Error(`${label} is not running at ${origin}. Start the local server; CodePilot does not download models.`);
  }
  return null;
}
