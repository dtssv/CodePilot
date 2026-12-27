// Prepared provider-call resolution shared by the agent loop. The identity
// check is the safety boundary: metadata is authoritative only for the exact
// adapter generation it was prepared with.

import type { ChatProvider, PreparedProviderCall } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { resolveWireModel } from "@codepilot/providers/virtualModels.js";

export function boundProviderCall(deps: AgentDeps, provider: ChatProvider | undefined): PreparedProviderCall | undefined {
  return deps.providerCall?.adapter === provider ? deps.providerCall : undefined;
}

export function boundWireModel(deps: AgentDeps, provider: ChatProvider | undefined): string {
  return boundProviderCall(deps, provider)?.wireModel ?? resolveWireModel(deps.config, provider?.defaultModel ?? deps.config.model ?? "");
}

export interface BoundProviderProvenance {
  model: string;
  provider?: string | undefined;
  endpoint?: string | undefined;
}

/** Resolve the provenance stamped on an assistant turn and compared when
 * replaying reasoning: wire model + provider adapter identity + endpoint. */
export function boundProviderProvenance(deps: AgentDeps, provider: ChatProvider | undefined): BoundProviderProvenance {
  const model = boundWireModel(deps, provider);
  const providerName = provider?.name ?? deps.config.provider;
  let endpoint: string | undefined;
  try {
    const desc = provider?.describeConfiguration?.();
    if (desc && typeof desc.baseURL === "string" && desc.baseURL.length > 0) endpoint = desc.baseURL;
  } catch {
    /* diagnostics are optional; provenance degrades to provider+model */
  }
  return {
    model,
    ...(providerName ? { provider: providerName } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}
