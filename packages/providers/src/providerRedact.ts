import type { ModelCapabilities, ProviderPreset } from "./schemaModels.js";
import type { ProviderName } from "@codepilot/contracts/provider.js";

// Preset redaction for config surfaces (never leak api keys) and context
// window clamping against provider ceilings.

export interface RedactedProviderPreset {
  provider: ProviderName;
  displayName?: string | undefined;
  baseURL?: string | undefined;
  /** True when an apiKey is configured (value never returned). */
  hasApiKey: boolean;
  /** Last 4 chars of the key when present. */
  apiKeyHint?: string | undefined;
  model?: string | undefined;
  smallModel?: string | undefined;
  models?: string[] | undefined;
  /** OpenAI dialect (chat vs responses). */
  apiStyle?: "chat" | "responses" | undefined;
  /** Bedrock wire (openai vs native messages). */
  bedrockApi?: "openai" | "messages" | undefined;
  /** Extra request headers (gateway requirements). */
  headers?: Record<string, string> | undefined;
  /** Per-model context ceiling + modalities (safe to show in UI). */
  modelCapabilities?: Record<string, ModelCapabilities> | undefined;
}

export function redactApiKey(apiKey: string | undefined): {
  hasApiKey: boolean;
  apiKeyHint?: string | undefined;
} {
  if (!apiKey || apiKey.trim() === "") return { hasApiKey: false };
  const trimmed = apiKey.trim();
  const hint = trimmed.length <= 4 ? "****" : trimmed.slice(-4);
  return { hasApiKey: true, apiKeyHint: hint };
}

export function redactProviderPreset(preset: ProviderPreset): RedactedProviderPreset {
  const { hasApiKey, apiKeyHint } = redactApiKey(preset.apiKey);
  return {
    provider: preset.provider,
    displayName: preset.displayName,
    baseURL: preset.baseURL,
    hasApiKey,
    apiKeyHint,
    model: preset.model,
    smallModel: preset.smallModel,
    models: preset.models,
    apiStyle: preset.apiStyle,
    bedrockApi: preset.bedrockApi,
    headers: preset.headers,
    modelCapabilities: preset.modelCapabilities,
  };
}

/** Clamp a user context budget so it never exceeds the provider max. */
export function clampContextWindow(value: number, max: number): number {
  const ceiling = Math.max(1, Math.floor(max));
  const n = Math.floor(value);
  if (!Number.isFinite(n) || n < 1) return ceiling;
  return Math.min(n, ceiling);
}
