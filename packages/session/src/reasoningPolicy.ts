// Provider-aware reasoning replay policy for session-side token estimates.

import type { ReasoningReplayPolicy } from "@codepilot/contracts/chatProvider.js";
import {
  type CapabilityConfigShape,
  resolveConfiguredModelCapabilities,
  resolveReasoningReplayPolicy,
  resolveReasoningReplayPolicyForConfig,
} from "@codepilot/providers/activeProvider.js";

type ReasoningReplayCaps = { reasoningReplay?: ReasoningReplayPolicy | undefined };

interface ReasoningPolicyHost {
  model?: string | undefined;
  config: {
    model?: string | undefined;
    provider?: string | undefined;
    apiStyle?: "chat" | "responses" | undefined;
    bedrockApi?: "openai" | "messages" | undefined;
    baseURL?: string | undefined;
    providers?: CapabilityConfigShape<ReasoningReplayCaps>["providers"];
  };
  providerOverride?: Parameters<typeof resolveReasoningReplayPolicy>[0];
}

/** Resolve the active conversation provider's replay policy. */
export function reasoningReplayPolicyForHost(host: ReasoningPolicyHost): ReasoningReplayPolicy {
  const model = host.model ?? host.config.model;
  const override = resolveConfiguredModelCapabilities<ReasoningReplayCaps>(
    host.config as CapabilityConfigShape<ReasoningReplayCaps>,
    model,
  )?.reasoningReplay;
  if (override) return override;
  if (host.providerOverride) return resolveReasoningReplayPolicy(host.providerOverride);
  return resolveReasoningReplayPolicyForConfig(host.config as Parameters<typeof resolveReasoningReplayPolicyForConfig>[0], model);
}
