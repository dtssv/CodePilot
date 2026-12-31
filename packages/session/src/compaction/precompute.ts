// Background compaction precompute, window pressure guard, history keys, and title refresh.

import { cacheTtlMs } from "@codepilot/context/cacheWarmer.js";
import {
  compact,
  PRECOMPUTED_TAIL_SHARE,
  PROVIDER_INPUT_COMPACTION_RATIO,
  PRECOMPUTE_MAX_FAILURES,
  lastObservedOutputTokens,
  mergeCompactInstructions,
  resolveCompactionPolicy,
  type CompactionAuxiliaryUsage,
  type CompactionOptions,
} from "@codepilot/context/compaction.js";
import { mergeUsageInfo } from "@codepilot/contracts/events.js";
import { droppedFileArtifacts, droppedFilePaths, renderRestoredFiles } from "@codepilot/context/compactionRestore.js";

import { assertPathAllowedAsync } from "@codepilot/sandbox/sandbox.js";
import type { Event } from "@codepilot/contracts/events.js";
import { emitCompactionDiagnostic } from "../compactionDiagnostics.js";
import { nativeCompactionActive, nativeCompactionTriggerActive } from "../nativeCompaction.js";
import { effectiveTranscriptTokens } from "../nativeAccounting.js";
import { estimateBoundedEventTokens, mediaTokenSavingForHost } from "../mediaAccounting.js";
import { nativeCompactionRunnable, runNativeCompaction } from "./nativeRun.js";
import { reasoningReplayPolicyForHost } from "../reasoningPolicy.js";
import { recordAuxiliaryUsage } from "../auxiliaryUsage.js";
import { prepareCall, callTitleModel, deriveTitleFromText, isWeakTitleSource, sanitizeTitle } from "../sessionUtils.js";
import { contextWindowKnown } from "./trigger.js";
import { buildCacheFriendlySummaryPrefix, compactionKeepRecentTokens, loadCompactInstructions, modelWindowFor } from "./run.js";
import type { CompactionEconomyHost } from "./types.js";
import { eventSequenceHash, precomputeKey } from "./keys.js";

/** Idle precompute only arms for sessions large enough that a later
 * compaction would otherwise pay a cold, blocking summary. */
const IDLE_PRECOMPUTE_MIN_SHARE = 0.4;
/** Schedule before the prompt cache expires, leaving room for the summary to
 * finish while the cached prefix is still readable. */
const IDLE_PRECOMPUTE_TTL_FRACTION = 0.8;

function usageFields(usage: CompactionAuxiliaryUsage | undefined): { usage?: CompactionAuxiliaryUsage["usage"]; model?: string } {
  if (!usage) return {};
  return { usage: usage.usage, ...(usage.model ? { model: usage.model } : {}) };
}

function notifyBackgroundStart(host: CompactionEconomyHost, implementation: "local-summary" | "provider-native", tokensBefore: number): void {
  const ev: Event = {
    type: "compaction_diagnostic",
    trigger: "precompute",
    phase: "summarize",
    implementation,
    reason: "background summary started",
    tokensBefore,
    tokensAfter: tokensBefore,
    cachePreserved: true,
    background: true,
    state: "started",
    ts: Date.now(),
  };
  host.notify(ev);
}

export async function ensureContextUnderWindow(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoCompact === false) return;
  if (nativeCompactionActive(host)) {
    const pending = host.compactionState.inFlightPromise();
    const pendingKind = host.compactionState.inFlightKind();
    // A background native rewrite covers only the leading prefix, so a new
    // user prompt can proceed while it finishes unless the window is already
    // under real pressure. Only wait in that due case (or for a non-native
    // in-flight run); otherwise the prompt would stall on speculative work.
    const { modelCaps, modelWindow } = modelWindowFor(host);
    const window = host.config.contextWindow ?? modelWindow.contextWindow;
    const policy = resolveCompactionPolicy({
      window,
      thresholdFraction: host.config.compactionThreshold,
      backgroundThresholdFraction: host.config.backgroundCompactionThreshold,
      maxTokens: host.config.maxTokens,
      maxOutputTokens: modelWindow.maxOutputTokens,
      outputNeedTokens: lastObservedOutputTokens(host.events),
      ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
    });
    const effective = effectiveTranscriptTokens(host);
    const pressureDue =
      contextWindowKnown(host.config, host.model) && (effective >= policy.hardTrigger || effective >= Math.floor(window * PROVIDER_INPUT_COMPACTION_RATIO));
    if (pending && (pendingKind !== "native" || pressureDue)) {
      await pending.catch(() => undefined);
    }
    if (host.disposed) return;
    // A previous turn may have adopted a window without a trailing usage row;
    // drop that stale skip flag so the next measured request anchors normally.
    host.usageState.consumeNativeAdoption();
    if (nativeCompactionRunnable(host)) {
      if (!contextWindowKnown(host.config, host.model)) return;
      const { modelWindow: currentWindow } = modelWindowFor(host);
      const current = host.config.contextWindow ?? currentWindow.contextWindow;
      if (effectiveTranscriptTokens(host) >= Math.floor(current * PROVIDER_INPUT_COMPACTION_RATIO)) {
        await host.maybeCompact({ force: true, trigger: "usage-pressure" });
      }
      return;
    }
    // Trigger-only native routes still own automatic prefix rewriting; only
    // a route with neither mechanism available falls through to local pressure
    // handling.
    if (nativeCompactionTriggerActive(host)) return;
  }
  if (!contextWindowKnown(host.config, host.model)) return;
  const { modelWindow } = modelWindowFor(host);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  if (host.usageState.lastInputTokens() <= 0) {
    for (let i = host.events.length - 1; i >= 0; i--) {
      const e = host.events[i]!;
      if (e.type === "usage" && !e.rollup && !e.auxiliary && typeof e.usage?.input === "number" && e.usage.input > 0) {
        // Pressure must measure the WHOLE prompt, not just the full-price
        // lane: in a warm-cache session `input` is only the new-token delta
        // while the cached bulk still occupies the window. Sum all lanes
        // (post-normalization they never overlap).
        const promptTotal = (e.usage.input ?? 0) + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0);
        host.usageState.setLastInputTokens(promptTotal);
        host.usageState.setAnchor({
          input: promptTotal,
          eventCount: i + 1,
          mediaSaving: mediaTokenSavingForHost(host, host.events.slice(0, i + 1)),
        });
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
    const pending = host.compactionState.inFlightPromise();
    if (pending && host.compactionState.inFlightKind() === "local") await pending.catch(() => undefined);
    if (!host.disposed) await host.maybeCompact({ force: true, trigger: "usage-pressure" });
  }
}

type PrecomputeOptions = {
  idle?: boolean | undefined;
  /** Mid-turn steps already computed the transcript token estimate; reuse it
   * and skip full scans / idle-timer scheduling far from the trigger. */
  hint?: { tokens: number; window?: number | undefined } | undefined;
  midTurn?: boolean | undefined;
};

/** Native provider-side compaction path; returns true when it owned the pass. */
async function precomputeNative(host: CompactionEconomyHost, opts: PrecomputeOptions, policy: ReturnType<typeof resolveCompactionPolicy>): Promise<boolean> {
  if (!nativeCompactionActive(host)) return false;
  if (!nativeCompactionRunnable(host)) {
    // Trigger-only native routes own automatic rewriting; local precompute
    // would race that opaque window. With neither mechanism available fall
    // through to the local path.
    return nativeCompactionTriggerActive(host);
  }
  // Account for an already-adopted opaque window: re-estimating covered
  // history would re-fire native compaction every turn after adoption.
  const tokens = effectiveTranscriptTokens(host);
  if (tokens < policy.softTrigger) {
    if (!opts.midTurn) scheduleIdlePrecompute(host, tokens, policy.hardTrigger);
    return true;
  }
  if (tokens >= policy.hardTrigger) return true;
  // Only rewrite the prefix while the latest cached prompt is still warm;
  // after a model switch or a long break the next response compacts online.
  const CACHE_MARGIN_MS = 30_000;
  const ttl = cacheTtlMs(host.model, host.config.promptCache?.ttl);
  if (ttl && host.usageState.cacheTurns().length > 0) {
    const last = host.usageState.cacheTurns()[host.usageState.cacheTurns().length - 1]!;
    if (ttl - (Date.now() - last.at) <= CACHE_MARGIN_MS) return true;
  }
  const pre = await host.hooks.runPreCompact("auto", undefined).catch(() => ({ action: "allow" as const }));
  if (pre.action === "block") return true;
  host.compactionState.setInFlight(true);
  const abort = new AbortController();
  host.compactionState.setAbort(abort);
  let releaseWork!: () => void;
  const work = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  host.compactionState.setInFlightPromise(work, "native");
  const startedAt = Date.now();
  notifyBackgroundStart(host, "provider-native", tokens);
  try {
    const result = await runNativeCompaction(host, {
      trigger: "precompute",
      tokensBefore: tokens,
      signal: abort.signal,
      hookTrigger: "auto",
      background: true,
    });
    if (result) host.precomputeFailures = 0;
    else host.precomputeFailures = (host.precomputeFailures ?? 0) + 1;
  } catch (err) {
    const failureKind = (err as { failureKind?: string | undefined } | null)?.failureKind;
    emitCompactionDiagnostic(host, {
      trigger: "precompute",
      phase: "summarize",
      implementation: "provider-native",
      reason: `background native compaction error${failureKind ? ` (${failureKind})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
      tokensBefore: tokens,
      tokensAfter: tokens,
      cachePreserved: true,
      background: true,
      state: "failed",
      durationMs: Date.now() - startedAt,
    });
    host.precomputeFailures = (host.precomputeFailures ?? 0) + 1;
  } finally {
    host.compactionState.setInFlight(false);
    host.compactionState.setInFlightPromise(null);
    if (host.compactionState.abort() === abort) host.compactionState.setAbort(null);
    releaseWork();
  }
  return true;
}

/** Run the local summary once the token/TTL/precompact gates have passed. */
async function runLocalPrecompute(
  host: CompactionEconomyHost,
  args: {
    tokens: number;
    hardTrigger: number;
    replay: ReturnType<typeof reasoningReplayPolicyForHost>;
    extraInstructions: string | undefined;
    modelWindow: ReturnType<typeof modelWindowFor>["modelWindow"];
    fingerprint: string;
  },
): Promise<void> {
  const { tokens, hardTrigger, replay, extraInstructions, modelWindow, fingerprint } = args;
  host.compactionState.setInFlight(true);
  // Dedicated controller (cacheWarm pattern): supersede/dispose aborts the
  // background summary rather than letting it leak past its usefulness.
  const abort = new AbortController();
  host.compactionState.setAbort(abort);
  let releaseWork!: () => void;
  const work = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  host.compactionState.setInFlightPromise(work, "local");
  const startedAt = Date.now();
  let auxUsage: CompactionAuxiliaryUsage | undefined;
  const noteAuxiliaryUsage = (record: CompactionAuxiliaryUsage): void => {
    auxUsage = auxUsage
      ? {
          ...((record.model ?? auxUsage.model) ? { model: record.model ?? auxUsage.model } : {}),
          usage: mergeUsageInfo(auxUsage.usage, record.usage),
        }
      : { ...(record.model ? { model: record.model } : {}), usage: record.usage };
    recordAuxiliaryUsage(host, "compaction", record.usage, record.model);
  };
  notifyBackgroundStart(host, "local-summary", tokens);
  try {
    const result = await compact(host.events, {
      contextWindow: hardTrigger,
      keepRecentTokens: compactionKeepRecentTokens(host, hardTrigger),
      reasoningReplay: replay,
      summaryMaxOutputTokens: modelWindow.maxOutputTokens,
      force: true,
      shrinkRung: host.compactionState.failStreak(),
      summariser: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      summaryModel: host.config.smallModel ?? host.model,
      extraInstructions,
      cacheFriendlyPrefix: buildCacheFriendlySummaryPrefix(host),
      summaryPrefixForEvents: (events) => buildCacheFriendlySummaryPrefix(host, events),
      onAuxiliaryUsage: noteAuxiliaryUsage,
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
        tailTokens: cutoff !== undefined ? estimateBoundedEventTokens(host, host.events.slice(cutoff)) : estimateBoundedEventTokens(host, host.events),
        replacement,
      });
      host.precomputeFailures = 0;
      emitCompactionDiagnostic(host, {
        trigger: "precompute",
        phase: "summarize",
        implementation: "local-summary",
        reason: "background summary staged for reuse",
        tokensBefore: tokens,
        tokensAfter: estimateBoundedEventTokens(host, result.events),
        cachePreserved: true,
        background: true,
        state: "staged",
        durationMs: Date.now() - startedAt,
        ...(result.rungs ? { rungs: result.rungs } : {}),
        ...usageFields(result.auxiliaryUsage ?? auxUsage),
      });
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
        background: true,
        state: "discarded",
        durationMs: Date.now() - startedAt,
        ...(result.level ? { fallbackLevel: result.level } : {}),
        ...(result.summaryFailure ? { summaryFailure: result.summaryFailure } : {}),
        ...(result.rungs ? { rungs: result.rungs } : {}),
        ...usageFields(result.auxiliaryUsage ?? auxUsage),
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
      background: true,
      state: "failed",
      durationMs: Date.now() - startedAt,
      ...usageFields(auxUsage),
    });
    host.precomputeFailures = (host.precomputeFailures ?? 0) + 1;
  } finally {
    host.compactionState.setInFlight(false);
    host.compactionState.setInFlightPromise(null);
    if (host.compactionState.abort() === abort) host.compactionState.setAbort(null);
    releaseWork();
  }
}

/** Run `compact()` for the given trigger, reusing a valid turn-boundary
 * pre-computation when its fingerprint still matches the current history. */

export async function precomputeCompaction(host: CompactionEconomyHost, opts: PrecomputeOptions = {}): Promise<void> {
  if (!opts.idle) clearIdlePrecompute(host);
  if (host.config.autoCompact === false) return;
  // Honour the circuit breaker: when auto-compaction is tripped, do not spend
  // the small model on a background summary either.
  if (host.compactionState.disabled()) return;
  if ((host.precomputeFailures ?? 0) >= PRECOMPUTE_MAX_FAILURES) return;
  if (host.compactionState.inFlight()) return;
  if (!contextWindowKnown(host.config, host.model)) return;
  const { modelWindow, modelCaps } = modelWindowFor(host);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  const policy = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    backgroundThresholdFraction: host.config.backgroundCompactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    outputNeedTokens: lastObservedOutputTokens(host.events),
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
  });
  if (await precomputeNative(host, opts, policy)) return;
  // Shared geometry: `softTrigger` starts a bit below `hardTrigger` so we
  // pre-compact one turn early, based on `hardTrigger` (not the raw window) so
  // a small window with a large output reserve can't invert the band. Never
  // pre-compute once at or past the hard trigger — maybeCompact handles that
  // synchronously.
  const { hardTrigger, softTrigger } = policy;
  const replay = reasoningReplayPolicyForHost(host);
  const hintedTokens = opts.hint && !opts.idle ? opts.hint.tokens : undefined;
  let tokens: number;
  if (hintedTokens !== undefined) {
    tokens = hintedTokens;
    if (tokens < softTrigger) {
      if (!opts.midTurn) scheduleIdlePrecompute(host, tokens, hardTrigger);
      return;
    }
    if (tokens >= hardTrigger) return;
  } else {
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
        const triggerGuess = policy.hardTrigger as number;
        const tailTokens = estimateBoundedEventTokens(host, host.events.slice(held.cutoff));
        const share = Math.floor(triggerGuess * PRECOMPUTED_TAIL_SHARE);
        // An unchanged keep-window tail can already exceed the share on a small
        // trigger; refresh only after that tail actually grows past the share.
        if (tailTokens <= (held.tailTokens ?? 0) || tailTokens < share) return;
        host.compactionState.setPrecompact(null);
      }
    }
    tokens = estimateBoundedEventTokens(host, host.events);
    if (opts.idle) {
      // The idle timer runs below the soft band only for large sessions whose
      // prompt cache is still warm; if history shrank or grew past the trigger,
      // the normal prompt path owns the decision now.
      const minTokens = Math.floor(hardTrigger * IDLE_PRECOMPUTE_MIN_SHARE);
      if (tokens < minTokens || tokens >= hardTrigger) return;
      if (host.hasActiveBackgroundWork?.()) return;
    } else {
      if (tokens < softTrigger) {
        if (!opts.midTurn) scheduleIdlePrecompute(host, tokens, hardTrigger);
        return;
      }
      if (tokens >= hardTrigger) return;
    }
  }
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
  await runLocalPrecompute(host, {
    tokens,
    hardTrigger,
    replay,
    extraInstructions,
    modelWindow,
    fingerprint: precomputeKey(host, extraInstructions),
  });
}

/** Abort any in-flight background pre-compaction (superseded by a newer one
 * or the session is disposing). Mirrors cancelCacheWarm. */
export function cancelPrecompact(host: CompactionEconomyHost): void {
  clearIdlePrecompute(host);
  if (host.compactionState.abort()) {
    host.compactionState.abort()?.abort();
    host.compactionState.setAbort(null);
  }
}

const idleTimerEvents = new WeakMap<object, { events: readonly Event[]; length: number; last: Event | undefined }>();

function clearIdlePrecompute(host: CompactionEconomyHost): void {
  const timer = host.compactionState.idleTimer();
  if (timer !== null) {
    clearTimeout(timer);
    host.compactionState.setIdleTimer(null);
  }
  idleTimerEvents.delete(host);
}

/** Arm a one-shot idle summary while the model's prompt cache is still warm.
 * Fires only when history and idle state are unchanged, then re-enters
 * precomputeCompaction in idle mode so the normal path stages the result. */
function scheduleIdlePrecompute(host: CompactionEconomyHost, tokens: number, hardTrigger: number): void {
  if (tokens < Math.floor(hardTrigger * IDLE_PRECOMPUTE_MIN_SHARE)) {
    clearIdlePrecompute(host);
    return;
  }
  // Re-arm only when the transcript actually moved: repeated pass checks on
  // the same history must not push the cached-prefix expiry window forward.
  const armed = idleTimerEvents.get(host);
  if (
    host.compactionState.idleTimer() !== null &&
    armed &&
    armed.events === host.events &&
    armed.length === host.events.length &&
    armed.last === host.events[host.events.length - 1]
  ) {
    return;
  }
  clearIdlePrecompute(host);
  const ttl = cacheTtlMs(host.model, host.config.promptCache?.ttl);
  if (!ttl || ttl <= 0) return;
  const lastTurn = host.usageState.cacheTurns().at(-1);
  const anchor = lastTurn?.at ?? Date.now();
  const delay = anchor + Math.floor(ttl * IDLE_PRECOMPUTE_TTL_FRACTION) - Date.now();
  if (delay <= 0) return;
  const eventsRef = host.events;
  const eventsLen = eventsRef.length;
  const lastEvent = eventsRef[eventsLen - 1];
  idleTimerEvents.set(host, { events: eventsRef, length: eventsLen, last: lastEvent });
  const timer = setTimeout(() => {
    if (host.compactionState.idleTimer() !== timer) return;
    host.compactionState.setIdleTimer(null);
    idleTimerEvents.delete(host);
    if (host.disposed || host.cancelController !== null) return;
    if (host.events !== eventsRef || host.events.length !== eventsLen || host.events[eventsLen - 1] !== lastEvent) return;
    if (host.compactionState.inFlight() || host.compactionState.disabled()) return;
    if ((host.precomputeFailures ?? 0) >= PRECOMPUTE_MAX_FAILURES) return;
    if (host.hasActiveBackgroundWork?.()) return;
    void precomputeCompaction(host, { idle: true }).catch(() => undefined);
  }, delay);
  (timer as { unref?: () => void }).unref?.();
  host.compactionState.setIdleTimer(timer);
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
    candidate = await callTitleModel(provider, firstUserText, host.config.smallModel, (usage, model) => recordAuxiliaryUsage(host, "title", usage, model));
  } catch {
    /* ignore */
  }
  const title = sanitizeTitle(candidate ?? "") ?? sanitizeTitle(fallback) ?? fallback;
  if (title && title !== "(untitled)" && !isWeakTitleSource(title)) {
    await host.meta.setTitle(title);
  }
}
