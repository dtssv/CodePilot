// Active-provider resolution for flattened runtime configs. Kept separate
// from provider catalog IO so hot paths can resolve capabilities without
// pulling in catalog/cache/secret persistence modules.

export interface ActiveProviderConfigShape {
  provider?: string;
  baseURL?: string;
  model?: string;
  providers?: Record<
    string,
    {
      provider?: string;
      baseURL?: string;
      model?: string;
      models?: string[];
    }
  >;
}

export interface CapabilityConfigShape<T> {
  provider?: string;
  baseURL?: string;
  model?: string;
  providers?: Record<
    string,
    {
      provider?: string;
      baseURL?: string;
      model?: string;
      models?: string[];
      modelCapabilities?: Record<string, T | undefined>;
    }
  >;
}

/** Best-effort match of flat config fields to a named providers entry. */
export function findProviderIdForFlat(
  config: ActiveProviderConfigShape,
): string | undefined {
  const providers = config.providers ?? {};
  for (const [id, preset] of Object.entries(providers)) {
    if (
      (preset.provider === undefined || preset.provider === config.provider) &&
      (preset.baseURL === undefined || preset.baseURL === config.baseURL) &&
      (preset.model === undefined ||
        preset.model === config.model ||
        (preset.models ?? []).includes(config.model ?? ""))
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
export function resolveConfiguredModelCapabilities<T>(
  config: CapabilityConfigShape<T>,
  model: string | undefined,
): T | undefined {
  if (!model) return undefined;
  const providerId = findProviderIdForFlat(config) ?? config.provider;
  if (!providerId) return undefined;
  return config.providers?.[providerId]?.modelCapabilities?.[model];
}
