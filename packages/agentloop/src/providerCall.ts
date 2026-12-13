// Prepared provider-call resolution shared by the agent loop. The identity
// check is the safety boundary: metadata is authoritative only for the exact
// adapter generation it was prepared with.

import type { ChatProvider, PreparedProviderCall } from "@codepilot/contracts/chatProvider.js";
import { resolveWireModel } from "@codepilot/providers/virtualModels.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";

export function boundProviderCall(
  deps: AgentDeps,
  provider: ChatProvider | undefined,
): PreparedProviderCall | undefined {
  return deps.providerCall?.adapter === provider ? deps.providerCall : undefined;
}

export function boundWireModel(
  deps: AgentDeps,
  provider: ChatProvider | undefined,
): string {
  return boundProviderCall(deps, provider)?.wireModel ??
    resolveWireModel(deps.config, provider?.defaultModel ?? deps.config.model ?? "");
}
