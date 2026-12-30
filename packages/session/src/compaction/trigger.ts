// Compaction trigger evaluation and commit path.

import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import type { CompactionActiveWork, CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import type { CompactionResult } from "@codepilot/context/compaction.js";
import {
  estimateEventTokens,
  lastObservedOutputTokens,
  mergeCompactInstructions,
  renderTranscriptArchive,
  resolveCompactionPolicy,
} from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import { levelForPressure } from "@codepilot/context/transcriptLevels.js";
import { compactionKeepFrom, newCompactionEvents } from "@codepilot/session-store/compactionDiff.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import { emitCompactionDiagnostic } from "../compactionDiagnostics.js";
import { effectiveContextTokens } from "../compactionMeasure.js";
import { effectiveTranscriptTokens } from "../nativeAccounting.js";
import { DEFAULT_AUTOCOMPACT_MAX_FAILURES } from "../sessionHelpers.js";
import { historyArchivePath } from "../sessionUtils.js";
import { nativeCompactionTriggerActive } from "../nativeCompaction.js";
import { nativeCompactionRunnable, runNativeCompaction } from "./nativeRun.js";
import { reasoningReplayPolicyForHost } from "../reasoningPolicy.js";
import { collectCompactionActiveWork, type CompactHost } from "./host.js";

/** The window is authoritative only when the operator or the provider preset
 * states it. The generic fallback exists for output-token sizing, but it must
 * never drive proactive compaction: compressing a 1M-window model at the 200k
 * default destroys cache economics for nothing, while the cost of not
 * compacting early is one recoverable provider rejection. */
export function contextWindowKnown(
  config: {
    contextWindow?: number | undefined;
    provider?: string | undefined;
    providers?: Record<
      string,
      {
        modelCapabilities?: Record<string, { contextWindow?: number | undefined } | undefined>;
      }
    >;
  },
  model: string | undefined,
): boolean {
  if (typeof config.contextWindow === "number" && config.contextWindow > 0) return true;
  return capabilitiesForModel(config as Parameters<typeof capabilitiesForModel>[0], model)?.contextWindow != null;
}

type CompactionBudget = {
  trigger: number;
  window: number;
  pressureLevel: ReturnType<typeof levelForPressure>;
  tokensBefore: number;
};

async function evaluateCompactionBudget(host: CompactHost, force: boolean): Promise<CompactionBudget | null> {
  const localTokens = effectiveTranscriptTokens(host);
  if (!force && !contextWindowKnown(host.config, host.model)) {
    if (!host.unknownWindowNoticeSent && localTokens >= 160_000) {
      host.unknownWindowNoticeSent = true;
      const ev: Event = {
        type: "system_notice",
        id: `unknown-window-${randomUUID()}`,
        kind: "unknown_context_window",
        text:
          "Context window unknown for this model — automatic compaction is off. " +
          "Set `contextWindow` in config (or pick a provider preset with window metadata) to enable it; " +
          "manual /compact still works.",
        ts: Date.now(),
      } as Event;
      host.appendEvent(ev);
      host.notify(ev);
      await host.persistEvent(ev).catch(() => {});
    }
    return null;
  }
  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const window = host.config.contextWindow ?? modelCaps?.contextWindow ?? localTokens;
  const policy = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    backgroundThresholdFraction: host.config.backgroundCompactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
    outputNeedTokens: lastObservedOutputTokens(host.events),
  });
  const trigger = policy.hardTrigger;
  if (!force && effectiveContextTokens(host, localTokens) < trigger) return null;
  const pressureLevel = levelForPressure({
    estimatedTokens: localTokens,
    hardTrigger: trigger,
    softTrigger: policy.softTrigger,
    forcedRung: host.compactionState.failStreak(),
  });
  return { trigger, window, pressureLevel, tokensBefore: localTokens };
}

/** Compaction instructions: project memory, per-invocation focus, and the
 * PreCompact hook. Returns null when the hook blocks compaction. */
async function collectCompactionInstructions(
  host: CompactHost,
  opts: { force?: boolean | undefined; focus?: string | undefined },
  hookTrigger: "manual" | "auto",
): Promise<{ blocked: boolean; extraInstructions?: string | undefined }> {
  const projectInstructions = await host.loadCompactInstructions();
  const fileAndFocus = mergeCompactInstructions({
    project: projectInstructions,
    focus: opts.focus,
  });
  const pre = await host.hooks.runPreCompact(hookTrigger, fileAndFocus).catch(() => ({
    action: "allow" as const,
    warnings: [],
  }));
  if (pre.action === "block") {
    process.stderr.write(`[session] compaction blocked by PreCompact hook: ${pre.reason ?? "(no reason)"}\n`);
    return { blocked: true };
  }
  return {
    blocked: false,
    extraInstructions: mergeCompactInstructions({
      project: projectInstructions,
      focus: opts.focus,
      hook: (pre as { additionalInstructions?: string | undefined }).additionalInstructions,
    }),
  };
}

async function rewriteCompactionBoundary(host: CompactHost, result: CompactionResult, newEvents: Event[], window: number): Promise<void> {
  if (result.droppedRange) {
    // The original transcript stays on disk; some UIs
    // then tells the model where to re-read it. We do both: leave the
    // JSONL append-only, and write a Markdown archive the model can grep.
    const head = result.events[0];
    if (head?.type === "compaction") {
      // keepFrom points into the append-only file at the first retained turn:
      // the first event after the new prefix that is already persisted.
      const keepFrom = compactionKeepFrom(host.persisted, result.events);
      const archive = historyArchivePath(host.id);
      let pointer = "";
      try {
        const dropped = host.events.slice(result.droppedRange.from, result.droppedRange.to);
        await appendFile(archive, `\n## Compacted ${new Date().toISOString()}\n\n${renderTranscriptArchive(dropped)}`, "utf-8");
        pointer =
          `\n\nFull text of the summarised turns: ${archive} (Markdown, oldest first). ` +
          `When you need something exact from before this summary — a design or plan you wrote, code, ` +
          `an error message, the user's literal words — grep that file for a keyword and read around ` +
          `the match instead of guessing or redoing the work.`;
      } catch {
        /* archive is best-effort; the JSONL still has the turns */
      }
      const restored = await host.restoreDroppedFiles(host.events.slice(result.droppedRange.from, result.droppedRange.to), result.events.slice(1), window);
      const withBoundary = {
        ...head,
        keepFrom,
        summary: `${head.summary}${restored ? `\n\n${restored}` : ""}${pointer}`,
        ...(result.summaryFailure ? { summaryFailure: result.summaryFailure } : {}),
      };
      result.events[0] = withBoundary;
      newEvents[0] = withBoundary;
    }
  }
}

type CompactionCommit = CompactionBudget & {
  diagnosticTrigger: CompactionDiagnosticTrigger;
  hookTrigger: "manual" | "auto";
  baseEventCount: number;
  force: boolean;
};

async function applyCompactionResult(host: CompactHost, result: CompactionResult, commit: CompactionCommit): Promise<void> {
  const { trigger, window, pressureLevel, tokensBefore, diagnosticTrigger, hookTrigger, baseEventCount, force } = commit;
  // A local rewrite replaces the prefix the opaque native window covered.
  host.compactionState.setNativeWindow(null);
  // The prompt prefix just changed, so the next turn's input re-bill is
  // expected content, not broken caching — flag it for cache-waste attribution.
  host.usageState.setContextChanged(true);
  // Local estimate no longer reflects the last oversize API call.
  if (force) host.usageState.setLastInputTokens(0);
  // The prompt prefix changed, so the measured anchor is stale: the next send
  // re-bills a different prompt. Drop it so the estimate rebuilds from the
  // post-compaction event log.
  host.usageState.setAnchor(null);
  // Prefix replaced — drop frozen stubs so the post-compaction send view
  // can re-derive cleanly from the new live transcript.
  // compaction appends only what it synthesised (summary boundary + rescued
  // plan); the retained tail is already on disk and never re-appended. "New"
  // is decided by stable link id, not object reference, since `compact()`
  // rebuilds kept events ({...e}) — a reference check would duplicate the tail.
  const newEvents = newCompactionEvents(host.persisted, result.events);
  const activeWork = collectCompactionActiveWork(host);
  if (activeWork) {
    for (const list of [result.events, newEvents]) {
      for (const event of list) {
        if (event.type === "compaction") {
          (event as { activeWork?: CompactionActiveWork | undefined }).activeWork = activeWork;
        }
      }
    }
  }
  await rewriteCompactionBoundary(host, result, newEvents, window);
  // Append ONLY the events compaction genuinely created (the summary, and a
  // rescued plan if compact synthesised one). Never re-append the retained
  // tail — those turns are already in the file and stay there for resume /
  // export / grep; `liveTranscript` rebuilds the model view from `keepFrom`.
  // Disk commits before memory: a crash between the two reloads into the same
  // compacted view, and a persist failure leaves memory untouched.
  for (const e of newEvents) {
    await host.persistEvent(e);
  }
  // Events appended while the summariser ran are spliced back onto the tail;
  // compaction only rewrote the prefix, so they remain valid continuations.
  const concurrentTail = host.events.slice(baseEventCount);
  host.setEvents(concurrentTail.length > 0 ? [...result.events, ...concurrentTail] : result.events);
  host.clearMediaLimits?.();
  const tokensAfter = estimateEventTokens(host.events, estimateTokens, reasoningReplayPolicyForHost(host));
  const summarizeFired = result.rungs?.some((r) => r.rung === "summarize" && r.fired) === true;
  const hardTrimFired = result.rungs?.some((r) => r.rung === "hard-trim" && r.fired) === true;
  emitCompactionDiagnostic(host, {
    trigger: diagnosticTrigger,
    phase: result.summaryFailure ? "summarize" : hardTrimFired ? "hard-trim" : summarizeFired ? "summarize" : "unknown",
    implementation: "local-summary",
    reason: result.summaryFailure ? `summary error: ${result.summaryFailure.detail}` : pressureLevel.reason,
    tokensBefore,
    tokensAfter,
    cachePreserved: false,
    ...(result.summaryFailure?.outcome === "hard-trim-fallback" && result.level ? { fallbackLevel: result.level } : {}),
    ...(result.summaryFailure ? { summaryFailure: result.summaryFailure } : {}),
    ...(result.rungs ? { rungs: result.rungs } : {}),
    ...(result.auxiliaryUsage ? { usage: result.auxiliaryUsage.usage } : {}),
    ...(result.auxiliaryUsage?.model ? { model: result.auxiliaryUsage.model } : {}),
  });
  // Notify listeners of the new compaction event.
  // The retained tail can still contain an earlier compaction. Notify the
  // newest one — the boundary this run just installed — so clients do not
  // append the previous summary a second time.
  const compactionEvent = [...host.events].reverse().find((e) => e.type === "compaction");
  if (compactionEvent) host.notify(compactionEvent);
  // History prefix is intentionally busted by compaction; keep the cached
  // system static+stable so the next turn can still hit the system/tools
  // breakpoint. Plan / resume notes refresh via the volatile tail.
  await host.rebuildSystemPrompt({ scope: "volatile" });
  // PostCompact hooks fire after the new state is committed.
  const summary = compactionEvent && compactionEvent.type === "compaction" ? compactionEvent.summary : "";
  await host.hooks.runPostCompact(hookTrigger, summary).catch(() => undefined);

  if (result.summaryFailure) {
    // Hard-trim fallback: forward progress happened, but the history was cut
    // without the model-written handoff a summary would have preserved. This
    // is exactly the silent degradation the operator must see — persisted for
    // audit/replay and notified live.
    const ev: Event = withRecoveryHint({
      type: "error",
      message:
        `Compaction degraded to level "hard-trim" at pressure ` +
        `"${pressureLevel.trigger}" (${result.summaryFailure.detail}); ` +
        `history was cut without a summary handoff.`,
      recoverable: true,
    });
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
  // Breaker evaluation on a successful compaction: if the live transcript is
  // still at/over the hard trigger, the compaction did not actually get us
  // under budget — real thrashing. Count it and trip the breaker at the
  // threshold. Otherwise the compaction worked: clear both streaks (and
  // re-enable auto when a manual /compact rescued the session).
  const after = estimateEventTokens(host.events, estimateTokens, reasoningReplayPolicyForHost(host));
  if (after >= trigger) {
    host.compactionState.bumpNoopStreak();
    const limit = host.config.autoCompactMaxConsecutiveFailures ?? DEFAULT_AUTOCOMPACT_MAX_FAILURES;
    if (host.compactionState.noopStreak() >= limit) {
      host.tripAutoCompactBreaker(`thrashing: still over budget after compact (${after} ≥ ${trigger})`, {
        streak: host.compactionState.noopStreak(),
        before: trigger,
        after,
      });
    }
  } else {
    host.compactionState.setFailStreak(0);
    host.compactionState.resetBreaker();
    host.compactionState.setDisabled(false);
  }
}

export async function sessionMaybeCompact(
  host: CompactHost,
  opts: {
    force?: boolean | undefined;
    focus?: string | undefined;
    trigger?: CompactionDiagnosticTrigger | undefined;
  } = {},
): Promise<void> {
  const force = opts.force === true;
  const diagnosticTrigger = opts.trigger ?? (force ? ("manual" as const) : ("auto" as const));
  if (host.config.autoCompact === false && diagnosticTrigger !== "manual") return;
  // Provider-native compaction owns automatic prefix rewriting. Explicit
  // manual compaction and the prompt-boundary usage-pressure guard use the
  // native endpoint when available; size-rejection recovery (overflow/payload)
  // still falls back to a local rewrite because the in-turn agent loop must
  // receive a rewritten transcript immediately.
  if (
    nativeCompactionTriggerActive(host) &&
    diagnosticTrigger !== "manual" &&
    diagnosticTrigger !== "usage-pressure" &&
    diagnosticTrigger !== "overflow" &&
    diagnosticTrigger !== "payload"
  ) {
    return;
  }
  // Circuit breaker: once auto-compaction has thrashed, stop auto attempts so
  // we don't burn API calls in a compact→still-full→compact loop. A manual
  // `/compact` (force) always runs and can clear the breaker.
  if (host.compactionState.disabled() && !force) return;
  const budget = await evaluateCompactionBudget(host, force);
  if (!budget) return;
  const { trigger, window, pressureLevel, tokensBefore } = budget;
  const hookTrigger: "manual" | "auto" = force ? "manual" : "auto";
  const instructions = await collectCompactionInstructions(host, opts, hookTrigger);
  if (instructions.blocked) return;
  const extraInstructions = instructions.extraInstructions;
  // Explicit manual compaction and the prompt-boundary pressure guard use the
  // provider's native endpoint when the selected wire supports it; a failure
  // falls through to the local summary path.
  if (
    (diagnosticTrigger === "manual" || diagnosticTrigger === "usage-pressure" || diagnosticTrigger === "auto") &&
    nativeCompactionRunnable(host)
  ) {
    try {
      const nativeResult = await runNativeCompaction(host, {
        trigger: diagnosticTrigger,
        tokensBefore,
        hookTrigger,
      });
      if (nativeResult) {
        host.compactionState.setFailStreak(0);
        host.compactionState.resetBreaker();
        host.compactionState.setDisabled(false);
        return;
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const failureKind = (err as { failureKind?: string | undefined } | null)?.failureKind;
      emitCompactionDiagnostic(host, {
        trigger: diagnosticTrigger,
        phase: "summarize",
        implementation: "provider-native",
        reason: `native compaction error${failureKind ? ` (${failureKind})` : ""}: ${detail}; falling back to local summary`,
        tokensBefore,
        tokensAfter: tokensBefore,
        cachePreserved: true,
      });
    }
  }
  // Compaction below is async (a summariser round-trip). Events appended
  // concurrently — background subagent completions, system notices — land at
  // the tail of host.events while it runs. The commit must splice that tail
  // onto the compacted view instead of discarding it with a wholesale swap.
  const baseEventCount = host.events.length;
  // A request that already overflowed should target below its rejected size
  // on the first summary pass instead of retrying at the full ceiling.
  const summaryTrigger =
    diagnosticTrigger === "overflow" || diagnosticTrigger === "payload"
      ? Math.max(4_000, Math.floor(trigger * 0.85))
      : trigger;
  let result: CompactionResult;
  try {
    result = await host.runCompaction(
      summaryTrigger,
      force,
      extraInstructions,
      !!(opts.focus && opts.focus.trim().length > 0),
      diagnosticTrigger === "overflow" || diagnosticTrigger === "payload" || diagnosticTrigger === "mid-turn" || diagnosticTrigger === "usage-pressure",
    );
  } catch (err) {
    // A thrown compaction counts as a failure toward the breaker. Manual
    // compaction surfaces the error to the caller; auto swallows it (the run
    // continues, possibly oversize, and the breaker may trip).
    const detail = (err as Error).message;
    emitCompactionDiagnostic(host, {
      trigger: diagnosticTrigger,
      phase: "unknown",
      implementation: "local-summary",
      reason: `error: ${detail}`,
      tokensBefore,
      tokensAfter: tokensBefore,
      cachePreserved: true,
    });
    host.recordCompactionFailure(trigger, `error: ${detail}`, force);
    if (force) throw err;
    return;
  }
  if (result.summaryFailure?.outcome === "aborted") {
    // Retryable summariser failure on a proactive compaction: nothing was
    // applied, the original history is intact, and the next trigger retries.
    // Counts toward the breaker like any failed compaction so a permanently
    // broken small model trips instead of burning tokens every turn.
    emitCompactionDiagnostic(host, {
      trigger: diagnosticTrigger,
      phase: "summarize",
      implementation: "local-summary",
      reason: `summary error: ${result.summaryFailure.detail}`,
      tokensBefore,
      tokensAfter: tokensBefore,
      cachePreserved: true,
      summaryFailure: result.summaryFailure,
      ...(result.rungs ? { rungs: result.rungs } : {}),
      ...(result.auxiliaryUsage ? { usage: result.auxiliaryUsage.usage } : {}),
      ...(result.auxiliaryUsage?.model ? { model: result.auxiliaryUsage.model } : {}),
    });
    host.recordCompactionFailure(trigger, `summary error: ${result.summaryFailure.detail}`, force);
    const ev: Event = withRecoveryHint({
      type: "error",
      message: `Compaction summary failed (${result.summaryFailure.detail}); nothing was applied — the next trigger retries.`,
      recoverable: true,
    });
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
    return;
  }
  if (result.events === host.events) {
    // No change: compaction could not shrink anything. Treated as a failure
    // so a genuinely stuck transcript trips the breaker instead of looping.
    emitCompactionDiagnostic(host, {
      trigger: diagnosticTrigger,
      phase: "unknown",
      implementation: "local-summary",
      reason: "no-change",
      tokensBefore,
      tokensAfter: tokensBefore,
      cachePreserved: true,
      ...(result.rungs ? { rungs: result.rungs } : {}),
      ...(result.auxiliaryUsage ? { usage: result.auxiliaryUsage.usage } : {}),
      ...(result.auxiliaryUsage?.model ? { model: result.auxiliaryUsage.model } : {}),
    });
    host.recordCompactionFailure(trigger, "no-change", force);
    return;
  }
  void pressureLevel;
  void window;
  await applyCompactionResult(host, result, {
    trigger,
    window,
    pressureLevel,
    tokensBefore,
    diagnosticTrigger,
    hookTrigger,
    baseEventCount,
    force,
  });
}
