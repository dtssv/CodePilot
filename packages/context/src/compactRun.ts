// Summarisation, transcript views, and hard-trim compaction pipeline.

import { projectContextEdits } from "./contextTransform.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { type Event } from "@codepilot/contracts/events.js";
import { type CompactionResult, defaultKeepRecentTokens, findCutoff, MIN_KEEP_RECENT_MESSAGES } from "./fold.js";
import type { CompactionOptions } from "./geometry.js";
import { estimateEventTokens, forcedShrinkTarget, shouldCompact } from "./geometry.js";
import { extractPlan, ledgerFromDropped, trimEventsToBudget } from "./hardTrim.js";
import { levelOfCompactionOutcome } from "./transcriptLevels.js";
import { assembleCompactionPrefix, carriedPins } from "./handoffContract.js";
import { composeSummaryPrompt } from "./summaryPrompt.js";
import type { CompactionRungTrace } from "./rungs.js";
import { hasSummaryStructure } from "./summarySerialize.js";
import { estimateTokens as defaultTokenEstimator } from "./tokens.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

/**
 * Run summary compaction. If no summariser is provided only the hard-trim
 * pass runs. The result is a new event list with a synthetic compaction
 * event prepended (if anything was dropped).
 */
export async function compact(events: readonly Event[], opts: CompactionOptions): Promise<CompactionResult> {
  // Everything compaction produces is model-facing (summary, handoff, retained
  // tail), so context edits apply here too — redacted content must not flow
  // back into context through a summary. The on-disk archive keeps the raw
  // transcript: edits are a projection, not scrubbing.
  const current = projectContextEdits(events);
  const decision = shouldCompact(current, opts);
  if (!opts.force && !decision.shouldCompact) {
    return { events: current, summary: "", foldedCount: 0 };
  }

  const rungs: CompactionRungTrace[] = [];

  const est = opts.estimateTokens ?? defaultTokenEstimator;
  // Token tail is the primary retention criterion — it tracks the real cost
  // of the context window rather than message count; `keepRecentMessages` is
  // only its floor. A caller that passes ONLY `keepRecentMessages` keeps the
  // legacy count-only behaviour.
  const tokenMode = opts.keepRecentTokens !== undefined || opts.keepRecentMessages === undefined;
  const keep = opts.keepRecentMessages ?? MIN_KEEP_RECENT_MESSAGES;
  // Forced runs (API already over window) must aim well below the trigger;
  // otherwise the under-counting estimator thinks we're "fine" and drops nothing.
  const target = opts.force ? forcedShrinkTarget(opts.contextWindow, opts.shrinkRung ?? 0) : opts.contextWindow;
  const keepTokens = tokenMode ? (opts.keepRecentTokens ?? defaultKeepRecentTokens(opts.contextWindow)) : undefined;
  const cutOpts = { keepRecentTokens: keepTokens, estimateTokens: est };

  // Pass 2: model-driven summary if still over budget.
  const summaryPass = await runSummarizePass({
    events: current,
    opts,
    est,
    keep,
    cutOpts,
    target,
    rungs,
  });
  if (summaryPass.aborted) return summaryPass.aborted;
  let working = summaryPass.working;
  const droppedRange = summaryPass.droppedRange;
  let summary = summaryPass.summary;
  let summaryFailure: CompactionResult["summaryFailure"];
  const pendingSummaryFailure = summaryPass.pendingSummaryFailure;

  // Pass 3: hard local trim so we never leave the caller over budget.
  // Runs when summariser was absent, failed, or the summary alone was
  // not enough.
  let hardTrimmed = false;
  const hardTrimBefore = estimateEventTokens(working, est);
  // Force without a summariser, or overflow recovery after a failed summary,
  // must still shrink below the current size: the provider already rejected
  // the request or the estimator disagrees with it. A forced manual compact
  // whose summariser failed and whose working set is still under the shrink
  // target leaves history intact. A successful summary that already fits the
  // forced target is left intact so generation and handoff survive.
  const forceNeedsShrink = opts.force === true && summary === "" && hardTrimBefore > 1 && (opts.mustShrink === true || opts.summariser === undefined);
  if (forceNeedsShrink || hardTrimBefore >= target) {
    const trimBudget = forceNeedsShrink ? Math.max(1, Math.min(target - 1, hardTrimBefore - 1)) : Math.max(1, target - 1);
    const hard = trimEventsToBudget(working, trimBudget, {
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

  if (pendingSummaryFailure) {
    summaryFailure = hardTrimmed ? pendingSummaryFailure : { ...pendingSummaryFailure, outcome: "aborted" };
    if (!hardTrimmed) {
      return {
        events: current,
        summary: "",
        foldedCount: 0,
        summaryFailure,
        rungs,
      };
    }
  }

  const level = levelOfCompactionOutcome({
    foldedCount: 0,
    summary,
    hardTrimmed,
    ...(summaryFailure ? { summaryFailure } : {}),
  });
  // The durable boundary carries the tier it was produced at, so a resumed
  // session reads its own degradation straight from the log.
  for (const e of working) {
    if (e.type === "compaction") {
      (e as { level?: string | undefined }).level = level;
      (e as { rungs?: CompactionRungTrace[] | undefined }).rungs = rungs;
      if (summaryFailure) {
        (e as { summaryFailure?: typeof summaryFailure | undefined }).summaryFailure = summaryFailure;
      }
      break;
    }
  }
  return {
    events: working,
    summary,
    foldedCount: 0,
    droppedRange,
    level,
    rungs,
    ...(summaryFailure ? { summaryFailure } : {}),
  };
}

interface SummarizePassInput {
  events: Event[];
  opts: CompactionOptions;
  est: (text: string) => number;
  keep: number;
  cutOpts: {
    keepRecentTokens: number | undefined;
    estimateTokens: (text: string) => number;
  };
  target: number;
  rungs: CompactionRungTrace[];
}

interface SummarizePassResult {
  working: Event[];
  droppedRange: { from: number; to: number } | undefined;
  summary: string;
  pendingSummaryFailure: CompactionResult["summaryFailure"];
  aborted?: CompactionResult | undefined;
}

async function runSummarizePass(input: SummarizePassInput): Promise<SummarizePassResult> {
  const { events, opts, est, keep, cutOpts, target, rungs } = input;
  let working = events;
  let droppedRange: { from: number; to: number } | undefined;
  let summary = "";
  let generation = 1;
  let pendingSummaryFailure: CompactionResult["summaryFailure"];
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
          opts.contextWindow,
          opts.signal,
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
            working,
            droppedRange,
            summary: "",
            pendingSummaryFailure: undefined,
            aborted: {
              events,
              summary: "",
              foldedCount: 0,
              summaryFailure: { cause: "error", detail, outcome: "aborted" },
              rungs,
            },
          };
        }
        // Forced run continues so a later hard-trim can still shrink. The
        // outcome is recorded after that pass: claiming a trim that did not
        // happen would lie about the live transcript.
        summarizeNote = `summariser error: ${detail}`;
        pendingSummaryFailure = {
          cause: "error",
          detail,
          outcome: "hard-trim-fallback",
        };
        summary = "";
      }
      // Forward-progress gate: only adopt the summary when it genuinely shrinks
      // the dropped range — a degenerate summary (verbose restatement) would
      // make compaction a no-op/regression and persist a bloated blob. Otherwise
      // discard it and let Pass 3's hard local trim guarantee we fit.
      if (summary) {
        const compactionEvent: Event = {
          type: "compaction",
          kind: "summary",
          summary,
          generation,
        };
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
          summarizeNote = "summary did not shrink the dropped range";
          pendingSummaryFailure = {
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
          ? "under target; not due"
          : summarizeCutoff <= 0
            ? "nothing droppable beyond the keep window"
            : summarizeNote || "summary applied over the dropped range",
      tokensBefore: summarizeBefore,
      tokensAfter: estimateEventTokens(working, est),
    });
  }
  return { working, droppedRange, summary, pendingSummaryFailure };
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

/** Render events as the conversation prefix a summariser replays. Used when
 * the caller did not supply the live provider prefix. */
function messagesFromEvents(events: Event[]): ProviderMessage[] {
  const messages: ProviderMessage[] = [];
  for (const event of events) {
    if (event.type === "message") {
      messages.push({
        role: event.role,
        content: event.content as ProviderMessage["content"],
      });
      continue;
    }
    if (event.type === "tool_result") {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: event.toolCallId,
            content: event.content,
            ...(event.isError ? { isError: true } : {}),
            ...(event.name ? { name: event.name } : {}),
          },
        ],
      });
      continue;
    }
    if (event.type === "compaction" && event.summary) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: event.summary }],
      });
    }
  }
  return messages;
}

async function callSummariser(
  provider: ChatProvider,
  events: Event[],
  model: string | undefined,
  extraInstructions: string | undefined,
  cacheFriendlyPrefix: CompactionOptions["cacheFriendlyPrefix"] | undefined,
  contextWindow: number,
  signal?: AbortSignal,
): Promise<string> {
  const systemPrompt = composeSummaryPrompt(extraInstructions);
  const targetModel = model ?? provider.smallModel;
  const prefix = cacheFriendlyPrefix && cacheFriendlyPrefix.messages.length > 0 ? cacheFriendlyPrefix : { messages: messagesFromEvents(events) };
  const collected: string[] = [];
  const stream = provider.stream({
    model: targetModel,
    messages: [
      ...prefix.messages,
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${systemPrompt}\n\nSummarize the conversation above following the required sections.`,
          },
        ],
      },
    ],
    systemPrompt: prefix.systemPrompt,
    systemPromptBlocks: prefix.systemPromptBlocks,
    tools: prefix.tools,
    toolChoice: "none",
    promptCacheKey: prefix.promptCacheKey,
    maxTokens: summaryOutputCap(Math.max(1, contextWindow)),
    auxiliary: true,
    signal,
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
