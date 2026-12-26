// Public compaction controls and transcript rewriting.

import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import {
  DEFAULT_AUTOCOMPACT_MAX_FAILURES,
  TASK_BOUNDARY_MARKER,
} from "./session-helpers.js";
import { historyArchivePath } from "./session-utils.js";
import { type ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type {
  CompactionActiveWork,
  CompactionDiagnosticTrigger,
  Event,
} from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { CompactionResult } from "@codepilot/context/compaction.js";
import {
  ACTIVE_WORK_ITEM_CAP,
  ACTIVE_WORK_TEXT_CHARS,
  applyToolResultPruneOverlays,
  defaultKeepRecentTokens,
  estimateEventTokens,
  FORCED_SHRINK_RATIO,
  mergeCompactInstructions,
  liveTranscript,
  microFoldEventFromPlan,
  planToolResultPrune,
  renderTranscriptArchive,
  resolveCompactionPolicy,
  shouldCompact,
  visibleHistory,
} from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import { levelForPressure } from "@codepilot/context/transcriptLevels.js";
import { compactionKeepFrom, newCompactionEvents } from "@codepilot/session-store/compactionDiff.js";
import { listJobs } from "@codepilot/tools/bashJobs.js";
import {
  mergeLiveBackgroundSubagentJobs,
  projectBackgroundSubagentJobs,
} from "@codepilot/subagent/backgroundJobs.js";
import type { BackgroundSubagentMeta } from "@codepilot/subagent/subagentJobs.js";
import { redactSecrets, type RedactionPattern } from "@codepilot/trust/redact.js";
import { emitCompactionDiagnostic } from "./compactionDiagnostics.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string;
  volatileSuffix?: string;
} | null;

export type CompactHost = {
  id: string;
  disposed: boolean;
  model: string;
  config: CodepilotConfig;
  events: Event[];
  persisted: Event[];
  lastProviderInputTokens: number;
  contextAnchor: { input: number; eventCount: number } | null;
  foldedToolResultStubs: Map<string, string>;
  systemPromptCache: SystemPromptCache;
  toolRegistry: ToolRegistry;
  /** Session-monotonic wire tool names (prompt-cache stability). */
  advertisedToolNames: Set<string>;
  activatedToolNames: Set<string>;
  mode: AgentMode;
  providerOverride: ChatProvider | undefined;
  hooks: HookEngine;
  maybeCompact(opts?: { force?: boolean; focus?: string; trigger?: CompactionDiagnosticTrigger }): Promise<void>;
  runCompaction(
    trigger: number,
    force: boolean,
    extraInstructions?: string,
    hasFocus?: boolean,
  ): Promise<CompactionResult>;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
  autoCompactDisabled: boolean;
  /** One-shot guard for the unknown-window auto-compaction-off notice. */
  unknownWindowNoticeSent?: boolean;
  compactFailStreak: number;
  compactNoopStreak: number;
  contextChangedForNextTurn: boolean;
  precompact: import("./session-compaction.js").PrecompactCache;
  loadCompactInstructions(): Promise<string | undefined>;
  restoreDroppedFiles(dropped: Event[], retained: Event[], window: number): Promise<string>;
  recordCompactionFailure(trigger: number, reason: string, force: boolean): void;
  tripAutoCompactBreaker(
    reason: string,
    detail: { streak: number; before: number; after: number },
  ): void;
  /** Workspace key for the bash-job registry. Optional only so narrow test
   * doubles can exercise compaction without job machinery. */
  cwd?: string;
  /** Process-local background-subagent registry; merged over the durable
   * projection when a checkpoint snapshot is taken. */
  backgroundSubagents?: { list(): BackgroundSubagentMeta[] };
  redactPatterns?: readonly RedactionPattern[];
};

function activeWorkText(text: string, patterns: readonly RedactionPattern[] | undefined): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(oneLine, patterns);
  return redacted.length <= ACTIVE_WORK_TEXT_CHARS
    ? redacted
    : `${redacted.slice(0, ACTIVE_WORK_TEXT_CHARS - 1)}…`;
}

/** Snapshot side-effect owners at checkpoint-commit time. Bash jobs are
 * limited to the compacting session and its running subagents so another
 * session sharing the cwd cannot leak across a trust boundary. */
export function collectCompactionActiveWork(
  host: Pick<CompactHost, "id" | "persisted" | "cwd" | "backgroundSubagents" | "redactPatterns">,
): CompactionActiveWork | undefined {
  const liveSubagents = host.backgroundSubagents?.list() ?? [];
  const allSubagentJobs = mergeLiveBackgroundSubagentJobs(
    projectBackgroundSubagentJobs(visibleHistory(host.persisted)),
    liveSubagents,
  );
  const subagentJobs = allSubagentJobs.filter((job) => job.status === "running");
  const subagents = subagentJobs
    .slice(0, ACTIVE_WORK_ITEM_CAP)
    .map((job) => ({
      sessionId: job.sessionId,
      objective: activeWorkText(job.objective, host.redactPatterns),
      ...(job.parentToolCallId ? { parentToolCallId: job.parentToolCallId } : {}),
      ...(job.runSeq !== undefined ? { runSeq: job.runSeq } : {}),
      ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
      status: "running" as const,
    }));

  // A subagent can exit while a shell job it spawned keeps running. Ownership
  // is therefore accepted from every subagent that belongs to this session,
  // not just still-running ones; the job itself is the active side effect.
  const ownerIds = new Set([host.id, ...allSubagentJobs.map((job) => job.sessionId)]);
  const backgroundJobs = (host.cwd ? listJobs(host.cwd) : [])
    .filter((job) =>
      job.status === "running" &&
      job.ownerSessionId !== undefined &&
      ownerIds.has(job.ownerSessionId),
    )
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id.localeCompare(b.id))
    .slice(0, ACTIVE_WORK_ITEM_CAP)
    .map((job) => ({
      id: job.id,
      command: activeWorkText(job.displayCommand ?? job.command, host.redactPatterns),
      ...(job.ownerSessionId ? { ownerSessionId: job.ownerSessionId } : {}),
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      status: "running" as const,
    }));

  if (backgroundJobs.length === 0 && subagents.length === 0) return undefined;
  return {
    ...(backgroundJobs.length > 0 ? { backgroundJobs } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
  };
}


/**
 * Persist stubs for old, already-seen tool_result bodies when enough eligible
 * chars have piled up. Skips when an auto summary compaction is about to run
 * (that pass drops the same region; rewriting it first only busts the cache).
 * Returns true when a micro-fold event was appended.
 */
async function sessionMaybePruneToolResultsInner(host: CompactHost): Promise<boolean> {
  if (host.disposed) return false;
  // Default OFF: rewriting already-sent tool_result bodies busts the
  // prompt-cache prefix. Opt in with `toolResultPrune: true`.
  if (host.config.toolResultPrune !== true) return false;

  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  const trigger = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
      : {}),
  }).hardTrigger;
  const aboutToAutoCompact =
    host.config.autoCompact !== false &&
    !host.autoCompactDisabled &&
    shouldCompact(host.events, { contextWindow: trigger }).shouldCompact;
  if (aboutToAutoCompact) return false;

  const plan = planToolResultPrune(host.events, {
    // Same verbatim tail as summary compaction: 15% of the window, ≥ 8k.
    keepRecentTokens: defaultKeepRecentTokens(window),
    ...(host.config.toolResultPruneMinChars !== undefined
      ? { minChars: host.config.toolResultPruneMinChars }
      : {}),
    ...(host.config.toolResultPruneTriggerChars !== undefined
      ? { triggerChars: host.config.toolResultPruneTriggerChars }
      : {}),
    stubMemo: host.foldedToolResultStubs,
  });
  if (!plan) return false;

  const ev = microFoldEventFromPlan(plan);
  host.events.push(ev);
  await host.persistEvent(ev);
  host.notify(ev);
  host.events = applyToolResultPruneOverlays(host.events);
  // Mid-history bodies changed — the next send re-bills a new prefix.
  host.contextChangedForNextTurn = true;
  host.contextAnchor = null;
  host.lastProviderInputTokens = 0;
  return true;
}


/** Final overflow fallback: install a fresh budget boundary without a model
 * request. Unlike the compaction ladder this does not construct a rewritten
 * replacement transcript: every prior event remains byte-for-byte in the
 * append-only log, and the new durable control row is simply the point where
 * the live model view restarts. */
export type TokenBudgetResetHost = Pick<
  CompactHost,
  | "disposed"
  | "events"
  | "persisted"
  | "lastProviderInputTokens"
  | "contextAnchor"
  | "foldedToolResultStubs"
  | "persistEvent"
  | "notify"
  | "contextChangedForNextTurn"
>;

export async function sessionResetTokenBudget(
  host: TokenBudgetResetHost,
  opts: { trigger?: CompactionDiagnosticTrigger; reason?: string } = {},
): Promise<Event[] | null> {
  if (host.disposed) return null;
  const trigger = opts.trigger ?? "overflow";
  const reason = opts.reason ?? "overflow recovery exhausted";
  const tokensBefore = estimateEventTokens(host.events, estimateTokens);
  const message =
    "A zero-cost token-budget boundary was installed after repeated context overflow. " +
    "Earlier conversation remains in the durable session log but is outside this fresh context window. " +
    "Continue from the current filesystem, the user's latest request, and any post-boundary evidence; " +
    "re-read exact files instead of guessing what earlier context contained.";
  const base = {
    type: "token_budget_reset" as const,
    trigger,
    reason,
    message,
    tokensBefore,
    tokensAfter: 0,
    level: "hard-trim" as const,
    rungs: [],
  };
  const tokensAfter = estimateEventTokens([base as Event], estimateTokens);
  const reset: Event = {
    ...base,
    tokensAfter,
    rungs: [{
      rung: "budget-reset",
      fired: true,
      reason,
      tokensBefore,
      tokensAfter,
    }],
  } as Event;

  await host.persistEvent(reset);
  const live = liveTranscript(host.persisted);
  // Read-only/store-denied hosts cannot install a durable boundary. Leave the
  // transcript untouched rather than silently dropping the in-memory view.
  if (!live.some((e) => e.type === "token_budget_reset")) return null;
  host.events = live;
  const durableBoundary = live.find((e) => e.type === "token_budget_reset") ?? reset;
  host.notify(durableBoundary);

  host.contextChangedForNextTurn = true;
  host.contextAnchor = null;
  host.lastProviderInputTokens = 0;
  host.foldedToolResultStubs.clear();
  emitCompactionDiagnostic(host, {
    trigger,
    phase: "budget-reset",
    implementation: "local-reset",
    reason,
    tokensBefore,
    tokensAfter,
    cachePreserved: false,
    fallbackLevel: "hard-trim",
    rungs: [{
      rung: "budget-reset",
      fired: true,
      reason,
      tokensBefore,
      tokensAfter,
    }],
  });
  return host.events.slice();
}

/** Durable prune is best-effort at its call sites, but a commit failure must
 * still leave queryable evidence. The diagnostic is emitted before rethrowing
 * so the caller's catch boundary can remain control-flow-only. */
export async function sessionMaybePruneToolResults(host: CompactHost): Promise<boolean> {
  try {
    return await sessionMaybePruneToolResultsInner(host);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const tokens = estimateEventTokens(host.events, estimateTokens);
    emitCompactionDiagnostic(host, {
      trigger: "auto",
      phase: "prune",
      implementation: "local-prune",
      reason: `prune error: ${detail}`,
      tokensBefore: tokens,
      tokensAfter: tokens,
      cachePreserved: true,
    });
    throw err;
  }
}

/** The window is authoritative only when the operator or the provider preset
 * states it. The generic fallback exists for output-token sizing, but it must
 * never drive proactive compaction: compressing a 1M-window model at the 200k
 * default destroys cache economics for nothing, while the cost of not
 * compacting early is one recoverable provider rejection. */
export function contextWindowKnown(
  config: { contextWindow?: number; provider?: string; providers?: Record<string, { modelCapabilities?: Record<string, { contextWindow?: number } | undefined> }> },
  model: string | undefined,
): boolean {
  if (typeof config.contextWindow === "number" && config.contextWindow > 0) return true;
  return capabilitiesForModel(config as Parameters<typeof capabilitiesForModel>[0], model)?.contextWindow != null;
}

export async function sessionMaybeCompact(
  host: CompactHost,
  opts: { force?: boolean; focus?: string; trigger?: CompactionDiagnosticTrigger } = {},
): Promise<void> {
 // Master toggle: when autoCompact is explicitly false, the session
 // never auto-compacts (the user must invoke /compact manually).
  if (host.config.autoCompact === false) return;
  const force = opts.force === true;
  // Native mode: the server compacts; the local summary path must never
  // rewrite the same history. Manual `/compact` (force) still runs.
  if (host.config.nativeCompaction && !force) return;
  // Circuit breaker: once auto-compaction has thrashed, stop auto attempts so
  // we don't burn API calls in a compact→still-full→compact loop. A manual
  // `/compact` (force) always runs and can clear the breaker.
  if (host.autoCompactDisabled && !force) return;
  if (!force && !contextWindowKnown(host.config, host.model)) {
    if (!host.unknownWindowNoticeSent && estimateEventTokens(host.events, estimateTokens) >= 160_000) {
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
      host.events.push(ev);
      host.notify(ev);
      await host.persistEvent(ev).catch(() => {});
    }
    return;
  }
  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
 // Effective trigger point via the shared geometry (single source of truth
 // for every compaction coefficient). The compaction engine's `contextWindow`
 // option IS the trigger threshold (it compacts when tokens >= that value).
 // `hardTrigger` already reserves output tokens so we never wait until the
 // provider rejects the request.
  const trigger = resolveCompactionPolicy({
    window,
    thresholdFraction: host.config.compactionThreshold,
    maxTokens: host.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
      : {}),
  }).hardTrigger;
  if (!force) {
    const decision = shouldCompact(host.events, { contextWindow: trigger });
    if (!decision.shouldCompact) return;
  }
  const pressureLevel = levelForPressure({
    estimatedTokens: estimateEventTokens(host.events, estimateTokens),
    hardTrigger: trigger,
    softTrigger: resolveCompactionPolicy({
      window,
      thresholdFraction: host.config.compactionThreshold,
      maxTokens: host.config.maxTokens,
      maxOutputTokens: modelWindow.maxOutputTokens,
    ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens }
      : {}),
    }).softTrigger,
    forcedRung: host.compactFailStreak,
  });
  const tokensBefore = estimateEventTokens(host.events, estimateTokens);
  const diagnosticTrigger = opts.trigger ?? (force ? "manual" as const : "auto" as const);

  // Compact instructions: what the summary MUST preserve. Sourced from the
  // project memory's `## Compact Instructions` section, a per-invocation
  // `/compact <focus…>` argument, and (below) a PreCompact hook. The trigger
  // literal reflects whether this is a manual `/compact` (force) or the
  // threshold-driven auto path.
  const hookTrigger: "manual" | "auto" = force ? "manual" : "auto";
  const projectInstructions = await host.loadCompactInstructions();
  const fileAndFocus = mergeCompactInstructions({
    project: projectInstructions,
    focus: opts.focus,
  });
 // PreCompact hooks may block compaction (e.g. to preserve state during
 // a long-running task). They also receive the file+focus instructions and
 // may return their own `additionalInstructions` to fold in.
  const pre = await host.hooks.runPreCompact(hookTrigger, fileAndFocus).catch(() => ({
    action: "allow" as const,
    warnings: [],
  }));
  if (pre.action === "block") {
    process.stderr.write(
      `[session] compaction blocked by PreCompact hook: ${pre.reason ?? "(no reason)"}\n`
    );
    return;
  }
  const extraInstructions = mergeCompactInstructions({
    project: projectInstructions,
    focus: opts.focus,
    hook: (pre as { additionalInstructions?: string }).additionalInstructions,
  });
  // Compaction below is async (a summariser round-trip). Events appended
  // concurrently — background subagent completions, system notices — land at
  // the tail of host.events while it runs. The commit must splice that tail
  // onto the compacted view instead of discarding it with a wholesale swap.
  const baseEventCount = host.events.length;
  let result: CompactionResult;
  try {
    result = await host.runCompaction(
      trigger,
      force,
      extraInstructions,
      !!(opts.focus && opts.focus.trim().length > 0),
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
    });
    host.recordCompactionFailure(trigger, `summary error: ${result.summaryFailure.detail}`, force);
    const ev: Event = withRecoveryHint({
      type: "error",
      message:
        `Compaction summary failed (${result.summaryFailure.detail}); ` +
        `nothing was applied — the next trigger retries.`,
      recoverable: true,
    });
    host.events.push(ev);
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
    });
    host.recordCompactionFailure(trigger, "no-change", force);
    return;
  }
  // The prompt prefix just changed, so the next turn's input re-bill is
  // expected content, not broken caching — flag it for cache-waste attribution.
  host.contextChangedForNextTurn = true;
  // Local estimate no longer reflects the last oversize API call.
  if (force) host.lastProviderInputTokens = 0;
  // The prompt prefix changed, so the measured anchor is stale: the next send
  // re-bills a different prompt. Drop it so the estimate rebuilds from the
  // post-compaction event log.
  host.contextAnchor = null;
  // Prefix replaced — drop frozen stubs so the post-compaction send view
  // can re-derive cleanly from the new live transcript.
  host.foldedToolResultStubs.clear();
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
          (event as { activeWork?: CompactionActiveWork }).activeWork = activeWork;
        }
      }
    }
  }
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
        await appendFile(
          archive,
          `\n## Compacted ${new Date().toISOString()}\n\n${renderTranscriptArchive(dropped)}`,
          "utf-8",
        );
        pointer =
          `\n\nFull text of the summarised turns: ${archive} (Markdown, oldest first). ` +
          `When you need something exact from before this summary — a design or plan you wrote, code, ` +
          `an error message, the user's literal words — grep that file for a keyword and read around ` +
          `the match instead of guessing or redoing the work.`;
      } catch {
 /* archive is best-effort; the JSONL still has the turns */
      }
      const restored = await host.restoreDroppedFiles(
        host.events.slice(result.droppedRange.from, result.droppedRange.to),
        result.events.slice(1),
        window,
      );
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
  host.events = concurrentTail.length > 0 ? [...result.events, ...concurrentTail] : result.events;
  const tokensAfter = estimateEventTokens(host.events, estimateTokens);
  const summarizeFired = result.rungs?.some((r) => r.rung === "summarize" && r.fired) === true;
  const hardTrimFired = result.rungs?.some((r) => r.rung === "hard-trim" && r.fired) === true;
  emitCompactionDiagnostic(host, {
    trigger: diagnosticTrigger,
    phase: result.summaryFailure
      ? "summarize"
      : hardTrimFired
        ? "hard-trim"
        : summarizeFired
          ? "summarize"
          : result.foldedCount > 0
            ? "prune"
            : "unknown",
    implementation: "local-summary",
    reason: result.summaryFailure
      ? `summary error: ${result.summaryFailure.detail}`
      : pressureLevel.reason,
    tokensBefore,
    tokensAfter,
    cachePreserved: false,
    ...(result.summaryFailure?.outcome === "hard-trim-fallback" && result.level
      ? { fallbackLevel: result.level }
      : {}),
    ...(result.summaryFailure ? { summaryFailure: result.summaryFailure } : {}),
    ...(result.rungs ? { rungs: result.rungs } : {}),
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
  const summary = compactionEvent && compactionEvent.type === "compaction"
    ? compactionEvent.summary
    : "";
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
    host.events.push(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
  // Breaker evaluation on a successful compaction: if the live transcript is
  // still at/over the hard trigger, the compaction did not actually get us
  // under budget — real thrashing. Count it and trip the breaker at the
  // threshold. Otherwise the compaction worked: clear both streaks (and
  // re-enable auto when a manual /compact rescued the session).
  const after = estimateEventTokens(host.events, estimateTokens);
  if (after >= trigger) {
    host.compactNoopStreak++;
    const limit = host.config.autoCompactMaxConsecutiveFailures ?? DEFAULT_AUTOCOMPACT_MAX_FAILURES;
    if (host.compactNoopStreak >= limit) {
      host.tripAutoCompactBreaker(
        `thrashing: still over budget after compact (${after} ≥ ${trigger})`,
        { streak: host.compactNoopStreak, before: trigger, after },
      );
    }
  } else {
    host.compactFailStreak = 0;
    host.compactNoopStreak = 0;
    host.autoCompactDisabled = false;
  }
}

/** Public manual compaction (the `/compact` command). Forces a summary pass
 * now regardless of token pressure, keeping the session going on the same
 * task (unlike clearWorkingContext, which draws a task boundary). */
export async function sessionCompact(host: CompactHost, focus?: string): Promise<void> {
  await host.maybeCompact({ force: true, focus });
}

/**
 * Anchor (or unanchor) a prior message against compaction. A pinned message
 * is kept verbatim through folds/trims — use it for a key requirement the
 * user wants preserved across a long session. Append-only safe: the flag is
 * applied to the in-memory event AND a `pin` control event is persisted so
 * the anchor survives a resume (last pin per message id wins on reload).
 * Returns false when no message with that id exists.
 */
export async function pinMessage(
  host: CompactHost,
  messageId: string,
  pinned = true,
): Promise<boolean> {
  if (host.disposed) throw new Error("session disposed");
  let found = false;
  for (const e of host.events) {
    if (e.type === "message" && e.id === messageId) {
      e.pinned = pinned ? true : undefined;
      found = true;
    }
  }
  if (!found) return false;
  const ev: Event = { type: "pin", messageId, pinned };
  await host.persistEvent(ev).catch(() => undefined);
  host.notify(ev);
  return true;
}

/** Ids of currently pinned messages (anchored against compaction). */
export function pinnedMessageIds(host: CompactHost): string[] {
  const ids: string[] = [];
  for (const e of host.events) {
    if (e.type === "message" && e.pinned) ids.push(e.id);
  }
  return ids;
}

export async function clearWorkingContext(
  host: CompactHost,
  reason?: string,
): Promise<boolean> {
  const hasWork = host.events.some(
    (e) =>
      (e.type === "message" && e.role === "assistant") ||
      e.type === "tool_result",
  );
  if (!hasWork) return false;

  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  const trigger = Math.max(4_000, Math.floor(window * FORCED_SHRINK_RATIO));
  const result = await host.runCompaction(trigger, true).catch(() => null);

  const summaryEvent =
    result?.events.find((e) => e.type === "compaction") ??
    host.events.find((e) => e.type === "compaction");
  const boundary: Event = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "user",
    content: [
      {
        type: "text",
        text: TASK_BOUNDARY_MARKER + (reason ? `\n\nReason: ${reason}` : ""),
      },
    ],
  };
  const next: Event[] = summaryEvent ? [summaryEvent, boundary] : [boundary];

  host.events = next;
  host.lastProviderInputTokens = 0;
  host.contextAnchor = null;
  host.foldedToolResultStubs.clear();
  for (const e of next) {
    if (host.persisted.includes(e)) continue;
    await host.persistEvent(e).catch(() => undefined);
  }
  host.notify(boundary);
  await host.rebuildSystemPrompt().catch(() => undefined);
  await host.hooks.runSessionStart("clear").catch(() => undefined);
  return true;
}