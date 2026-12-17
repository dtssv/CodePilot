// User provider config persistence: ~/.codepilot/config.json read/write with
// 0600 hardening, preset normalization, upsert/delete/active-endpoint mutation,
// and template→preset conversion.

import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWriteFile } from "@codepilot/paths/atomicWrite.js";
import type { ProviderName } from "@codepilot/contracts/provider.js";
import type { ModelCapabilities, ModelModality, ProviderPreset, ProvidersConfig } from "./schemaModels.js";
import { clampContextWindow } from "./providerRedact.js";
import { getUserConfigPath } from "@codepilot/paths/configPaths.js";
import { decryptSecretFields, encryptSecretFields } from "@codepilot/trust/secretCrypto.js";
import type { ProviderTemplate } from "./providerTemplates.js";

export interface UserConfigFile {
  raw: Record<string, unknown>;
  path: string;
}

export async function readUserConfigFile(): Promise<UserConfigFile> {
  const path = getUserConfigPath();
  try {
    const text = await readFile(path, "utf-8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const raw = parsed && typeof parsed === "object" ? parsed : {};
    // Return plaintext in memory; on-disk form stays ciphertext via writeUserConfigFile.
    return {
      raw: (await decryptSecretFields(raw)) as Record<string, unknown>,
      path,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { raw: {}, path };
    throw err;
  }
}

export async function writeUserConfigFile(
  raw: Record<string, unknown>,
): Promise<string> {
  const path = getUserConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { value } = await encryptSecretFields(raw);
  const body = JSON.stringify(value, null, 2) + "\n";
  await atomicWriteFile(path, body, "utf-8");
  try {
    await chmod(path, 0o600);
  } catch {
    /* best-effort */
  }
  return path;
}

/** Ensure per-model context budgets never exceed provider max (when known). */
export function normalizeProviderPreset(preset: ProviderPreset): ProviderPreset {
  if (!preset.modelCapabilities) return preset;
  const modelCapabilities: Record<string, ModelCapabilities> = {};
  for (const [modelId, caps] of Object.entries(preset.modelCapabilities)) {
    modelCapabilities[modelId] = {
      ...caps,
      contextWindow:
        caps.contextWindowMax !== undefined
          ? clampContextWindow(caps.contextWindow, caps.contextWindowMax)
          : Math.max(1, Math.floor(caps.contextWindow)),
      modalities: caps.modalities.includes("text")
        ? caps.modalities
        : (["text", ...caps.modalities] as ModelModality[]),
    };
  }
  return { ...preset, modelCapabilities };
}

/** Upsert a provider preset into the user-level config.json. */
export async function upsertUserProvider(
  id: string,
  preset: ProviderPreset,
): Promise<ProvidersConfig> {
  const normalized = normalizeProviderPreset(preset);
  const { raw } = await readUserConfigFile();
  const providers = {
    ...((raw.providers as ProvidersConfig | undefined) ?? {}),
    [id]: normalized,
  };
  raw.providers = providers;
  await writeUserConfigFile(raw);
  return providers;
}

/** Delete a provider preset from the user-level config.json. */
export async function deleteUserProvider(id: string): Promise<ProvidersConfig> {
  const { raw } = await readUserConfigFile();
  const providers = {
    ...((raw.providers as ProvidersConfig | undefined) ?? {}),
  };
  delete providers[id];
  raw.providers = providers;
  await writeUserConfigFile(raw);
  return providers;
}

/**
 * Persist the active flat endpoint fields onto the user config
 * (and optionally stamp `activeProvider`).
 */
export async function setUserActiveEndpoint(opts: {
  providerId?: string;
  provider?: ProviderName;
  model?: string;
  smallModel?: string;
  baseURL?: string;
  apiKey?: string;
  apiStyle?: "chat" | "responses";
  bedrockApi?: "openai" | "messages";
  headers?: Record<string, string>;
 /** Effective context budget for the active model (≤ provider max). */
  contextWindow?: number;
}): Promise<void> {
  const { raw } = await readUserConfigFile();
  if (opts.provider !== undefined) raw.provider = opts.provider;
  if (opts.model !== undefined) raw.model = opts.model;
  if (opts.smallModel !== undefined) raw.smallModel = opts.smallModel;
  if (opts.baseURL !== undefined) raw.baseURL = opts.baseURL;
  if (opts.apiKey !== undefined) raw.apiKey = opts.apiKey;
  if (opts.apiStyle !== undefined) raw.apiStyle = opts.apiStyle;
  else if (opts.providerId !== undefined) delete raw.apiStyle;
  if (opts.bedrockApi !== undefined) raw.bedrockApi = opts.bedrockApi;
  else if (opts.providerId !== undefined) delete raw.bedrockApi;
  if (opts.headers !== undefined) raw.headers = opts.headers;
  else if (opts.providerId !== undefined) delete raw.headers;
  if (opts.providerId !== undefined) raw.activeProvider = opts.providerId;
  if (opts.contextWindow !== undefined) raw.contextWindow = opts.contextWindow;
  await writeUserConfigFile(raw);
}

export function templateToPreset(template: ProviderTemplate): ProviderPreset {
  return {
    provider: template.provider,
    displayName: template.displayName,
    baseURL: template.baseURL,
    model: template.models?.[0],
    smallModel: template.smallModel,
    models: template.models?.length ? [...template.models] : undefined,
    apiStyle: template.apiStyle,
    bedrockApi: template.bedrockApi,
  };
}
