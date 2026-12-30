// Provider-stream wrapper that annotates error events with the canonical failure kind.

import { classifyProviderError, classifyProviderFailure } from "./failure.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { describeWrappedProviderConfiguration } from "./providerConfigDescription.js";

const wrapped = new WeakMap<ChatProvider, ChatProvider>();

export function withProviderErrorTaxonomy(provider: ChatProvider): ChatProvider {
  const existing = wrapped.get(provider);
  if (existing) return existing;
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
      for await (const event of provider.stream(opts)) {
        if (event.kind === "error" && event.failureKind === undefined) {
          yield {
            ...event,
            failureKind: classifyProviderFailure(event.message),
          };
        } else {
          yield event;
        }
      }
    },
  };
  out.describeConfiguration = describeWrappedProviderConfiguration(provider, "error-taxonomy");
  if (provider.fim) {
    out.fim = (opts) => provider.fim!(opts);
  }
  if (provider.countTokens) {
    out.countTokens = (opts) => provider.countTokens!(opts);
  }
  if (provider.compactContext) {
    out.compactContext = async (opts) => {
      try {
        return await provider.compactContext!(opts);
      } catch (err) {
        const wrappedError = err instanceof Error ? err : new Error(String(err));
        const failureKind = (wrappedError as { failureKind?: string | undefined }).failureKind ?? classifyProviderError(wrappedError);
        if (!(wrappedError as { failureKind?: string | undefined }).failureKind) {
          (wrappedError as { failureKind?: string | undefined }).failureKind = failureKind;
        }
        throw wrappedError;
      }
    };
  }
  wrapped.set(provider, out);
  wrapped.set(out, out);
  return out;
}
