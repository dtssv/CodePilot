// Prompt-cache warm-offer capture, extracted verbatim from runAgent. On a
// clean conversational end, offer this turn's exact request as a warm
// candidate: the session decides (cost-gated) whether to replay it with a
// 1-token output cap to keep the provider's cached prefix alive during the
// idle gap. The replay captures the SAME messages/tools/live-context just
// streamed — a faithful, drift-free replay — and never fires from here.

import { randomUUID } from "node:crypto";
import type { ProviderMessage, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { streamOnce } from "../streamOnce.js";

interface WarmOfferArgs {
  deps: AgentDeps;
  sawError: string | null;
  lastInputTokens: number;
  sendMessages: ProviderMessage[];
  providerTools: ProviderToolDef[];
  liveContext: string | undefined;
  wrapUpTrailingUser: string | undefined;
  lockToolsThisTurn: boolean;
}

/** Offer the turn's exact request as a cache-warm candidate. No-op when the
 * session did not install the hook, the turn errored, or there is no usage
 * baseline to gate the cost decision on. */
export function offerCacheWarm(args: WarmOfferArgs): void {
  const { deps } = args;
  if (!deps.onWarmableRequest || args.sawError || args.lastInputTokens <= 0) return;
  const warmMessages = args.sendMessages;
  const warmTools = args.providerTools;
  const warmContext = args.liveContext;
  const warmWrapUp = args.wrapUpTrailingUser;
  const warmToolChoice = args.lockToolsThisTurn ? ("none" as const) : undefined;
  deps.onWarmableRequest({
    prefixTokens: args.lastInputTokens,
    replay: async (signal: AbortSignal): Promise<void> => {
      const warmDeps: AgentDeps = {
        ...deps,
        signal,
        config: { ...deps.config, maxTokens: 1 },
      };
      // Drain the stream; a 1-token reply is enough to refresh the cache.
      for await (const _ of streamOnce(
        deps.provider,
        warmDeps,
        warmMessages,
        warmTools,
        `warm_${randomUUID()}`,
        {
          liveContext: warmContext,
          trailingUser: warmWrapUp,
          toolChoice: warmToolChoice,
        },
      )) {
        if (signal.aborted) break;
      }
    },
  });
}
