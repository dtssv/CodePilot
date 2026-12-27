// Background compaction precompute, window pressure guard, history keys, and title refresh.

import { cacheTtlMs } from "@codepilot/context/cacheWarmer.js";
import {
  compact,
  estimateEventTokens,
  PRECOMPUTED_TAIL_SHARE,
  PROVIDER_INPUT_COMPACTION_RATIO,
  PRECOMPUTE_MAX_FAILURES,
  lastObservedOutputTokens,
  mergeCompactInstructions,
  resolveCompactionPolicy,
  type CompactionOptions,
} from "@codepilot/context/compaction.js";
import { droppedFileArtifacts, droppedFilePaths, renderRestoredFiles } from "@codepilot/context/compactionRestore.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import { assertPathAllowedAsync } from "@codepilot/sandbox/sandbox.js";
import type { Event } from "@codepilot/contracts/events.js";
import { emitCompactionDiagnostic } from "../compactionDiagnostics.js";
import { prepareCall, callTitleModel, deriveTitleFromText, isWeakTitleSource, sanitizeTitle } from "../sessionUtils.js";
import { contextWindowKnown } from "./trigger.js";
import { buildCacheFriendlySummaryPrefix, compactionKeepRecentTokens, loadCompactInstructions, modelWindowFor } from "./run.js";
import type { CompactionEconomyHost } from "./types.js";
import { eventSequenceHash, precomputeKey } from "./keys.js";

export async function ensureContextUnderWindow(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoCompact === false) return;
  if (!contextWindowKnown(host.config, host.model)) return;
  const { modelWindow } = modelWindowFor(host);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  if (host.usageState.lastInputTokens() <= 0) {
    for (let i = host.events.length - 1; i >= 0; i--) {
      const e = host.events[i]!;
      if (e.type === "usage" && !e.rollup && typeof e.usage?.input === "number" && e.usage.input > 0) {
        // Pressure must measure the WHOLE prompt, not just the full-price
        // lane: in a warm-cache session `input` is only the new-token delta
        // while the cached bulk still occupies the window. Sum all lanes
        // (post-normalization they never overlap).
        const promptTotal = (e.usage.input ?? 0) + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0);
        host.usageState.setLastInputTokens(promptTotal);
        host.usageState.setAnchor({ input: promptTotal, eventCount: i + 1 });
        break;
      }
    }
  }
  // Use the hybrid estimate so events appended after the last measurement
  // (e.g. a large tool_result produced this turn) count toward the trigger —
  // otherwise a single oversize result could blow the window before the next
  // measured response ever updates the anchor.
  const effective = host.effectiveContextTokens(host.usageState.lastInputTokens());
  if (effective >= Math.floor(window * PROVIDER_INPUT_COMPACTION_RATIO)) {
    await host.maybeCompact({ force: true, trigger: "usage-pressure" });
  }
}

/** Run `compact()` for the given trigger, reusing a valid turn-boundary
 * pre-computation when its fingerprint still matches the current history. */

export async function precomputeCompaction(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoCompact === false) return;
  // Honour the circuit breaker: when auto-compaction is tripped, do not spend
  // the small model on a background summary either.
  if (host.compactionState.disabled()) return;
  if ((host.precomputeFailures ?? 0) >= PRECOMPUTE_MAX_FAILURES) return;
  if (host.compactionState.inFlight()) return;
  if (!contextWindowKnown(host.config, host.model)) return;
  const { modelWindow, modelCaps } = modelWindowFor(host);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  if (host.compactionState.precompact()) {
    // A held summary ages as the tail grows past it. Past the tail share it
    // is stale — drop it so this pass re-anchors at the current end instead
    // of blocking refresh until a reuse that will no longer fit.
    const held = host.compactionState.precompact();
    if (!held) return;
    // A run that dropped nothing is reuseable only by exact fingerprint —
    // pointless to hold once the history moves at all, so refresh it too.
    if (held.cutoff === undefined) {
      host.compactionState.setPrecompact(null);
    } else {
      const triggerGuess = resolveCompactionPolicy({
        window,
        thresholdFraction: host.config.compactionThreshold,
        maxTokens: host.config.maxTokens,
        maxOutputTokens: modelWindow.maxOutputTokens,
        outputNeedTokens: lastObservedOutputTokens(host.events),
        ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
      }).hardTrigger as number;
      const tailTokens = estimateEventTokens(host.events.slice(held.cutoff), estimateTokens);
      const share = Math.floor(triggerGuess * PRECOMPUTED_TAIL_SHARE);
      // An unchanged keep-window tail can already exceed the share on a small
      // trigger; refresh only after that tail actually grows past the share.
      if (tailTokens <= (held.tailTokens ?? 0) || tailTokens < share) return;
      host.compactionState.setPrecompact(null);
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
    outputNeedTokens: lastObservedOutputTokens(host.events),
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
  });
  const { hardTrigger, softTrigger } = policy;
  const tokens = estimateEventTokens(host.events, estimateTokens);
  if (tokens < softTrigger || tokens >= hardTrigger) return;
  // TTL gate: only spend the small model while the latest
  // prompt-cache entry still has >30s of life left.
  const CACHE_MARGIN_MS = 30_000;
  const ttl = cacheTtlMs(host.model, host.config.promptCache?.ttl);
  if (ttl && host.usageState.cacheTurns().length > 0) {
    const last = host.usageState.cacheTurns()[host.usageState.cacheTurns().length - 1]!;
    const remaining = ttl - (Date.now() - last.at);
    if (remaining <= CACHE_MARGIN_MS) return;
  }
  // Don't pre-compact through a PreCompact hook that would block it anyway.
  // Pre-computation is the auto path: fold in the project `## Compact
  // Instructions` (no per-invocation focus here) so the cached summary matches
  // what the auto `runCompaction` would produce.
  const projectInstructions = await loadCompactInstructions(host);
  const pre = await host.hooks.runPreCompact("auto", projectInstructions).catch(() => ({ action: "allow" as const, warnings: [] }));
  if (pre.action === "block") return;
  const extraInstructions = mergeCompactInstructions({
    project: projectInstructions,
    hook: (pre as { additionalInstructions?: string | undefined }).additionalInstructions,
  });
  host.compactionState.setInFlight(true);
  // Dedicated controller (cacheWarm pattern): supersede/dispose aborts the
  // background summary rather than letting it leak past its usefulness.
  const abort = new AbortController();
  host.compactionState.setAbort(abort);
  const fingerprint = precomputeKey(host, extraInstructions);
  try {
    const result = await compact(host.events, {
      contextWindow: hardTrigger,
      keepRecentTokens: compactionKeepRecentTokens(host, hardTrigger),
      force: true,
      shrinkRung: host.compactionState.failStreak(),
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
      const replacement = cutoff !== undefined ? result.events.slice(0, result.events.length - (preLen - cutoff)) : [];
      host.compactionState.setPrecompact({
        fingerprint,
        result,
        cutoff,
        preLen,
        prefixHash: cutoff !== undefined ? eventSequenceHash(host.events.slice(0, cutoff)) : "",
        tailTokens: cutoff !== undefined ? estimateEventTokens(host.events.slice(cutoff), estimateTokens) : estimateEventTokens(host.events, estimateTokens),
        replacement,
      });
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
    host.compactionState.setInFlight(false);
    if (host.compactionState.abort() === abort) host.compactionState.setAbort(null);
  }
}

/** Abort any in-flight background pre-compaction (superseded by a newer one
 * or the session is disposing). Mirrors cancelCacheWarm. */

/** Abort any in-flight background pre-compaction (superseded by a newer one
 * or the session is disposing). Mirrors cancelCacheWarm. */
export function cancelPrecompact(host: CompactionEconomyHost): void {
  if (host.compactionState.abort()) {
    host.compactionState.abort()?.abort();
    host.compactionState.setAbort(null);
  }
}

export async function restoreDroppedFiles(host: CompactionEconomyHost, dropped: Event[], retained: Event[], _window: number): Promise<string> {
  const maxFiles = host.config.compactRestoreFiles ?? 5;
  if (maxFiles <= 0) return "";
  try {
    const paths = droppedFilePaths(dropped, retained, host.cwd);
    if (paths.length === 0) return "";
    for (const p of paths) host.compactionState.addDroppedPath(p);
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
