// Provider provenance resolution for compaction-side message construction.
// Mirrors the agent loop's boundProviderProvenance so reasoning replay rules
// stay identical when a summary or token count rebuilds the transcript.

import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { resolveWireModel } from "@codepilot/providers/virtualModels.js";

export interface CompactionProviderProvenance {
  model: string;
  provider?: string | undefined;
  endpoint?: string | undefined;
}

export function resolveCompactionProvenance(input: {
  config: CodepilotConfig;
  /** Model the provider call will carry. */
  model: string;
  /** Resolved adapter for the call, when available. */
  provider?: ChatProvider | undefined;
}): CompactionProviderProvenance {
  const { config, model, provider } = input;
  const wireModel = resolveWireModel({ ...config, model }, provider?.defaultModel ?? config.model ?? model);
  const providerName = provider?.name ?? config.provider;
  let endpoint: string | undefined;
  try {
    const desc = provider?.describeConfiguration?.();
    if (desc && typeof desc.baseURL === "string" && desc.baseURL.length > 0) endpoint = desc.baseURL;
  } catch {
    /* diagnostics are optional; provenance degrades to provider+model */
  }
  if (!endpoint && typeof config.baseURL === "string" && config.baseURL.length > 0) {
    endpoint = config.baseURL.replace(/\/+$/, "") || undefined;
  }
  return {
    model: wireModel,
    ...(providerName ? { provider: providerName } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}
