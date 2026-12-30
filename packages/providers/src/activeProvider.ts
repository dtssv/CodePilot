import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { ChatProvider, ReasoningReplayPolicy } from "@codepilot/contracts/chatProvider.js";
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
/** Resolve the reasoning replay policy from a provider adapter identity.
 * An explicit per-model capability override wins; unknown/custom adapters
 * keep the conservative full-accounting behavior. */
export function resolveReasoningReplayPolicy(
  provider: Pick<ChatProvider, "name" | "describeConfiguration"> | undefined,
  override?: ReasoningReplayPolicy | undefined,
): ReasoningReplayPolicy {
  if (override) return override;
  if (!provider) return "full";
  const name = provider.name;
  if (name === "anthropic") return "signed";
  if (name === "gemini") return "full";
  if (name === "openai") {
    const apiStyle = provider.describeConfiguration?.().apiStyle;
    return apiStyle === "responses" ? "encrypted" : "current-turn";
  }
  if (name === "azure" || name === "copilot") return "current-turn";
  return "full";
}

/** Resolve the reasoning replay policy from the flattened session config.
 * A declared per-model `reasoningReplay` capability overrides the dialect
 * default so gateways/models on the same wire can share one policy. */
export function resolveReasoningReplayPolicyForConfig(
  config: Pick<CodepilotConfig, "provider" | "apiStyle" | "bedrockApi"> & {
    model?: string | undefined;
    providers?: CapabilityConfigShape<{ reasoningReplay?: ReasoningReplayPolicy }>["providers"];
  },
  model?: string | undefined,
): ReasoningReplayPolicy {
  const override = resolveConfiguredModelCapabilities(
    config as CapabilityConfigShape<{ reasoningReplay?: ReasoningReplayPolicy }>,
    model ?? config.model,
  )?.reasoningReplay;
  if (override) return override;
  const provider = config.provider ?? "anthropic";
  if (provider === "anthropic") return "signed";
  if (provider === "gemini") return "full";
  if (provider === "openai") return config.apiStyle === "responses" ? "encrypted" : "current-turn";
  if (provider === "azure" || provider === "copilot") return "current-turn";
  if (provider === "bedrock") return config.bedrockApi === "messages" ? "signed" : "current-turn";
  return "full";
}

/** Mechanisms a wire can use for provider-native compaction. `trigger` is the
 * per-request `context_management` rewrite; `endpoint` is the explicit
 * `/responses/compact` call. Gateways may implement one without the other. */
export interface NativeCompactionMechanisms {
  trigger: boolean;
  endpoint: boolean;
}

export interface NativeCompactionMechanismOverrides {
  trigger?: boolean | undefined;
  endpoint?: boolean | undefined;
}

const NO_NATIVE_COMPACTION: NativeCompactionMechanisms = { trigger: false, endpoint: false };

/** Capabilities advertised by an adapter instance. The endpoint also requires
 * the adapter to implement `compactContext`; config-only resolution leaves
 * the adapter check to `nativeCompactionRunnable`. */
export function providerNativeCompactionMechanisms(
  provider: Pick<ChatProvider, "name" | "describeConfiguration" | "compactContext"> | undefined,
): NativeCompactionMechanisms {
  if (!provider || provider.name !== "openai") return NO_NATIVE_COMPACTION;
  if (provider.describeConfiguration?.().apiStyle !== "responses") return NO_NATIVE_COMPACTION;
  return { trigger: true, endpoint: typeof provider.compactContext === "function" };
}

/** Wire capabilities derived from flattened config (no adapter instance). */
export function configNativeCompactionMechanisms(
  config: Pick<CodepilotConfig, "provider" | "apiStyle" | "fallbacks">,
): NativeCompactionMechanisms {
  if (config.fallbacks && config.fallbacks.length > 0) return NO_NATIVE_COMPACTION;
  if (config.provider !== "openai" || config.apiStyle !== "responses") return NO_NATIVE_COMPACTION;
  return { trigger: true, endpoint: true };
}

export function applyNativeCompactionMechanismOverrides(
  support: NativeCompactionMechanisms,
  overrides: NativeCompactionMechanismOverrides | undefined,
): NativeCompactionMechanisms {
  if (!overrides) return support;
  return {
    trigger: support.trigger && overrides.trigger !== false,
    endpoint: support.endpoint && overrides.endpoint !== false,
  };
}

/** True when this adapter binds at least one provider-native compaction
 * mechanism on the Responses wire. */
export function providerSupportsNativeCompaction(provider: Pick<ChatProvider, "name" | "describeConfiguration"> | undefined): boolean {
  if (!provider || provider.name !== "openai") return false;
  return provider.describeConfiguration?.().apiStyle === "responses";
}

/** True when config selects provider-native compaction on a supporting wire.
 * Fallback chains are excluded: an opaque window is only valid on the endpoint
 * that produced it, so mixed chains keep local compaction. */
export function configSupportsNativeCompaction(
  config: Pick<CodepilotConfig, "provider" | "apiStyle" | "fallbacks" | "nativeCompactionMechanisms">,
): boolean {
  const support = applyNativeCompactionMechanismOverrides(
    configNativeCompactionMechanisms(config),
    config.nativeCompactionMechanisms,
  );
  return support.trigger || support.endpoint;
}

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
