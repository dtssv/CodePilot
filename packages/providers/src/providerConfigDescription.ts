// Shared secret-free adapter-configuration introspection helpers. The result
// is diagnostics/replay metadata only; it must never carry credentials.

import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";

/** Delegate configuration description through a transparent provider wrapper
 * while recording the wrapper in composition order. */
export function describeWrappedProviderConfiguration(
  provider: ChatProvider,
  wrapper: string,
): () => Record<string, unknown> {
  return () => {
    const inner = provider.describeConfiguration?.() ?? {
      provider: provider.name,
      defaultModel: provider.defaultModel,
      smallModel: provider.smallModel,
    };
    const prior = Array.isArray(inner.wrappers)
      ? inner.wrappers.filter((w): w is string => typeof w === "string")
      : [];
    return { ...inner, wrappers: [...prior, wrapper] };
  };
}

export function headerKeys(headers: Record<string, string>): string[] {
  return Object.keys(headers).sort();
}
