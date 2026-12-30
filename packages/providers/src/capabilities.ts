// Provider capability enforcement for wire payloads. Capability metadata comes
// from provider presets/model catalog; unknown models are left unchanged.

import { resolveConfiguredModelCapabilities, type CapabilityConfigShape } from "./activeProvider.js";
import type { ModelCapabilities } from "@codepilot/contracts/modelCapabilities.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { describeWrappedProviderConfiguration } from "./providerConfigDescription.js";

// Narrow structural shape single-sourced from the resolution module — the
// wrapper reads only what capability resolution needs, and callers' full
// runtime configs structurally satisfy it.
type ProviderCapabilityConfig = CapabilityConfigShape<ModelCapabilities>;

function capabilitiesFor(config: ProviderCapabilityConfig, model: string | undefined): ModelCapabilities | undefined {
  if (!model || !config.provider) return undefined;
  return resolveConfiguredModelCapabilities(config, model);
}

/** Wrap a provider so declared per-model output and retry capabilities are
 * enforced before the adapter serializes a request. Media content/modality
 * preflight runs in the agent loop's request media budget; this wrapper keeps
 * provider configs/model metadata generic and leaves unknown models unchanged. */
export function withProviderCapabilities(provider: ChatProvider, config: ProviderCapabilityConfig): ChatProvider {
  const out: ChatProvider = {
    name: provider.name,
    get defaultModel() {
      return provider.defaultModel;
    },
    get smallModel() {
      return provider.smallModel;
    },
    get maxRetries() {
      return provider.maxRetries;
    },
    async *stream(opts) {
      const capabilities = capabilitiesFor(config, opts.model);
      const degradations: Array<{ capability: string; detail: string }> = [];
      // Image input is NEVER rewritten to placeholders: modality enumeration
      // cannot be complete (gateways rarely advertise it), so absence of an
      // advertisement is not negative evidence. The provider/model itself is
      // the truth — it accepts or rejects image blocks on the wire.
      const wireOpts = capabilities
        ? {
            ...opts,
            ...(capabilities.maxOutputTokens !== undefined ? { maxOutputTokens: capabilities.maxOutputTokens } : {}),
            ...(capabilities.maxOutputTokens !== undefined && (opts.maxTokens === undefined || opts.maxTokens > capabilities.maxOutputTokens)
              ? { maxTokens: capabilities.maxOutputTokens }
              : {}),
            ...(capabilities.retryBudget !== undefined && opts.retryBudget === undefined ? { retryBudget: capabilities.retryBudget } : {}),
          }
        : opts;
      if (capabilities && capabilities.maxOutputTokens !== undefined && (opts.maxTokens === undefined || opts.maxTokens > capabilities.maxOutputTokens)) {
        degradations.push({
          capability: "max_output_tokens",
          detail: `maxTokens clamped to ${capabilities.maxOutputTokens} for model "${opts.model}"`,
        });
      }
      for (const d of degradations) {
        yield {
          kind: "provider_capability_degraded",
          capability: d.capability,
          detail: d.detail,
          ...(opts.model ? { model: opts.model } : {}),
        };
      }
      yield* provider.stream(wireOpts);
    },
  };
  out.describeConfiguration = describeWrappedProviderConfiguration(provider, "capabilities");
  if (provider.fim) {
    out.fim = (opts) => provider.fim!(opts);
  }
  if (provider.countTokens) {
    out.countTokens = (opts) => provider.countTokens!(opts);
  }
  if (provider.compactContext) {
    out.compactContext = (opts) => provider.compactContext!(opts);
  }
  return out;
}
