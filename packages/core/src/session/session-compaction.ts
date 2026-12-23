// Context economics for a Session: compaction precompute/reuse, checkpoints,
// memory pipeline/recall, cache warming, and the auto-compact breaker.

import { buildProviderMessages} from "@codepilot/agentloop/agent-messages.js";
import type { CheckpointHook } from "@codepilot/context/checkpoints.js";
import { buildProviderToolDefs, decideLazyMcp } from "@codepilot/agentloop/toolSelection.js";
import { cacheTtlMs, decideCacheWarm } from "@codepilot/context/cacheWarmer.js";
import type { CacheFriendlySummaryPrefix, CompactionOptions, CompactionResult } from "@codepilot/context/compaction.js";
import {
  compact,
  defaultKeepRecentTokens,
  estimateEventTokens,
  mergeCompactInstructions,
  PROVIDER_INPUT_COMPACTION_RATIO,
  resolveCompactionPolicy,
  PRECOMPUTED_TAIL_SHARE,
  PRECOMPUTE_MAX_FAILURES,
} from "@codepilot/context/compaction.js";
import { droppedFileArtifacts, droppedFilePaths, renderRestoredFiles } from "@codepilot/context/compactionRestore.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import { contextWindowKnown } from "./compactionBind.js";
import { emitCompactionDiagnostic } from "./compactionDiagnostics.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import { readCompactInstructions } from "@codepilot/memory/memory.js";
import { extractSessionMemory, type MemoryConsolidationConfig, maybeConsolidateMemory } from "@codepilot/memory/memoryConsolidation.js";
import { recallRelevantMemoriesDetailed } from "@codepilot/memory/memoryRecall.js";
import { assertPathAllowedAsync } from "@codepilot/sandbox/sandbox.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { resolveDeferredWire } from "@codepilot/toolkernel/wirePolicy.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import type { HookEventName as _HEN } from "@codepilot/contracts/hooks.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import {
  buildCheckpointSnapshot,
  readCheckpoint,
  writeCheckpointFromSnapshot,
} from "@codepilot/context/checkpoints.js";
import { CHECKPOINT_BELOW_COMPACTION_RATIO, DEFAULT_AUTOCOMPACT_MAX_FAILURES } from "./session-helpers.js";
import { prepareCall, callTitleModel, deriveTitleFromText, isWeakTitleSource, sanitizeTitle } from "./session-utils.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

/** Precomputed background-compaction cache: the sealed run result plus the
 * tail-tolerance metadata needed to splice the prefix in front of a live
 * tail that advanced since precompute time. */
export type PrecompactCache = {
  fingerprint: string;
  result: CompactionResult;
  /** Events the summary dropped (`result.droppedRange.to`); undefined when
   * the run dropped nothing, in which case only exact-fingerprint reuse
   * applies. */
  cutoff?: number;
  /** host.events.length at precompute time. */
  preLen: number;
  /** Type+id sequence hash of events[0:cutoff] at precompute time — stable
   * across pruning (which rewrites bodies, not identity), voided by any
   * mid-history compaction. */
  prefixHash: string;
  /** The compaction prefix (summary event + carried ledger/plan/pins) with
   * the precompute-era tail stripped: `result.events` minus the trailing
   * `preLen - cutoff` verbatim events. Spliced in front of the LIVE tail
   * on tail-tolerant reuse. */
  replacement: Event[];
} | null;

interface CompactionEconomyHost {
  providerOverride?: import("@codepilot/contracts/chatProvider.js").ChatProvider;
  id: string;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  mode: AgentMode;
  events: Event[];
  hooks: HookEngine;
  toolRegistry: ToolRegistry;
  sandboxResolution: unknown;
  title: string | null;
  disposed: boolean;
  precompact: PrecompactCache;
  precompactInFlight: boolean;
  precompactAbort: AbortController | null;
  /** Background-summary failures since the last foreground compaction —
   * counted apart from compactFailStreak, which guards the foreground path. */
  precomputeFailures?: number;
  autoCompactDisabled: boolean;
  compactFailStreak: number;
  compactInstructionsCache: string | null | undefined;
  memoryIndexDirty: boolean;
  memoryPipelineInFlight: boolean;
  cacheTurns: Array<{ at: number }>;
  cacheWarmTimer: ReturnType<typeof setTimeout> | null;
  cacheWarmAbort: AbortController | null;
  cacheWarmContinuationProb: number;
  checkpointHook: CheckpointHook | null;
  pendingCheckpoint: Promise<void> | null;
  recallSessionChars: number;
  cancelController: AbortController | null;
  systemPromptCache: { staticPrefix: string; stableContext?: string; full: string } | null;
  advertisedToolNames: Set<string>;
  activatedToolNames: Set<string>;
  foldedToolResultStubs: Map<string, string> | undefined;
  lastPersistedLinkId: string | undefined;
  lastProviderInputTokens: number;
  contextAnchor: { input: number; eventCount: number } | null;
  compactedDroppedPaths: Set<string>;
  redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
  effectiveContextTokens(fallback: number): number;
  maybeCompact(opts?: { force?: boolean; focus?: string; trigger?: CompactionDiagnosticTrigger }): Promise<void>;
  notify(e: Event): void;
  persistEvent?(e: Event): Promise<void>;
  meta: { setTitle(title: string): Promise<void> };
}

export async function recallRelevantMemories(host: CompactionEconomyHost, query: string): Promise<string | null> {
  if (host.config.autoMemoryEnabled === false) return null;
  if (host.config.memory?.autoRecall === false) return null;
  if (!query || query.trim().length === 0) return null;
  try {
    const alreadyRead = new Set<string>();
    for (const e of host.events) {
      if (e.type === "tool_call" && (e as { name?: string }).name === "read_file") {
        const p = (e as { input?: { path?: string } }).input?.path;
        if (typeof p === "string") alreadyRead.add(p);
      }
    }
    const result = await recallRelevantMemoriesDetailed({
      provider: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      smallModel: host.config.smallModel,
      cwd: host.cwd,
      query,
      recallMax: host.config.memory?.recallMax,
      alreadyRead,
      sessionBytesUsed: host.recallSessionChars,
      signal: host.cancelController?.signal,
    });
    if (!result) return null;
    host.recallSessionChars += result.attachedChars;
    return result.block;
  } catch {
    return null;
  }
}

/**
 * If the last provider input (or a usage event on a resumed transcript)
 * already nears the configured window, force compaction before sending.
 */
export async function ensureContextUnderWindow(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoCompact === false) return;
  // Native mode delegates compaction to the server: local summary compaction
  // must never rewrite the same history the adopted window stands for.
  if (host.config.nativeCompaction) return;
  const window =
    host.config.contextWindow ?? lookupContextWindow(host.model).contextWindow;
  if (host.lastProviderInputTokens <= 0) {
    for (let i = host.events.length - 1; i >= 0; i--) {
      const e = host.events[i]!;
      if (
        e.type === "usage" &&
        !e.rollup &&
        typeof e.usage?.input === "number" &&
        e.usage.input > 0
      ) {
        // Pressure must measure the WHOLE prompt, not just the full-price
        // lane: in a warm-cache session `input` is only the new-token delta
        // while the cached bulk still occupies the window. Sum all lanes
        // (post-normalization they never overlap).
        const promptTotal =
          (e.usage.input ?? 0) + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0);
        host.lastProviderInputTokens = promptTotal;
        host.contextAnchor = { input: promptTotal, eventCount: i + 1 };
        break;
      }
    }
  }
  // Use the hybrid estimate so events appended after the last measurement
  // (e.g. a large tool_result produced this turn) count toward the trigger —
  // otherwise a single oversize result could blow the window before the next
  // measured response ever updates the anchor.
  const effective = host.effectiveContextTokens(host.lastProviderInputTokens);
  if (effective >= Math.floor(window * PROVIDER_INPUT_COMPACTION_RATIO)) {
    await host.maybeCompact({ force: true, trigger: "usage-pressure" });
  }
}

/** Cheap content fingerprint of the live transcript. Pre-compaction results
 * are keyed by this so a cached summary is only reused when the exact
 * history it summarised is still current — a changed fingerprint discards
 * the cache and falls back to synchronous compaction. */
export function historyFingerprint(host: CompactionEconomyHost): string {
  return `${host.events.length}:${host.lastPersistedLinkId ?? ""}`;
}

/** Stability hash over the type+identity sequence of the given events.
 * Pruning truncates bodies but never reorders, removes, or re-ids events, so
 * the hash survives it; any mid-history compaction rewrites the sequence and
 * voids it. Not a content hash — purely "is this the same event sequence". */
export function eventSequenceHash(events: readonly Event[]): string {
  let h = 0;
  for (const e of events) {
    const rec = e as unknown as Record<string, unknown>;
    const s = `${e.type}:${typeof rec.id === "string" ? rec.id : ""}:${typeof rec.nodeId === "string" ? rec.nodeId : ""}|`;
    for (let i = 0; i < s.length; i++) {
      h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    }
  }
  return String(h);
}

/** Everything a pre-compaction result depends on besides the history itself.
 * Instructions shape the summary text; the small model IS the summariser; the
 * shrink rung sizes the target. A cache keyed by history alone would reuse a
 * summary computed under stale instructions or the wrong escalation depth. */
export function precomputeKey(host: CompactionEconomyHost, extraInstructions: string | undefined): string {
  return [
    historyFingerprint(host),
    extraInstructions ?? "",
    host.config.smallModel ?? host.model,
    String(host.compactFailStreak),
  ].join("|");
}

/** Run `compact()` for the given trigger, reusing a valid turn-boundary
 * pre-computation when its fingerprint still matches the current history. */
function buildCacheFriendlySummaryPrefix(host: CompactionEconomyHost): CacheFriendlySummaryPrefix | undefined {
  // The prefix is built regardless of which model will summarize: when the
  // summariser is the conversation model the provider cache is warm, and when
  // it is the small model the verbatim replay still beats a lossy serialized
  // transcript on fidelity. The size guard lives in the caller.
  const sp = host.systemPromptCache;
  const systemPromptBlocks =
    sp?.staticPrefix && sp.stableContext ? [sp.staticPrefix, sp.stableContext] : undefined;
  const lazyMcp = decideLazyMcp(
    host.toolRegistry.all().filter((t) => t.source === "mcp").length,
    host.config.mcpToolDiscovery,
    host.config.mcpLazyThreshold,
  );
  const tools = buildProviderToolDefs(host.toolRegistry, host.mode, {
    lazyMcp,
    model: host.model,
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
    previouslyAdvertised: host.advertisedToolNames,
    activatedToolNames: host.activatedToolNames,
    deferredWire: resolveDeferredWire(host.config),
  });
  const messages = buildProviderMessages(host.events, [], "", undefined, {
    stubMemo: host.foldedToolResultStubs,
  });
  return {
    messages,
    systemPrompt: sp?.full,
    systemPromptBlocks,
    tools,
    promptCacheKey: host.id,
  };
}

/** Verbatim tail kept by summary compaction: 15% of the model window,
 * never below 8k, so the active exchange survives the cut. */
function compactionKeepRecentTokens(host: CompactionEconomyHost): number {
  return defaultKeepRecentTokens(
    host.config.contextWindow ?? lookupContextWindow(host.model).contextWindow,
  );
}

export async function runCompaction(
  host: CompactionEconomyHost,
  trigger: number,
  force: boolean,
  extraInstructions?: string,
  hasFocus?: boolean,
): Promise<CompactionResult> {
  const cached = host.precompact;
  host.precompact = null;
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
    const nonHistoryKey = (extraInstructions ?? "") + "|" + (host.config.smallModel ?? host.model) + "|" + String(host.compactFailStreak);
    const cachedNonHistory = cached.fingerprint.split("|").slice(1).join("|");
    if (
      cached.cutoff !== undefined &&
      cachedNonHistory === nonHistoryKey &&
      host.events.length >= cached.preLen &&
      eventSequenceHash(host.events.slice(0, cached.cutoff)) === cached.prefixHash
    ) {
      const tail = host.events.slice(cached.cutoff);
      const spliced = [...cached.replacement, ...tail];
      if (estimateEventTokens(spliced, estimateTokens) < trigger) {
        return {
          events: spliced,
          summary: cached.result.summary,
          foldedCount: cached.result.foldedCount,
          droppedRange: cached.result.droppedRange,
        };
      }
    }
  }
  return compact(host.events, {
    contextWindow: trigger,
    keepRecentTokens: compactionKeepRecentTokens(host),
    shrinkRung: host.compactFailStreak,
    force,
    summariser: host.providerOverride ?? prepareCall(host.config, "small").adapter,
    summaryModel: host.config.smallModel ?? host.model,
    extraInstructions,
    cacheFriendlyPrefix: buildCacheFriendlySummaryPrefix(host),
    // User cancel (Esc) abandons a foreground compaction wait — the session
    // simply continues uncompacted and the next trigger tries again.
    signal: host.cancelController?.signal,
  } as CompactionOptions);
}

/** Load the project's `## Compact Instructions` section (CODEPILOT.md /
 * AGENTS.md / CLAUDE.md), session-cached and invalidated on memory change. */
export async function loadCompactInstructions(host: CompactionEconomyHost): Promise<string | undefined> {
  if (host.compactInstructionsCache === undefined) {
    try {
      const walkToHome = host.config.memory?.walkToHome === true;
      host.compactInstructionsCache =
        (await readCompactInstructions(host.cwd, { walkToHome })) ?? null;
    } catch {
      host.compactInstructionsCache = null;
    }
  }
  return host.compactInstructionsCache ?? undefined;
}

/** Turn-boundary pre-compaction (best practice: compact at the natural pause
 * between turns, not mid-turn). After a turn ends with tokens over a soft
 * threshold — below the hard trigger, so `maybeCompact` did NOT fire — this
 * compacts in the background while the user reads the answer, and caches the
 * result keyed by the current history fingerprint. */
export async function precomputeCompaction(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoCompact === false) return;
  if (host.config.nativeCompaction) return;
  // Honour the circuit breaker: when auto-compaction is tripped, do not spend
  // the small model on a background summary either.
  if (host.autoCompactDisabled) return;
  if ((host.precomputeFailures ?? 0) >= PRECOMPUTE_MAX_FAILURES) return;
  if (host.precompactInFlight) return;
  if (!contextWindowKnown(host.config, host.model)) return;
  const modelWindow = lookupContextWindow(host.model);
  const modelCaps = capabilitiesForModel(host.config, host.model);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  if (host.precompact) {
    // A held summary ages as the tail grows past it. Past the tail share it
    // is stale — drop it so this pass re-anchors at the current end instead
    // of blocking refresh until a reuse that will no longer fit.
    const held = host.precompact;
    // A run that dropped nothing is reuseable only by exact fingerprint —
    // pointless to hold once the history moves at all, so refresh it too.
    if (held.cutoff === undefined) {
      host.precompact = null;
    } else {
      const triggerGuess = resolveCompactionPolicy({
        window,
        thresholdFraction: host.config.compactionThreshold,
        maxTokens: host.config.maxTokens,
        maxOutputTokens: modelWindow.maxOutputTokens,
        ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
          ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
          : {}),
      }).hardTrigger as number;
      const tailTokens = estimateEventTokens(host.events.slice(held.cutoff), estimateTokens);
      if (tailTokens < Math.floor(triggerGuess * PRECOMPUTED_TAIL_SHARE)) return;
      host.precompact = null;
    }
  }
  // Shared geometry: `softTrigger` starts a bit below `hardTrigger` so we
  // pre-compact one turn early, based on `hardTrigger` (not the raw window) so
  // a small window with a large output reserve can't invert the band. Never
  // pre-compute once at or past the hard trigger — maybeCompact handles that
  // synchronously.
  const policy = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
      : {}),
  });
  const { hardTrigger, softTrigger } = policy;
  const tokens = estimateEventTokens(host.events, estimateTokens);
  if (tokens < softTrigger || tokens >= hardTrigger) return;
  // TTL gate: only spend the small model while the latest
  // prompt-cache entry still has >30s of life left.
  const CACHE_MARGIN_MS = 30_000;
  const ttl = cacheTtlMs(host.model, host.config.promptCache?.ttl);
  if (ttl && host.cacheTurns.length > 0) {
    const last = host.cacheTurns[host.cacheTurns.length - 1]!;
    const remaining = ttl - (Date.now() - last.at);
    if (remaining <= CACHE_MARGIN_MS) return;
  }
  // Don't pre-compact through a PreCompact hook that would block it anyway.
  // Pre-computation is the auto path: fold in the project `## Compact
  // Instructions` (no per-invocation focus here) so the cached summary matches
  // what the auto `runCompaction` would produce.
  const projectInstructions = await loadCompactInstructions(host);
  const pre = await host.hooks
    .runPreCompact("auto", projectInstructions)
    .catch(() => ({ action: "allow" as const, warnings: [] }));
  if (pre.action === "block") return;
  const extraInstructions = mergeCompactInstructions({
    project: projectInstructions,
    hook: (pre as { additionalInstructions?: string }).additionalInstructions,
  });
  host.precompactInFlight = true;
  // Dedicated controller (cacheWarm pattern): supersede/dispose aborts the
  // background summary rather than letting it leak past its usefulness.
  const abort = new AbortController();
  host.precompactAbort = abort;
  const fingerprint = precomputeKey(host, extraInstructions);
  try {
    const result = await compact(host.events, {
      contextWindow: hardTrigger,
      keepRecentTokens: compactionKeepRecentTokens(host),
      force: true,
      shrinkRung: host.compactFailStreak,
      summariser: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      summaryModel: host.config.smallModel ?? host.model,
      extraInstructions,
      cacheFriendlyPrefix: buildCacheFriendlySummaryPrefix(host),
      signal: abort.signal,
    } as CompactionOptions);
    // Only keep it if the history hasn't moved under us while summarising.
    // A result whose summary failed (hard-trim fallback) is never staged:
    // reusing it would apply the degraded trim AND block the fresh retry a
    // transient summariser failure deserves.
    if (!result.summaryFailure && result.events !== host.events && precomputeKey(host, extraInstructions) === fingerprint) {
      const cutoff = result.droppedRange?.to;
      const preLen = host.events.length;
      // The result is [replacement prefix, ...verbatim tail of preLen-cutoff
      // events]. Parting them here lets the tolerant reuse splice the prefix
      // in front of the LIVE tail instead of the frozen one.
      const replacement = cutoff !== undefined
        ? result.events.slice(0, result.events.length - (preLen - cutoff))
        : [];
      host.precompact = {
        fingerprint,
        result,
        cutoff,
        preLen,
        prefixHash: cutoff !== undefined ? eventSequenceHash(host.events.slice(0, cutoff)) : "",
        replacement,
      };
      host.precomputeFailures = 0;
    } else {
      emitCompactionDiagnostic(host, {
        trigger: "precompute",
        phase: result.summaryFailure ? "summarize" : "unknown",
        implementation: "local-summary",
        reason: result.summaryFailure
          ? `background summary failed; result discarded: ${result.summaryFailure.detail}`
          : "background pre-compaction became stale before it could be reused",
        tokensBefore: tokens,
        tokensAfter: tokens,
        cachePreserved: true,
        ...(result.level ? { fallbackLevel: result.level } : {}),
        ...(result.summaryFailure ? { summaryFailure: result.summaryFailure } : {}),
        ...(result.rungs ? { rungs: result.rungs } : {}),
      });
      host.precomputeFailures = (host.precomputeFailures ?? 0) + 1;
    }
  } catch (err) {
    /* best-effort: a failed pre-compaction just means the next turn blocks */
    emitCompactionDiagnostic(host, {
      trigger: "precompute",
      phase: "unknown",
      implementation: "local-summary",
      reason: `background pre-compaction error: ${err instanceof Error ? err.message : String(err)}`,
      tokensBefore: tokens,
      tokensAfter: tokens,
      cachePreserved: true,
    });
    host.precomputeFailures = (host.precomputeFailures ?? 0) + 1;
  } finally {
    host.precompactInFlight = false;
    if (host.precompactAbort === abort) host.precompactAbort = null;
  }
}

/** Abort any in-flight background pre-compaction (superseded by a newer one
 * or the session is disposing). Mirrors cancelCacheWarm. */
export function cancelPrecompact(host: CompactionEconomyHost): void {
  if (host.precompactAbort) {
    host.precompactAbort.abort();
    host.precompactAbort = null;
  }
}

/**
 * Background memory pipeline: extract durable notes from this session, then
 * consolidate drafts into project memory when the dual gate fires. Guarded so
 * at most one run is in flight; fully fail-soft.
 */
export async function runMemoryPipeline(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoMemoryEnabled === false) return;
  if (host.memoryPipelineInFlight) return;
  host.memoryPipelineInFlight = true;
  try {
    const cfg: MemoryConsolidationConfig = {
      enabled: true,
      minHoursBetweenConsolidation: host.config.memoryConsolidationMinHours,
      minDraftsForConsolidation: host.config.memoryConsolidationMinDrafts,
    };
    const deps = {
      cwd: host.cwd,
      provider: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      model: host.config.smallModel,
      config: cfg,
      redactPatterns: host.redactPatterns,
    };
    // Do not auto-extract every turn (default off). Existing drafts can
    // still consolidate when the dual gate fires.
    if (host.config.memory?.autoExtract === true) {
      await extractSessionMemory(host.events, deps).catch(() => 0);
    }
    const consolidated = await maybeConsolidateMemory(deps).catch(() => false);
    // A consolidation rewrote MEMORY.md; mark the index stale so the next
    // turn rebuilds the system prompt with the updated memory.
    if (consolidated) {
      host.memoryIndexDirty = true;
      // A memory rewrite may add/change a `## Compact Instructions` section.
      host.compactInstructionsCache = undefined;
    }
  } catch {
    /* fail-soft: memory consolidation never blocks the session */
  } finally {
    host.memoryPipelineInFlight = false;
  }
}

/** Cancel any pending prompt-cache warm (next real turn supersedes it, or
 * the session is disposed). */
export function cancelCacheWarm(host: CompactionEconomyHost): void {
  if (host.cacheWarmTimer) {
    clearTimeout(host.cacheWarmTimer);
    host.cacheWarmTimer = null;
  }
  if (host.cacheWarmAbort) {
    host.cacheWarmAbort.abort();
    host.cacheWarmAbort = null;
  }
}

/**
 * Schedule a cost-gated prompt-cache warm for the turn's exact request. The
 * agent hands us the prefix size + a faithful 1-token replay closure; we
 * decide via `decideCacheWarm` whether the expected savings beat the warm's
 * own cost, and if so fire the replay at ~90% of the cache TTL. Fire-and-
 * forget and fully fail-soft.
 */
export function scheduleCacheWarm(
  host: CompactionEconomyHost,
  candidate: {
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  },
): void {
  // A new candidate supersedes any pending one.
  cancelCacheWarm(host);
  if (host.config.cacheWarming !== true) return; // opt-in
  const decision = decideCacheWarm({
    model: host.model,
    ttlMs: cacheTtlMs(host.model, host.config.promptCache?.ttl),
    prefixTokens: candidate.prefixTokens,
    continuationProbability: host.cacheWarmContinuationProb,
    // A budget-derived thinking block changes with max_tokens; capping output
    // at 1 would write a different cache entry, so refuse to warm then.
    replayWouldDiffer:
      (host.config.thinkingBudget ?? 0) > 0 || host.config.reasoningEffort !== undefined,
  });
  if (!decision.warm) return;
  const abort = new AbortController();
  host.cacheWarmAbort = abort;
  host.cacheWarmTimer = setTimeout(() => {
    host.cacheWarmTimer = null;
    if (abort.signal.aborted || host.disposed) return;
    void candidate.replay(abort.signal).catch(() => undefined);
  }, decision.delayMs);
  // Don't keep the process alive just to warm a cache.
  host.cacheWarmTimer.unref?.();
}

/** List (paths only) the last N files the dropped turns touched. Bodies are
 * not re-embedded — the model re-reads the history archive on demand. */
export async function restoreDroppedFiles(
  host: CompactionEconomyHost,
  dropped: Event[],
  retained: Event[],
  _window: number,
): Promise<string> {
  const maxFiles = host.config.compactRestoreFiles ?? 5;
  if (maxFiles <= 0) return "";
  try {
    const paths = droppedFilePaths(dropped, retained, host.cwd);
    if (paths.length === 0) return "";
    for (const p of paths) host.compactedDroppedPaths.add(p);
    const artifactRefs = droppedFileArtifacts(dropped, host.cwd);
    const { text } = await renderRestoredFiles(paths, {
      cwd: host.cwd,
      maxFiles,
      canRead: async (p) => (await assertPathAllowedAsync(p, "read", host.sandboxResolution as never, host.cwd)).ok,
      artifactRefs,
    });
    return text;
  } catch {
    return "";
  }
}

/** Record a failed auto/manual compaction and trip the breaker at the limit. */
export function recordCompactionFailure(host: CompactionEconomyHost, trigger: number, reason: string, force: boolean): void {
  host.compactFailStreak++;
  const limit = host.config.autoCompactMaxConsecutiveFailures ?? DEFAULT_AUTOCOMPACT_MAX_FAILURES;
  if (!force && host.compactFailStreak >= limit) {
    tripAutoCompactBreaker(host, `compaction failing (${reason})`, {
      streak: host.compactFailStreak,
      before: trigger,
      after: trigger,
    });
  }
}

/** Disable auto-compaction for the rest of the session and surface why. A
 * manual `/compact` can still run and re-enable auto if it gets back under
 * budget. */
export function tripAutoCompactBreaker(
  host: CompactionEconomyHost,
  reason: string,
  detail: { streak: number; before: number; after: number },
): void {
  if (host.autoCompactDisabled) return;
  host.autoCompactDisabled = true;
  // Drop any staged precompute so the breaker also halts background summary.
  host.precompact = null;
  host.notify(withRecoveryHint({
    type: "error",
    message:
      `Auto-compaction disabled: ${reason}. Run /compact manually, trim the ` +
      `conversation, or raise the context budget. (streak ${detail.streak}, ` +
      `tokens ${detail.before}→${detail.after})`,
    recoverable: true,
  }));
}

export async function maybeCheckpoint(host: CompactionEconomyHost): Promise<void> {
  if (!host.checkpointHook) return;
  // Checkpoint trigger must sit strictly below the compaction hard trigger on
  // every config, else compaction fires first and snapshots already-summarised
  // history. Derive the threshold from `resolveCompactionPolicy` (clamped below
  // `hardTrigger`) so the ordering holds regardless of `outputReserve`.
  const modelWindow = lookupContextWindow(host.model);
  const modelCaps = capabilitiesForModel(host.config, host.model);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  const { hardTrigger } = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
      : {}),
  });
  const threshold = Math.max(
    2_000,
    Math.floor(hardTrigger * CHECKPOINT_BELOW_COMPACTION_RATIO),
  );
  const trigger = host.checkpointHook.check(host.events, {
    tokenThreshold: threshold,
    turnsThreshold: 6,
  });
  if (!trigger.shouldCheckpoint) return;
  // One background checkpoint at a time: the slow part is a small-model
  // round trip, and two concurrent writes would race on the same file. A
  // trigger that arrives while one is in flight is dropped; the next turn
  // re-evaluates and re-triggers if still warranted.
  if (host.pendingCheckpoint) return;

  // Build the snapshot NOW, on the hot path, so it captures the transcript
  // at this exact turn boundary (pre-compaction — see the threshold math
  // above). The snapshot is plain data, so the live `host.events` may keep
  // mutating while the background write runs without corrupting it.
  const snapshot = buildCheckpointSnapshot(host.events);
  // Advance the cursor immediately: the content is already captured, so the
  // next turn must treat this boundary as checkpointed even while the disk
  // write is still in flight. This prevents a re-trigger loop and keeps the
  // checkpoint≤compaction ordering (a later compaction cannot "un-take" it).
  host.checkpointHook.hasCheckpoint = true;
  host.checkpointHook.lastCheckpointAt = host.events.length;

  const summariser = prepareCall(host.config, "small").adapter;
  const summaryModel = host.config.smallModel;
  // Fire-and-forget the distillation + write. Tracked by `pendingCheckpoint`
  // so `dispose()` can await a clean shutdown; failures are fail-soft.
  host.pendingCheckpoint = (async () => {
    try {
      const result = await writeCheckpointFromSnapshot(host.cwd, host.id, snapshot, {
        tokenThreshold: threshold,
        turnsThreshold: 6,
        summariser,
        summaryModel,
      });
      // Adopt the checkpoint header as the session title when none is set —
      // the checkpoint now carries the canonical title.
      if (!host.title && result.bytes > 0) {
        const cp = await readCheckpoint(host.cwd, host.id);
        const m = cp?.match(/^#\s+Checkpoint for (.+)$/m);
        if (m && m[1] && m[1].length <= 60) {
          host.title = m[1];
        }
      }
    } catch (err) {
      process.stderr.write(
        `[session] checkpoint write failed: ${(err as Error).message}\n`
      );
    } finally {
      host.pendingCheckpoint = null;
    }
  })();
}

/** Produce a short title for the session. Tries the small model first,
 * then falls back to a deterministic prefix of the first user text. */
export async function refreshTitle(host: CompactionEconomyHost, firstUserText: string): Promise<void> {
  if (isWeakTitleSource(firstUserText)) return;
  const fallback = deriveTitleFromText(firstUserText);
  if (!fallback || fallback === "(untitled)") return;
  let candidate: string | null = null;
  try {
    const provider = host.providerOverride ?? prepareCall(host.config, "small").adapter;
    candidate = await callTitleModel(provider, firstUserText, host.config.smallModel);
  } catch {
    /* ignore */
  }
  const title = sanitizeTitle(candidate ?? "") ?? sanitizeTitle(fallback) ?? fallback;
  if (title && title !== "(untitled)" && !isWeakTitleSource(title)) {
    await host.meta.setTitle(title);
  }
}
