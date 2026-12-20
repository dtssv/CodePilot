// Summarisation, transcript views, and hard-trim compaction pipeline.

import { projectContextEdits } from "./contextTransform.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { normalizePlanStepStatus, type PlanStep } from "@codepilot/contracts/blocks.js";
import { type Event } from "@codepilot/contracts/events.js";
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
import { levelOfCompactionOutcome } from "./transcriptLevels.js";
import { assembleCompactionPrefix, carriedPins } from "./handoffContract.js";
import { applyToolResultPruneOverlays } from "./prune.js";
import { composeSummaryPrompt } from "./summaryPrompt.js";
import type { CompactionRungTrace } from "./rungs.js";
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

  const rungs: CompactionRungTrace[] = [];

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
  const pruneBefore = estimateEventTokens(events, est);
  const folded = foldToolResults(events, { keepRecentMessages: keep, ...cutOpts });
  let working = folded.events;
  rungs.push({
    rung: "prune",
    fired: folded.foldedCount > 0,
    reason:
      folded.foldedCount > 0
        ? `folded ${folded.foldedCount} tool result(s) beyond the keep window`
        : "no foldable tool results beyond the keep window",
    tokensBefore: pruneBefore,
    tokensAfter: estimateEventTokens(working, est),
  });
  let droppedRange: { from: number; to: number } | undefined;
  let summary = "";
  let generation = 1;
  let summaryFailure: CompactionResult["summaryFailure"];

 // Pass 2: model-driven summary if still over budget.
  const summarizeBefore = estimateEventTokens(working, est);
  const summarizeDue = opts.force || summarizeBefore >= target;
  let summarizeCutoff = 0;
  let summarizeNote = "";
  if (opts.summariser && summarizeDue) {
    let cutoff = findCutoff(working, keep, cutOpts);
    // Token mode returns 0 when the local estimate says the whole transcript
    // fits. `force` exists precisely because the provider disagrees with that
    // estimate (and the caller is already over target), so fall back to the
    // message-count cutoff and still summarize.
    if (cutoff <= 0 && cutOpts.keepRecentTokens !== undefined) {
      cutoff = findCutoff(working, keep);
    }
    summarizeCutoff = cutoff;
    if (cutoff > 0) {
      const drop = working.slice(0, cutoff);
      const recent = working.slice(cutoff);
      // Iterative checkpoint: a prior summary compaction event inside the drop
      // range marks everything before it as already compressed. Below the
      // generation cap the summariser updates that checkpoint with only the
      // new interval; at the cap the framing drops and the whole range is
      // summarized fresh so drift cannot compound.
      const cpIdx = drop.findIndex((e) => e.type === "compaction" && (e.kind ?? "summary") === "summary");
      const cpEvent = cpIdx >= 0 ? (drop[cpIdx] as Extract<Event, { type: "compaction" }>) : undefined;
      const cpGeneration = cpEvent?.generation ?? 1;
      const useCheckpoint = cpEvent !== undefined && cpGeneration < SUMMARY_GENERATION_CAP;
      const summariserEvents = useCheckpoint ? drop.slice(cpIdx + 1) : drop;
      generation = useCheckpoint ? cpGeneration + 1 : 1;
      try {
        summary = await callSummariser(
          opts.summariser,
          summariserEvents,
          opts.summaryModel,
          opts.extraInstructions,
          opts.cacheFriendlyPrefix,
          Math.max(4_000, Math.floor(target / 2)),
          est,
          opts.signal,
          useCheckpoint ? { summary: cpEvent.summary, generation: cpGeneration } : undefined,
        );
      } catch (err) {
        // Abandon the whole run on cancel — a compaction applied without its
        // summary is a degraded result the user never asked for.
        if (opts.signal?.aborted) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        if (!opts.force) {
          // Proactive compaction: a summariser error is retryable, so abort
          // the run entirely — the original history stays intact and the next
          // trigger retries with a fresh summary. Falling back to hard trim
          // here would silently burn the handoff for a transient failure.
          rungs.push({
            rung: "summarize",
            fired: true,
            reason: `summariser error, run aborted intact: ${detail}`,
            tokensBefore: summarizeBefore,
            tokensAfter: summarizeBefore,
          });
          return {
            events,
            summary: "",
            foldedCount: 0,
            summaryFailure: { cause: "error", detail, outcome: "aborted" },
            rungs,
          };
        }
        // Forced run (the provider is rejecting oversize input NOW): degraded
        // beats stuck — fall through to hard trim, evidence attached.
        summarizeNote = `summariser error, fell back to hard-trim: ${detail}`;
        summaryFailure = { cause: "error", detail, outcome: "hard-trim-fallback" };
        summary = "";
      }
      // Forward-progress gate: only adopt the summary when it genuinely shrinks
      // the dropped range — a degenerate summary (verbose restatement) would
      // make compaction a no-op/regression and persist a bloated blob. Otherwise
      // discard it and let Pass 3's hard local trim guarantee we fit.
      if (summary) {
        const compactionEvent: Event = { type: "compaction", kind: "summary", summary, generation };
        const replacement: Event[] = assembleCompactionPrefix({
          boundary: compactionEvent as Extract<Event, { type: "compaction" }>,
          ledger: ledgerFromDropped(drop),
          pins: carriedPins(drop),
          plan: extractPlan(drop),
          recentHasPlan: recent.some((e) => e.type === "plan"),
        });
        const droppedTokens = estimateEventTokens(drop, est);
        const replacementTokens = estimateEventTokens(replacement, est);
        if (replacementTokens < droppedTokens) {
          working = [...replacement, ...recent];
          droppedRange = { from: 0, to: cutoff };
        } else {
          // Non-shrinking summary: treat it as a failed summarisation so the
          // reason/return value don't claim a summary that wasn't applied.
          // Retrying the same input reproduces the same output, so this falls
          // through to hard trim rather than looping.
          summarizeNote = "summary did not shrink the dropped range; fell back to hard-trim";
          summaryFailure = {
            cause: "degenerate",
            detail: "summary did not shrink the dropped range",
            outcome: "hard-trim-fallback",
          };
          summary = "";
        }
      }
    }
  }

  if (!rungs.some((r) => r.rung === "summarize")) {
    const invoked = opts.summariser !== undefined && summarizeDue && summarizeCutoff > 0;
    rungs.push({
      rung: "summarize",
      fired: invoked,
      reason: !opts.summariser
        ? "no summariser configured"
        : !summarizeDue
          ? "under target after prune; not due"
          : summarizeCutoff <= 0
            ? "nothing droppable beyond the keep window"
            : summarizeNote || "summary applied over the dropped range",
      tokensBefore: summarizeBefore,
      tokensAfter: estimateEventTokens(working, est),
    });
  }

 // Pass 3: hard local trim so we never leave the caller over budget.
 // Runs when summariser was absent, failed, or the summary alone was
 // not enough.
  let hardTrimmed = false;
  const hardTrimBefore = estimateEventTokens(working, est);
  if (opts.force || hardTrimBefore >= target) {
    const hard = trimEventsToBudget(working, Math.max(1, target - 1), {
      keepRecentMessages: keep,
      keepRecentTokens: keepTokens,
      estimateTokens: est,
    });
    working = hard.events;
    hardTrimmed = hard.trimmed;
    if (hard.trimmed && !summary) {
      const head = working.find((e) => e.type === "compaction");
      summary = head && head.type === "compaction" ? head.summary : "";
    }
  }

  rungs.push({
    rung: "hard-trim",
    fired: hardTrimmed,
    reason: hardTrimmed
      ? opts.force
        ? "forced run; trimmed to the shrink target"
        : "still over target after prior rungs; trimmed to fit"
      : "fits within target after prior rungs",
    tokensBefore: hardTrimBefore,
    tokensAfter: estimateEventTokens(working, est),
  });

  const level = levelOfCompactionOutcome({
    foldedCount: folded.foldedCount,
    summary,
    hardTrimmed,
    ...(summaryFailure ? { summaryFailure } : {}),
  });
  // The durable boundary carries the tier it was produced at, so a resumed
  // session reads its own degradation straight from the log.
  for (const e of working) {
    if (e.type === "compaction") {
      (e as { level?: string }).level = level;
      (e as { rungs?: CompactionRungTrace[] }).rungs = rungs;
      if (summaryFailure) {
        (e as { summaryFailure?: typeof summaryFailure }).summaryFailure = summaryFailure;
      }
      break;
    }
  }
  return {
    events: working,
    summary,
    foldedCount: folded.foldedCount,
    droppedRange,
    level,
    rungs,
    ...(summaryFailure ? { summaryFailure } : {}),
  };
}

/** Output ceiling for one summary request. A structured handoff is a small
 * fraction of the transcript it replaces, so the cap scales with the input
 * budget; the floor keeps small compactions writable. */
function summaryOutputCap(budgetTokens: number): number {
  return Math.max(1_024, Math.min(8_192, Math.floor(budgetTokens / 4)));
}

/** Iterative-compaction checkpoint: the previous summary covers everything
 * before it, so the summariser reads the checkpoint plus only the new
 * interval instead of restating ancient history from scratch. Rewrite
 * guardrail: at the generation cap the caller drops the checkpoint framing
 * and summarizes the whole drop range fresh, so drift cannot compound. */
export const SUMMARY_GENERATION_CAP = 4;

export interface SummaryCheckpoint {
  summary: string;
  generation: number;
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
  checkpoint?: SummaryCheckpoint,
): Promise<string> {
  const systemPrompt = composeSummaryPrompt(extraInstructions);
  // Update framing: the checkpoint is the authoritative compression of the
  // ancient range; the model extends it rather than rewriting, which both
  // shrinks the serialized input and steadies the summary across generations.
  const updateDirective = checkpoint
    ? "You are UPDATING an existing conversation summary. The previous summary " +
      "appears first inside <previous-summary>; the new conversation segment follows " +
      "inside <new-conversation-segment>. Produce one complete updated summary in the " +
      "required sections, carrying forward everything from the previous summary that " +
      "remains relevant and folding in the new segment. Do not drop prior content just " +
      "because it is absent from the new segment."
    : "";
  const targetModel = model ?? provider.smallModel;
  const promptTokens = estimateTokens(systemPrompt);
  const transcriptBudget = Math.max(1, budgetTokens - promptTokens - 500);
  if (
    !checkpoint &&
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
  const body = checkpoint
    ? `<previous-summary>\n${checkpoint.summary}\n</previous-summary>\n\n` +
      `<new-conversation-segment>\n${userContent}\n</new-conversation-segment>\n\n` +
      `${systemPrompt}\n\n${updateDirective}`
    : `<conversation-to-summarize>\n${userContent}\n</conversation-to-summarize>\n\n` +
      `${systemPrompt}\n\nSummarize the conversation above following the required sections.`;
  const stream = provider.stream({
    model: targetModel,
    // The template rides inside the user turn here as well — a system-prompted
    // summariser persona is a second cache-breaking shape for no benefit.
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: body,
          },
        ],
      },
    ],
    toolChoice: "none",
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
