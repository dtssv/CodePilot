import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { ProvidersConfig, ModelsConfig } from "./schemaModels.js";

/** Narrow config view the provider-preset transforms operate on — the full
 * validated config type stays in the composition layer, but preset switching
 * only reads the provider/model extension fields. */
export type ProviderSwitchedConfig = CodepilotConfig & {
  providers?: ProvidersConfig | undefined;
  models?: ModelsConfig | undefined;
};

// Active-provider resolution for flattened runtime configs. Kept separate
// from provider catalog IO so hot paths can resolve capabilities without
// pulling in catalog/cache/secret persistence modules.

interface ActiveProviderConfigShape {
  provider?: string | undefined;
  baseURL?: string | undefined;
  model?: string | undefined;
  providers?:
    | Record<
        string,
        {
          provider?: string | undefined;
          baseURL?: string | undefined;
          model?: string | undefined;
          models?: string[] | undefined;
        }
      >
    | undefined;
}

export interface CapabilityConfigShape<T> {
  provider?: string | undefined;
  baseURL?: string | undefined;
  model?: string | undefined;
  providers?: Record<
    string,
    {
      provider?: string | undefined;
      baseURL?: string | undefined;
      model?: string | undefined;
      models?: string[] | undefined;
      modelCapabilities?: Record<string, T | undefined>;
    }
  >;
}

/** Best-effort match of flat config fields to a named providers entry. */
export function findProviderIdForFlat(config: ActiveProviderConfigShape): string | undefined {
  const providers = config.providers ?? {};
  for (const [id, preset] of Object.entries(providers)) {
    if (
      (preset.provider === undefined || preset.provider === config.provider) &&
      (preset.baseURL === undefined || preset.baseURL === config.baseURL) &&
      (preset.model === undefined || preset.model === config.model || (preset.models ?? []).includes(config.model ?? ""))
    ) {
      // Prefer exact baseURL+provider match.
      if (preset.provider === config.provider && preset.baseURL === config.baseURL) {
        return id;
      }
    }
  }
  for (const [id, preset] of Object.entries(providers)) {
    if (preset.provider === config.provider && preset.baseURL === config.baseURL) {
      return id;
    }
  }
  for (const [id, preset] of Object.entries(providers)) {
    if (preset.provider === config.provider) return id;
  }
  return undefined;
}

/** Resolve per-model capabilities for the currently flattened active provider.
 * `providers` keys are preset ids, not necessarily ProviderName values, so the
 * flat config must first be matched back to its preset. */
export function resolveConfiguredModelCapabilities<T>(config: CapabilityConfigShape<T>, model: string | undefined): T | undefined {
  if (!model) return undefined;
  const providerId = findProviderIdForFlat(config) ?? config.provider;
  if (!providerId) return undefined;
  return config.providers?.[providerId]?.modelCapabilities?.[model];
}

/**
 * Switch active provider by looking it up in `config.providers`. Mutates
 * a copy of the config and returns it. Throws if the named preset
 * doesn't exist.
 */
export function useProvider(config: CodepilotConfig, name: string): CodepilotConfig {
  // `providers` is a v2-only field; reach for it through a narrow
  // view of the config so the legacy `CodepilotConfig` type from
  // types.ts stays untouched.
  const extended = config as ProviderSwitchedConfig;
  if (!extended.providers || !(name in extended.providers)) {
    throw new Error(`Unknown provider preset "${name}". Define it under "providers" in your config.`);
  }
  const preset = extended.providers[name];
  if (!preset) {
    throw new Error(`Unknown provider preset "${name}". Define it under "providers" in your config.`);
  }
  const out: CodepilotConfig = { ...config };
  if (preset.provider !== undefined) out.provider = preset.provider;
  if (preset.baseURL !== undefined) out.baseURL = preset.baseURL;
  if (preset.apiKey !== undefined) out.apiKey = preset.apiKey;
  if (preset.model !== undefined) out.model = preset.model;
  // azureApiVersion is a runtime provider field; carry it over so switching to
  // an Azure preset doesn't silently drop its api-version. Picker-only metadata
  // (displayName/models/modelCapabilities) intentionally does not flatten.
  if (preset.azureApiVersion !== undefined) out.azureApiVersion = preset.azureApiVersion;
  // apiStyle is likewise a runtime provider field (OpenAI chat vs responses
  // dialect); flatten it so switching to a responses-style preset takes effect.
  if (preset.apiStyle !== undefined) out.apiStyle = preset.apiStyle;
  if (preset.bedrockApi !== undefined) out.bedrockApi = preset.bedrockApi;
  // Custom request headers (private gateways / proxies).
  if (preset.headers !== undefined) out.headers = preset.headers;
  else delete out.headers;
  if (preset.smallModel !== undefined) {
    out.smallModel = preset.smallModel;
  } else if (config.smallModel) {
    // A smallModel inherited from another endpoint is usually not served by
    // this one (gateway 403 "model is not available"); keep it only when the
    // endpoint is unchanged or the preset lists it.
    const sameEndpoint = out.baseURL === config.baseURL && out.provider === config.provider;
    if (!sameEndpoint && !preset.models?.includes(config.smallModel)) delete out.smallModel;
  }
  return out;
}

/**
 * Resolve `config.model` through the alias table, if any. Aliases that
 * fail to map are returned as-is (so a plain "claude-sonnet-4-5" still
 * works).
 */
export function resolveModelAlias(config: CodepilotConfig): string | undefined {
  if (!config.model) return undefined;
  const extended = config as ProviderSwitchedConfig;
  const alias = extended.models?.aliases?.[config.model];
  return alias ?? config.model;
}
