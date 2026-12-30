// Compaction execution, summary prefix construction, and instruction loading.

import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { buildProviderToolDefs, decideLazyMcp } from "@codepilot/agentloop/toolSelection.js";
import type { Event } from "@codepilot/contracts/events.js";
import {
  applyToolResultPruneOverlays,
  type CacheFriendlySummaryPrefix,
  type CompactionOptions,
  type CompactionResult,
  compact,
  defaultKeepRecentTokens,
  estimateEventTokens,
  splitCachedSystemPrompt,
} from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import { readCompactInstructions } from "@codepilot/memory/memory.js";
import { prepareCall } from "../sessionUtils.js";
import { mediaPreflightPolicyForHost } from "../mediaAccounting.js";
import { reasoningReplayPolicyForHost } from "../reasoningPolicy.js";
import { recordAuxiliaryUsage } from "../auxiliaryUsage.js";
import { eventSequenceHash, precomputeKey } from "./keys.js";
import { resolveCompactionProvenance } from "./provenance.js";
import { contextWindowKnown } from "./trigger.js";
import type { CompactionEconomyHost } from "./types.js";

export function buildCacheFriendlySummaryPrefix(
  host: CompactionEconomyHost,
  events: readonly Event[] = host.events,
): CacheFriendlySummaryPrefix | undefined {
  // The prefix is built regardless of which model will summarize: when the
  // summariser is the conversation model the provider cache is warm, and when
  // it is the small model the verbatim replay still beats a lossy serialized
  // transcript on fidelity.
  const cachedSystem = splitCachedSystemPrompt(host.systemPromptCache);
  const lazyMcp = decideLazyMcp(host.toolRegistry.all().filter((t) => t.source === "mcp").length, host.config.mcpToolDiscovery, host.config.mcpLazyThreshold);
  const tools = buildProviderToolDefs(host.toolRegistry, host.mode, {
    lazyMcp,
    model: host.model,
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
    previouslyAdvertised: host.advertisedToolNames,
    activatedToolNames: host.activatedToolNames,
    deferredWire: resolveDeferredWire(host.config),
  });
  const summaryModel = host.config.smallModel ?? host.model;
  let summariser = host.providerOverride;
  if (!summariser) {
    try {
      summariser = prepareCall(host.config, "small").adapter;
    } catch {
      /* provenance can still be derived from config when adapter setup fails */
    }
  }
  const provenance = resolveCompactionProvenance({ config: host.config, model: summaryModel, provider: summariser });
  const mediaBounds = host.mediaBounds?.();
  const messages = buildProviderMessages(
    events,
    [],
    "",
    undefined,
    {
      ...provenance,
      reasoningReplay: reasoningReplayPolicyForHost(host),
      mediaPolicy: mediaPreflightPolicyForHost(host, provenance.model, provenance.provider ?? summariser?.name),
      ...(mediaBounds ? { mediaBounds } : {}),
    },
  );
  return {
    messages,
    ...cachedSystem,
    tools,
    promptCacheKey: host.id,
  };
}

/** Verbatim tail kept by summary compaction: 15% of the model window,
 * never below 8k, so the active exchange survives the cut. */
export function compactionKeepRecentTokens(host: CompactionEconomyHost, window: number): number {
  if (typeof host.config.contextWindow === "number" && host.config.contextWindow > 0) {
    return defaultKeepRecentTokens(host.config.contextWindow);
  }
  if (contextWindowKnown(host.config, host.model)) {
    const { modelWindow } = modelWindowFor(host);
    return defaultKeepRecentTokens(modelWindow.contextWindow);
  }
  // Unknown windows must not inherit the 200k catalog fallback: that would
  // keep a tail larger than the compact trigger and collapse every forced
  // shrink to the same message floor.
  return defaultKeepRecentTokens(window);
}

export async function runCompaction(
  host: CompactionEconomyHost,
  trigger: number,
  force: boolean,
  extraInstructions?: string,
  hasFocus?: boolean,
  mustShrink?: boolean,
): Promise<CompactionResult> {
  // Reuse a local background summary already in flight instead of launching a
  // duplicate summariser call against the same history.
  const pending = host.compactionState.inFlightPromise();
  if (pending && host.compactionState.inFlightKind() === "local") {
    await pending.catch(() => undefined);
  }
  const cached = host.compactionState.precompact();
  host.compactionState.setPrecompact(null);
  // A foreground run is a fresh cycle for the background failure budget.
  host.precomputeFailures = 0;
  if (cached && !cached.result.summaryFailure && !hasFocus) {
    if (cached.fingerprint === precomputeKey(host, extraInstructions)) {
      return cached.result;
    }
    // Tail-tolerant reuse (precompute-and-hold): the summary
    // covers events[0:cutoff], frozen at precompute time. Events since then —
    // the next user message and the turn in flight — land in the verbatim
    // tail, which compaction keeps anyway. Reuse is valid when the prefix
    // sequence is untouched (prune-safe, compaction-voiding) and the spliced
    // result still lands under the trigger; otherwise the tail grew past what
    // this summary can carry and a fresh cutoff is needed. Without this the
    // exact-fingerprint guard threw away every pre-computation the moment the
    // user typed the next message — the common case it existed for.
    const nonHistoryKey = `${extraInstructions ?? ""}|${host.config.smallModel ?? host.model}|${String(host.compactionState.failStreak())}`;
    const cachedNonHistory = cached.fingerprint.split("|").slice(1).join("|");
    if (
      cached.cutoff !== undefined &&
      cachedNonHistory === nonHistoryKey &&
      host.events.length >= cached.preLen &&
      eventSequenceHash(host.events.slice(0, cached.cutoff)) === cached.prefixHash
    ) {
      const tail = host.events.slice(cached.cutoff);
      // The cached prefix carries the tail-fold overlays; apply them to the
      // live tail so this splice matches what resume/liveTranscript rebuilds.
      const spliced = applyToolResultPruneOverlays([...cached.replacement, ...tail]);
      if (estimateEventTokens(spliced, estimateTokens, reasoningReplayPolicyForHost(host)) < trigger) {
        return {
          events: spliced,
          summary: cached.result.summary,
          foldedCount: cached.result.foldedCount,
          droppedRange: cached.result.droppedRange,
        };
      }
    }
  }
  const { modelWindow } = modelWindowFor(host);
  return compact(host.events, {
    contextWindow: trigger,
    keepRecentTokens: compactionKeepRecentTokens(host, trigger),
    reasoningReplay: reasoningReplayPolicyForHost(host),
    summaryMaxOutputTokens: modelWindow.maxOutputTokens,
    shrinkRung: host.compactionState.failStreak(),
    force,
    mustShrink: mustShrink === true,
    summariser: host.providerOverride ?? prepareCall(host.config, "small").adapter,
    summaryModel: host.config.smallModel ?? host.model,
    extraInstructions,
    cacheFriendlyPrefix: buildCacheFriendlySummaryPrefix(host),
    summaryPrefixForEvents: (events) => buildCacheFriendlySummaryPrefix(host, events),
    onAuxiliaryUsage: (record) => recordAuxiliaryUsage(host, "compaction", record.usage, record.model),
    // User cancel (Esc) abandons a foreground compaction wait — the session
    // simply continues uncompacted and the next trigger tries again.
    signal: host.cancelController?.signal,
  } as CompactionOptions);
}

/** Load the project's `## Compact Instructions` section (CODEPILOT.md /
 * AGENTS.md / CLAUDE.md), session-cached and invalidated on memory change. */
export async function loadCompactInstructions(host: CompactionEconomyHost): Promise<string | undefined> {
  if (host.compactionState.instructions() === undefined) {
    try {
      const walkToHome = host.config.memory?.walkToHome === true;
      host.compactionState.setInstructions((await readCompactInstructions(host.cwd, { walkToHome })) ?? null);
    } catch {
      host.compactionState.setInstructions(null);
    }
  }
  return host.compactionState.instructions() ?? undefined;
}

export function modelWindowFor(host: CompactionEconomyHost): {
  modelCaps: ReturnType<typeof capabilitiesForModel>;
  modelWindow: ReturnType<typeof lookupContextWindow>;
} {
  const modelCaps = capabilitiesForModel(host.config, host.model);
  return {
    modelCaps,
    modelWindow: lookupContextWindow(host.model, undefined, modelCaps),
  };
}

/** Turn-boundary pre-compaction (best practice: compact at the natural pause
 * between turns, not mid-turn). After a turn ends with tokens over a soft
 * threshold — below the hard trigger, so `maybeCompact` did NOT fire — this
 * compacts in the background while the user reads the answer, and caches the
 * result keyed by the current history fingerprint. */
