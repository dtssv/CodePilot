// Anthropic prompt-cache breakpoint planning. The adapter and replay
// reconstruction share this planner so exported diagnostics describe the same
// placement algorithm that the wire path executes.

import type { ProviderMessage, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { mergeConsecutiveRoles, markConversationCache, peelRuntimeContextMessages, toAnthropicMessage } from "./anthropicWire.js";

export const ANTHROPIC_CACHE_BREAKPOINT_CAP = 4;

export interface AnthropicCachePlacementConfig {
  enableCaching?: boolean | undefined;
  cacheControlOnTools?: boolean | undefined;
  cacheTtl?: "5m" | "1h" | undefined;
}

export interface AnthropicCachePlan {
  cacheControl: { type: "ephemeral"; ttl?: "1h" | undefined };
  systemParts: string[];
  systemMarks: ReadonlySet<number>;
  systemBreakpointCount: number;
  toolCached: boolean;
  historyBudget: number;
  fixedBreakpointCount: number;
}

/** Compute the fixed breakpoint budget before conversation-history marking. */
export function planAnthropicCacheBreakpoints(
  opts: Pick<StreamChatOptions, "systemPrompt" | "systemPromptBlocks" | "messages" | "tools">,
  config: AnthropicCachePlacementConfig = {},
): AnthropicCachePlan {
  const enableCaching = config.enableCaching ?? true;
  const cacheControlOnTools = config.cacheControlOnTools ?? true;
  const cacheControl = config.cacheTtl === "1h" ? { type: "ephemeral" as const, ttl: "1h" as const } : { type: "ephemeral" as const };
  const systemParts = opts.systemPromptBlocks?.filter((p) => p.trim().length > 0) ?? (opts.systemPrompt ? [opts.systemPrompt] : []);
  const { history: historyMessages } = peelRuntimeContextMessages(opts.messages);
  const systemCached = systemParts.length > 0 && enableCaching;
  const toolCached = !!opts.tools && opts.tools.length > 0 && enableCaching && cacheControlOnTools;
  const historyReserve = historyMessages.length > 0 ? 1 : 0;
  const systemBudget = Math.max(0, ANTHROPIC_CACHE_BREAKPOINT_CAP - (toolCached ? 1 : 0) - historyReserve);
  const systemBreakpointCount = systemCached ? Math.min(systemParts.length, systemBudget) : 0;
  const systemMarks = new Set<number>();
  if (systemBreakpointCount > 0) {
    systemMarks.add(systemParts.length - 1);
    for (let i = 0; i < systemParts.length && systemMarks.size < systemBreakpointCount; i++) {
      systemMarks.add(i);
    }
  }
  const fixedBreakpointCount = systemBreakpointCount + (toolCached ? 1 : 0);
  const historyBudget = Math.max(0, ANTHROPIC_CACHE_BREAKPOINT_CAP - fixedBreakpointCount);
  return {
    cacheControl,
    systemParts,
    systemMarks,
    systemBreakpointCount,
    toolCached,
    historyBudget,
    fixedBreakpointCount,
  };
}

/** Extract Anthropic cache placement knobs from a persisted provider-config
 * artifact. Unknown/missing values keep planner defaults; fallback chains use
 * the first Anthropic-capable entry because pre-content failover is rare and
 * the exported chain remains available for manual inspection. */
export function anthropicCachePlacementConfigFromProviderConfig(snapshot: unknown): AnthropicCachePlacementConfig {
  const root = snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot) ? (snapshot as Record<string, unknown>) : {};
  const adapter =
    root.adapterConfiguration !== null && typeof root.adapterConfiguration === "object" && !Array.isArray(root.adapterConfiguration)
      ? (root.adapterConfiguration as Record<string, unknown>)
      : root;
  const candidates =
    adapter.provider === "fallback" && Array.isArray(adapter.chain)
      ? adapter.chain.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v))
      : [adapter];
  const anthropic = candidates.find((v) => v.provider === "anthropic") ?? candidates[0];
  const cache =
    anthropic?.cache !== null && typeof anthropic?.cache === "object" && !Array.isArray(anthropic.cache)
      ? (anthropic.cache as Record<string, unknown>)
      : undefined;
  return cache
    ? {
        ...(typeof cache.enabled === "boolean" ? { enableCaching: cache.enabled } : {}),
        ...(typeof cache.controlOnTools === "boolean" ? { cacheControlOnTools: cache.controlOnTools } : {}),
        ...(cache.ttl === "1h" || cache.ttl === "5m" ? { cacheTtl: cache.ttl } : {}),
      }
    : {};
}

export interface AnthropicHistoryBreakpoint {
  messageIndex: number;
  blockIndex: number;
  blockType: unknown;
}

export interface AnthropicCacheBreakpointReconstruction {
  cap: number;
  count: number;
  systemIndexes: number[];
  toolIndex?: number | undefined;
  history: AnthropicHistoryBreakpoint[];
  runtimeNoteCount: number;
  historyMessageCount: number;
}

/** Reconstruct breakpoint placement in Anthropic wire coordinates without
 * performing transport. Message indexes refer to the merged Anthropic messages
 * array after runtime-context peeling and same-role merging. */
export function reconstructAnthropicCacheBreakpoints(
  call: Pick<StreamChatOptions, "systemPrompt" | "systemPromptBlocks" | "messages" | "tools">,
  config: AnthropicCachePlacementConfig = {},
): AnthropicCacheBreakpointReconstruction {
  const plan = planAnthropicCacheBreakpoints(call, config);
  const enableCaching = config.enableCaching ?? true;
  const { history, runtimeNotes } = peelRuntimeContextMessages(call.messages as ProviderMessage[]);
  const anthropicMessages = mergeConsecutiveRoles(history.map(toAnthropicMessage));
  if (runtimeNotes.length > 0) {
    anthropicMessages.push({
      role: "user",
      content: [{ type: "text", text: runtimeNotes.join("\n\n") }],
    });
  }
  markConversationCache(anthropicMessages, enableCaching, plan.cacheControl, plan.historyBudget);
  const historyMarks: AnthropicHistoryBreakpoint[] = [];
  for (let messageIndex = 0; messageIndex < anthropicMessages.length; messageIndex++) {
    const content = anthropicMessages[messageIndex]!.content;
    if (!Array.isArray(content)) continue;
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex] as Record<string, unknown>;
      if (block.cache_control) {
        historyMarks.push({ messageIndex, blockIndex, blockType: block.type });
      }
    }
  }
  return {
    cap: ANTHROPIC_CACHE_BREAKPOINT_CAP,
    count: plan.fixedBreakpointCount + historyMarks.length,
    systemIndexes: [...plan.systemMarks].sort((a, b) => a - b),
    ...(plan.toolCached && call.tools ? { toolIndex: call.tools.length - 1 } : {}),
    history: historyMarks,
    runtimeNoteCount: runtimeNotes.length,
    historyMessageCount: anthropicMessages.length,
  };
}
