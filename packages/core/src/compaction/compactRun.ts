// Summarisation, transcript views, and hard-trim compaction pipeline.

import { projectContextEdits } from "../agent/agent-messages.js";
import type { ChatProvider } from "../providers/types.js";
import {
  type Event,
  normalizePlanStepStatus,
  type PlanStep,
} from "../types.js";
import { extractFileLedger, type FileLedger, formatFileLedger, mergeFileLedgers } from "./fileLedger.js";
import {
  type CompactionResult,
  defaultKeepRecentTokens,
  findCutoff,
  foldToolResults,
  MIN_KEEP_RECENT_MESSAGES,
} from "./fold.js";
import type { CompactionOptions } from "./geometry.js";
import {
  estimateEventTokens,
  forcedShrinkTarget,
  shouldCompact,
} from "./geometry.js";
import { extractPlan, ledgerFromDropped, trimEventsToBudget } from "./hardTrim.js";
import { applyToolResultPruneOverlays } from "./prune.js";
import { composeSummaryPrompt } from "./summaryPrompt.js";
import { hasSummaryStructure, serializeEventsForSummaryWithinBudget } from "./summarySerialize.js";
import { estimateTokens as defaultTokenEstimator, estimateMessagesTokens } from "./tokens.js";
import { truncateToolCallInput } from "./toolInput.js";


/**
 * Run the full layered compaction. If no summariser is provided only the
 * local fold + hard-trim passes run. The result is a new event list with a
 * synthetic compaction event prepended (if anything was dropped).
 */
export async function compact(
  events: Event[],
  opts: CompactionOptions
): Promise<CompactionResult> {
  // Everything compaction produces is model-facing (summary, handoff, retained
  // tail), so context edits apply here too — redacted content must not flow
  // back into context through a summary. The on-disk archive keeps the raw
  // transcript: edits are a projection, not scrubbing.
  events = projectContextEdits(events);
  const decision = shouldCompact(events, opts);
  if (!opts.force && !decision.shouldCompact) {
    return { events, summary: "", foldedCount: 0 };
  }

  const est = opts.estimateTokens ?? defaultTokenEstimator;
  // Token tail is the primary retention criterion — it tracks the real cost
  // of the context window rather than message count; `keepRecentMessages` is
  // only its floor. A caller that passes ONLY `keepRecentMessages` keeps the
  // legacy count-only behaviour.
  const tokenMode =
    opts.keepRecentTokens !== undefined || opts.keepRecentMessages === undefined;
  const keep = opts.keepRecentMessages ?? MIN_KEEP_RECENT_MESSAGES;
  // Forced runs (API already over window) must aim well below the trigger;
  // otherwise the under-counting estimator thinks we're "fine" and drops nothing.
  const target = opts.force
    ? forcedShrinkTarget(opts.contextWindow, opts.shrinkRung ?? 0)
    : opts.contextWindow;
  // Never let the verbatim tail claim more than half of what we aim to keep.
  const keepTokens = tokenMode
    ? Math.min(
        opts.keepRecentTokens ?? defaultKeepRecentTokens(opts.contextWindow),
        Math.floor(target / 2),
      )
    : undefined;
  const cutOpts = { keepRecentTokens: keepTokens, estimateTokens: est };

 // Pass 1: local folding of old tool results.
  const folded = foldToolResults(events, { keepRecentMessages: keep, ...cutOpts });
  let working = folded.events;
  let droppedRange: { from: number; to: number } | undefined;
  let summary = "";

 // Pass 2: model-driven summary if still over budget.
  if (
    opts.summariser &&
    (opts.force || estimateEventTokens(working, est) >= target)
  ) {
    let cutoff = findCutoff(working, keep, cutOpts);
    // Token mode returns 0 when the local estimate says the whole transcript
    // fits. `force` exists precisely because the provider disagrees with that
    // estimate (and the caller is already over target), so fall back to the
    // message-count cutoff and still summarize.
    if (cutoff <= 0 && cutOpts.keepRecentTokens !== undefined) {
      cutoff = findCutoff(working, keep);
    }
    if (cutoff > 0) {
      const drop = working.slice(0, cutoff);
      const recent = working.slice(cutoff);
      try {
        summary = await callSummariser(
          opts.summariser,
          drop,
          opts.summaryModel,
          opts.extraInstructions,
          opts.cacheFriendlyPrefix,
          Math.max(4_000, Math.floor(target / 2)),
          est,
          opts.signal,
        );
      } catch (err) {
        // Abandon the whole run on cancel — a compaction applied without its
        // summary is a degraded result the user never asked for.
        if (opts.signal?.aborted) throw err;
        summary = "";
      }
      // Forward-progress gate: only adopt the summary when it genuinely shrinks
      // the dropped range — a degenerate summary (verbose restatement) would
      // make compaction a no-op/regression and persist a bloated blob. Otherwise
      // discard it and let Pass 3's hard local trim guarantee we fit.
      if (summary) {
        const compactionEvent: Event = { type: "compaction", kind: "summary", summary };
        const plan = extractPlan(drop);
        const keepPlan = plan && !recent.some((e) => e.type === "plan");
        const ledgerEv = ledgerFromDropped(drop);
        const replacement: Event[] = [
          compactionEvent,
          ...(ledgerEv ? [ledgerEv] : []),
          ...(keepPlan && plan ? [{ type: "plan", steps: plan } as Event] : []),
        ];
        const droppedTokens = estimateEventTokens(drop, est);
        const replacementTokens = estimateEventTokens(replacement, est);
        if (replacementTokens < droppedTokens) {
          working = [...replacement, ...recent];
          droppedRange = { from: 0, to: cutoff };
        } else {
          // Non-shrinking summary: treat it as a failed summarisation so the
          // reason/return value don't claim a summary that wasn't applied.
          summary = "";
        }
      }
    }
  }

 // Pass 3: hard local trim so we never leave the caller over budget.
 // Runs when summariser was absent, failed, or the summary alone was
 // not enough.
  if (opts.force || estimateEventTokens(working, est) >= target) {
    const hard = trimEventsToBudget(working, Math.max(1, target - 1), {
      keepRecentMessages: keep,
      keepRecentTokens: keepTokens,
      estimateTokens: est,
    });
    working = hard.events;
    if (hard.trimmed && !summary) {
      const head = working.find((e) => e.type === "compaction");
      summary = head && head.type === "compaction" ? head.summary : "";
    }
  }

  return {
    events: working,
    summary,
    foldedCount: folded.foldedCount,
    droppedRange,
  };
}

/** Output ceiling for one summary request. A structured handoff is a small
 * fraction of the transcript it replaces, so the cap scales with the input
 * budget; the floor keeps small compactions writable. */
function summaryOutputCap(budgetTokens: number): number {
  return Math.max(1_024, Math.min(8_192, Math.floor(budgetTokens / 4)));
}

async function callSummariser(
  provider: ChatProvider,
  events: Event[],
  model: string | undefined,
  extraInstructions?: string,
  cacheFriendlyPrefix?: CompactionOptions["cacheFriendlyPrefix"],
  budgetTokens = 32_000,
  estimateTokens: (text: string) => number = defaultTokenEstimator,
  signal?: AbortSignal,
): Promise<string> {
  const systemPrompt = composeSummaryPrompt(extraInstructions);
  const targetModel = model ?? provider.smallModel;
  const promptTokens = estimateTokens(systemPrompt);
  const transcriptBudget = Math.max(1, budgetTokens - promptTokens - 500);
  if (
    cacheFriendlyPrefix &&
    cacheFriendlyPrefix.messages.length > 0 &&
    estimateMessagesTokens(cacheFriendlyPrefix.messages) +
      promptTokens +
      estimateTokens(JSON.stringify(cacheFriendlyPrefix.tools ?? [])) <=
      budgetTokens
  ) {
    try {
      const collected: string[] = [];
      const stream = provider.stream({
        model: targetModel,
        messages: [
          ...cacheFriendlyPrefix.messages,
          {
            role: "user",
            content: [{ type: "text", text: `${systemPrompt}\n\nSummarize the conversation above following the required sections.` }],
          },
        ],
        systemPrompt: cacheFriendlyPrefix.systemPrompt,
        systemPromptBlocks: cacheFriendlyPrefix.systemPromptBlocks,
        tools: cacheFriendlyPrefix.tools,
        toolChoice: "none",
        promptCacheKey: cacheFriendlyPrefix.promptCacheKey,
        maxTokens: summaryOutputCap(budgetTokens),
        auxiliary: true,
        signal,
      });
      for await (const ev of stream) {
        if (ev.kind === "text_delta") collected.push(ev.text);
        if (ev.kind === "error") throw new Error(ev.message);
      }
      const text = collected.join("").trim();
      if (hasSummaryStructure(text)) return text;
      throw new Error("summary did not follow the required handoff structure");
    } catch (err) {
      // An aborted run abandons compaction entirely — falling through to the
      // transcript path would just burn a second instantly-aborted request.
      if (signal?.aborted) throw err;
      // Fall back to compact serialized transcript on overflow or error.
    }
  }
  const userContent = serializeEventsForSummaryWithinBudget(events, transcriptBudget, estimateTokens);
  const collected: string[] = [];
  const stream = provider.stream({
    model: targetModel,
    messages: [{ role: "user", content: [{ type: "text", text: userContent }] }],
    systemPrompt,
    maxTokens: summaryOutputCap(budgetTokens),
    signal,
    auxiliary: true,
  });
  for await (const ev of stream) {
    if (ev.kind === "text_delta") collected.push(ev.text);
    if (ev.kind === "error") throw new Error(ev.message);
  }
  const text = collected.join("").trim();
  if (!hasSummaryStructure(text)) {
    throw new Error("summary did not follow the required handoff structure");
  }
  return text;
}
