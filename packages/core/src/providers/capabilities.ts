// Provider capability enforcement for wire payloads. Capability metadata comes
// from provider presets/model catalog; unknown models are left unchanged.

import type { ModelCapabilities } from "../config/config.js";
import { resolveConfiguredModelCapabilities } from "../config/activeProvider.js";
import type { CodepilotConfig } from "../types.js";
import type { ChatProvider, ProviderMessage, ProviderMessageContent } from "./types.js";

type ProviderCapabilityConfig = CodepilotConfig & {
  providers?: Record<
    string,
    { modelCapabilities?: Record<string, ModelCapabilities | undefined> }
  >;
};

function capabilitiesFor(
  config: ProviderCapabilityConfig,
  model: string | undefined,
): ModelCapabilities | undefined {
  if (!model || !config.provider) return undefined;
  return resolveConfiguredModelCapabilities(config, model);
}

function imagePlaceholder(model: string): ProviderMessageContent {
  return {
    type: "text",
    text: `[image omitted: model "${model}" does not advertise image input]`,
  };
}

/** Return a wire-safe copy of messages for the declared modalities. Unknown
 * capabilities are pass-through; only explicit negative capability evidence
 * rewrites unsupported blocks. */
export function constrainMessagesForCapabilities(
  messages: ProviderMessage[],
  capabilities: ModelCapabilities | undefined,
  model: string,
): ProviderMessage[] {
  if (!capabilities || capabilities.modalities.includes("image")) return messages;
  let changed = false;
  const out = messages.map((message) => {
    let messageChanged = false;
    const content = message.content.map((block) => {
      if (block.type !== "image") return block;
      messageChanged = true;
      return imagePlaceholder(model);
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? out : messages;
}

/** Wrap a provider so declared per-model input modalities are enforced before
 * the adapter serializes a request. This is intentionally generic: providers
 * and models are not hard-coded, and unknown models keep existing behavior. */
export function withProviderCapabilities(
  provider: ChatProvider,
  config: ProviderCapabilityConfig,
): ChatProvider {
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
      const wireOpts = capabilities
        ? {
            ...opts,
            messages: constrainMessagesForCapabilities(opts.messages, capabilities, opts.model),
            ...(capabilities.maxOutputTokens !== undefined &&
            (opts.maxTokens === undefined || opts.maxTokens > capabilities.maxOutputTokens)
              ? { maxTokens: capabilities.maxOutputTokens }
              : {}),
          }
        : opts;
      yield* provider.stream(wireOpts);
    },
  };
  if (provider.fim) {
    out.fim = (opts) => provider.fim!(opts);
  }
  if (provider.countTokens) {
    out.countTokens = (opts) => {
      const capabilities = capabilitiesFor(config, opts.model);
      const wireOpts = capabilities
        ? { ...opts, messages: constrainMessagesForCapabilities(opts.messages, capabilities, opts.model) }
        : opts;
      return provider.countTokens!(wireOpts);
    };
  }
  return out;
}
