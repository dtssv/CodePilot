// Summarisation, transcript views, and hard-trim compaction pipeline.

import { projectContextEdits } from "./contextTransform.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import { type Event, mergeUsageInfo } from "@codepilot/contracts/events.js";
import { type CompactionResult, defaultKeepRecentTokens, findCutoff, MIN_KEEP_RECENT_MESSAGES } from "./fold.js";
import type { CompactionAuxiliaryUsage, CompactionOptions } from "./geometry.js";
import { estimateEventTokens, forcedShrinkTarget, shouldCompact } from "./geometry.js";
import { extractPlan, ledgerFromDropped, trimEventsToBudget } from "./hardTrim.js";
import { levelOfCompactionOutcome } from "./transcriptLevels.js";
import { assembleCompactionPrefix, carriedPins } from "./handoffContract.js";
import { composeSummaryPrompt } from "./summaryPrompt.js";
import type { CompactionRungTrace } from "./rungs.js";
import { collectCompactionFolds, collectReasoningStripIds, foldRetainedTail, type CompactionFold } from "./prune.js";
import { hasSummaryStructure, serializeEventsForSummaryWithinBudget } from "./summarySerialize.js";
import { estimateTokens as defaultTokenEstimator } from "./tokens.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import { classifyProviderError } from "@codepilot/contracts/provider.js";

/** First retained-tail event after the handoff prefix (boundary, ledger,
 * carried pins, rescued plan). Pinned messages belong to the prefix and are
 * never folded. */
function retainedTailStart(events: readonly Event[]): number {
  let i = 0;
  if (events[i]?.type === "compaction") i++;
  while (i < events.length) {
    const e = events[i]!;
    if (e.type === "file_ledger" || e.type === "plan" || (e.type === "message" && e.pinned === true)) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

/** Fold older tool results and reasoning inside the retained tail, and stamp
 * the reversible overlay facts onto the boundary so resume rebuilds the same
 * model view from the append-only JSONL. Overlays already applied by an
 * earlier compaction are carried forward for events that remain in the tail;
 * otherwise a second compaction would reveal their raw JSONL bodies again. */
function compressRetainedTail(working: Event[], previousEvents: readonly Event[]): Event[] {
  if (working[0]?.type !== "compaction") return working;
  const start = retainedTailStart(working);
  if (start >= working.length) return working;
  const tail = working.slice(start);
  const folded = foldRetainedTail(tail);
  const tailAfter = folded.changed ? folded.events : tail;
  const priorFolds = collectCompactionFolds(previousEvents);
  const priorStripIds = collectReasoningStripIds(previousEvents);

  const foldsById = new Map<string, CompactionFold>();
  for (const f of working[0].folds ?? []) foldsById.set(f.toolCallId, f);
  const stripIds = new Set<string>(working[0].stripReasoningMessageIds ?? []);
  for (const e of tailAfter) {
    if (e.type === "tool_result") {
      const prior = priorFolds.get(e.toolCallId);
      if (prior && !foldsById.has(e.toolCallId) && (e.content === prior.content || e.content.startsWith("[folded tool_result"))) {
        foldsById.set(e.toolCallId, { ...prior, content: e.content, ...(e.name ? { name: e.name } : {}) });
      }
    } else if (e.type === "message" && e.role === "assistant" && priorStripIds.has(e.id)) {
      stripIds.add(e.id);
    }
  }
  for (const f of folded.folds) foldsById.set(f.toolCallId, f);
  for (const id of folded.stripReasoningMessageIds) stripIds.add(id);
  const folds = [...foldsById.values()];
  const stripReasoningMessageIds = [...stripIds];
  const boundary = working[0];
  const boundaryUnchanged =
    JSON.stringify(boundary.folds ?? []) === JSON.stringify(folds) &&
    JSON.stringify(boundary.stripReasoningMessageIds ?? []) === JSON.stringify(stripReasoningMessageIds);
  if (!folded.changed && boundaryUnchanged) return working;
  const next = working.slice();
  next[0] = {
    ...boundary,
    ...(folds.length > 0 ? { folds } : {}),
    ...(stripReasoningMessageIds.length > 0 ? { stripReasoningMessageIds } : {}),
  };
  if (folded.changed) {
    for (let i = 0; i < tailAfter.length; i++) next[start + i] = tailAfter[i]!;
  }
  return next;
}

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
  const replay = opts.reasoningReplay;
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
  const cutOpts = { keepRecentTokens: keepTokens, estimateTokens: est, reasoningReplay: replay };

  // Pass 2: model-driven summary if still over budget.
  let auxiliaryUsage: CompactionAuxiliaryUsage | undefined;
  const recordAuxiliaryUsage = (record: CompactionAuxiliaryUsage): void => {
    const previous = auxiliaryUsage;
    auxiliaryUsage = previous
      ? {
          ...(record.model ?? previous.model ? { model: record.model ?? previous.model } : {}),
          usage: mergeUsageInfo(previous.usage, record.usage),
        }
      : { ...(record.model ? { model: record.model } : {}), usage: record.usage };
    opts.onAuxiliaryUsage?.(record);
  };
  const summaryPass = await runSummarizePass({
    events: current,
    opts,
    est,
    keep,
    cutOpts,
    target,
    rungs,
    onAuxiliaryUsage: recordAuxiliaryUsage,
  });
  if (summaryPass.aborted) {
    return { ...summaryPass.aborted, ...(auxiliaryUsage ? { auxiliaryUsage } : {}) };
  }
  let working = summaryPass.working;
  const droppedRange = summaryPass.droppedRange;
  let summary = summaryPass.summary;
  let summaryFailure: CompactionResult["summaryFailure"];
  const pendingSummaryFailure = summaryPass.pendingSummaryFailure;

  // Pass 3: hard local trim so we never leave the caller over budget.
  // Runs when summariser was absent, failed, or the summary alone was
  // not enough.
  let hardTrimmed = false;
  const hardTrimBefore = estimateEventTokens(working, est, replay);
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
      reasoningReplay: replay,
    });
    working = hard.events;
    hardTrimmed = hard.trimmed;
    if (hard.trimmed && !summary) {
      const head = working.find((e) => e.type === "compaction");
      summary = head && head.type === "compaction" ? head.summary : "";
    }
  }

  // Compress what survives beside the summary: older tool bodies fold into
  // artifact-backed previews and older reasoning drops out of the model view.
  // The latest assistant message (with its pending tool results) stays raw.
  working = compressRetainedTail(working, current);

  rungs.push({
    rung: "hard-trim",
    fired: hardTrimmed,
    reason: hardTrimmed
      ? opts.force
        ? "forced run; trimmed to the shrink target"
        : "still over target after prior rungs; trimmed to fit"
      : "fits within target after prior rungs",
    tokensBefore: hardTrimBefore,
    tokensAfter: estimateEventTokens(working, est, replay),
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
        ...(auxiliaryUsage ? { auxiliaryUsage } : {}),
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
    ...(auxiliaryUsage ? { auxiliaryUsage } : {}),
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
  onAuxiliaryUsage: (usage: CompactionAuxiliaryUsage) => void;
}

interface SummarizePassResult {
  working: Event[];
  droppedRange: { from: number; to: number } | undefined;
  summary: string;
  pendingSummaryFailure: CompactionResult["summaryFailure"];
  aborted?: CompactionResult | undefined;
}

async function runSummarizePass(input: SummarizePassInput): Promise<SummarizePassResult> {
  const { events, opts, est, keep, cutOpts, target, rungs, onAuxiliaryUsage } = input;
  let working = events;
  let droppedRange: { from: number; to: number } | undefined;
  let summary = "";
  let generation = 1;
  let pendingSummaryFailure: CompactionResult["summaryFailure"];
  const summarizeBefore = estimateEventTokens(working, est, opts.reasoningReplay);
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
          opts.summaryPrefixForEvents ? opts.summaryPrefixForEvents(drop) : undefined,
          opts.contextWindow,
          est,
          opts.signal,
          opts.summaryMaxOutputTokens,
          onAuxiliaryUsage,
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
        const droppedTokens = estimateEventTokens(drop, est, opts.reasoningReplay);
        const replacementTokens = estimateEventTokens(replacement, est, opts.reasoningReplay);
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
      tokensAfter: estimateEventTokens(working, est, opts.reasoningReplay),
    });
  }
  return { working, droppedRange, summary, pendingSummaryFailure };
}

/** Output ceiling for one summary request. A structured handoff is a small
 * fraction of the transcript it replaces, so the cap scales with the input
 * budget; the floor keeps small compactions writable. */
function summaryOutputCap(budgetTokens: number, maxOutputTokens = 32_000): number {
  const modelCeiling =
    typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? Math.floor(maxOutputTokens)
      : 32_000;
  return Math.max(1_024, Math.min(32_000, modelCeiling, Math.floor(budgetTokens / 4)));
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

function estimateSummaryMessages(messages: readonly ProviderMessage[], estimate: (text: string) => number): number {
  let total = 0;
  for (const m of messages) {
    total += 4;
    for (const block of m.content) {
      if (block.type === "text") total += estimate(block.text);
      else if (block.type === "reasoning") total += estimate(block.text) + (block.signature ? estimate(block.signature) : 0);
      else if (block.type === "image" || block.type === "document" || block.type === "audio") total += 1_600;
      else total += estimate(JSON.stringify(block));
    }
  }
  return total;
}

type SummaryStreamOptions = Parameters<ChatProvider["stream"]>[0];

const SUMMARY_NUDGE =
  "The previous response did not follow the required handoff template. Do not call tools. Return only the Markdown summary using the exact section headings from the prompt.";

/** Size-reduction gears after a "too large" provider rejection, applied to the
 * bounded textual transcript before giving up. */
export const SUMMARY_SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35] as const;

function estimateSummaryRequestTokens(opts: SummaryStreamOptions, estimate: (text: string) => number): number {
  let total = estimateSummaryMessages(opts.messages, estimate);
  if (opts.systemPromptBlocks && opts.systemPromptBlocks.length > 0) {
    for (const block of opts.systemPromptBlocks) total += estimate(block);
  } else if (opts.systemPrompt) {
    total += estimate(opts.systemPrompt);
  }
  if (opts.tools && opts.tools.length > 0) total += estimate(JSON.stringify(opts.tools));
  return total + 8;
}

function isSummarySizeFailure(err: unknown): boolean {
  const kind = (err as { failureKind?: string | undefined } | null)?.failureKind ?? classifyProviderError(err);
  return kind === "context_overflow" || kind === "payload_too_large";
}

const SUMMARY_TRUNCATED_NUDGE =
  "The previous response was cut off by the output limit. Continue the Markdown summary from exactly where it stopped, using the required section headings, and keep it concise.";

function isTruncatedFinish(finishReason: string | undefined): boolean {
  return finishReason === "length" || finishReason === "max_tokens";
}

async function collectSummaryText(
  stream: AsyncIterable<import("@codepilot/contracts/chatProvider.js").StreamEvent>,
  onUsage?: (usage: UsageInfo) => void,
): Promise<{ text: string; finishReason?: string | undefined }> {
  const collected: string[] = [];
  let finishReason: string | undefined;
  let latestUsage: UsageInfo | undefined;
  try {
    for await (const ev of stream) {
      if (ev.kind === "text_delta") collected.push(ev.text);
      else if (ev.kind === "done") finishReason = ev.finishReason;
      else if (ev.kind === "usage") latestUsage = ev.usage;
      else if (ev.kind === "error") {
        const err = new Error(ev.message) as Error & { failureKind?: string };
        if (ev.failureKind) err.failureKind = ev.failureKind;
        throw err;
      }
    }
  } finally {
    if (latestUsage && onUsage) onUsage(latestUsage);
  }
  return { text: collected.join("").trim(), ...(finishReason !== undefined ? { finishReason } : {}) };
}

/** Send one summary request; when the reply ignores the handoff template or
 * stops at the output limit, nudge once on the same warm prefix before treating
 * it as a structural/truncation failure. */
async function requestSummary(provider: ChatProvider, opts: SummaryStreamOptions, onUsage?: (usage: UsageInfo) => void): Promise<string> {
  const first = await collectSummaryText(provider.stream(opts), onUsage);
  const firstTruncated = isTruncatedFinish(first.finishReason);
  if (!firstTruncated && hasSummaryStructure(first.text)) return first.text;
  const nudged: SummaryStreamOptions = {
    ...opts,
    messages: [
      ...opts.messages,
      { role: "assistant", content: [{ type: "text", text: first.text || "(empty response)" }] },
      { role: "user", content: [{ type: "text", text: firstTruncated ? SUMMARY_TRUNCATED_NUDGE : SUMMARY_NUDGE }] },
    ],
  };
  const second = await collectSummaryText(provider.stream(nudged), onUsage);
  const secondTruncated = isTruncatedFinish(second.finishReason);
  if (firstTruncated) {
    const combined = `${first.text}\n${second.text}`.trim();
    if (!secondTruncated && hasSummaryStructure(combined)) return combined;
    if (secondTruncated) {
      throw new Error(`summary was truncated by the provider output limit (finishReason=${second.finishReason ?? "length"})`);
    }
    throw new Error("summary did not follow the required handoff structure");
  }
  if (!secondTruncated && hasSummaryStructure(second.text)) return second.text;
  if (secondTruncated) {
    throw new Error(`summary was truncated by the provider output limit (finishReason=${second.finishReason ?? "length"})`);
  }
  throw new Error("summary did not follow the required handoff structure");
}

function summaryPrefixOptions(args: {
  prefix: NonNullable<CompactionOptions["cacheFriendlyPrefix"]>;
  systemPrompt: string;
  targetModel: string;
  outputCap: number;
  signal?: AbortSignal | undefined;
}): SummaryStreamOptions {
  const { prefix, systemPrompt, targetModel, outputCap, signal } = args;
  return {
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
    maxTokens: outputCap,
    auxiliary: true,
    signal,
  };
}

function serializedSummaryOptions(args: {
  events: Event[];
  targetModel: string;
  systemPrompt: string;
  inputBudget: number;
  outputCap: number;
  estimate: (text: string) => number;
  signal?: AbortSignal | undefined;
}): SummaryStreamOptions {
  const { events, targetModel, systemPrompt, inputBudget, outputCap, estimate, signal } = args;
  const serializedBudget = Math.max(64, inputBudget - estimate(systemPrompt) - 64);
  const transcript = serializeEventsForSummaryWithinBudget(events, serializedBudget, estimate);
  return {
    model: targetModel,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Transcript of the conversation to summarize:\n\n${transcript}\n\nSummarize the conversation above following the required sections.`,
          },
        ],
      },
    ],
    systemPrompt,
    toolChoice: "none",
    maxTokens: outputCap,
    auxiliary: true,
    signal,
  };
}

async function callSummariser(
  provider: ChatProvider,
  events: Event[],
  model: string | undefined,
  extraInstructions: string | undefined,
  cacheFriendlyPrefix: CompactionOptions["cacheFriendlyPrefix"] | undefined,
  historyPrefixInput: CompactionOptions["cacheFriendlyPrefix"] | undefined,
  contextWindow: number,
  estimate: (text: string) => number,
  signal?: AbortSignal,
  summaryMaxOutputTokens?: number,
  onAuxiliaryUsage?: (usage: CompactionAuxiliaryUsage) => void,
): Promise<string> {
  const systemPrompt = composeSummaryPrompt(extraInstructions);
  const targetModel = model ?? provider.smallModel;
  const emitUsage = (usage: UsageInfo): void => onAuxiliaryUsage?.({ usage, ...(targetModel ? { model: targetModel } : {}) });
  const outputCap = summaryOutputCap(Math.max(1, contextWindow), summaryMaxOutputTokens);
  const inputBudget = Math.max(64, Math.max(1, contextWindow) - outputCap - 256);
  const fullPrefix = cacheFriendlyPrefix && cacheFriendlyPrefix.messages.length > 0 ? cacheFriendlyPrefix : { messages: messagesFromEvents(events) };
  const historyPrefixRaw = historyPrefixInput && historyPrefixInput.messages.length > 0 ? historyPrefixInput : undefined;
  const historyPrefix = historyPrefixRaw
    ? {
        ...fullPrefix,
        ...historyPrefixRaw,
        systemPrompt: historyPrefixRaw.systemPrompt ?? fullPrefix.systemPrompt,
        systemPromptBlocks: historyPrefixRaw.systemPromptBlocks ?? fullPrefix.systemPromptBlocks,
        tools: historyPrefixRaw.tools ?? fullPrefix.tools,
        promptCacheKey: historyPrefixRaw.promptCacheKey ?? fullPrefix.promptCacheKey,
      }
    : undefined;
  // Preflight only when the compaction budget is large enough for the reserve
  // arithmetic to be meaningful; tiny synthetic windows rely on rejection
  // retries so valid small fixtures still exercise the shared prefix path.
  const preflight = contextWindow >= 8_000;
  const candidates: SummaryStreamOptions[] = [];
  const fullOpts = summaryPrefixOptions({ prefix: fullPrefix, systemPrompt, targetModel, outputCap, signal });
  if (!preflight || estimateSummaryRequestTokens(fullOpts, estimate) <= inputBudget) candidates.push(fullOpts);
  if (historyPrefix) {
    const historyOpts = summaryPrefixOptions({ prefix: historyPrefix, systemPrompt, targetModel, outputCap, signal });
    if (!preflight || estimateSummaryRequestTokens(historyOpts, estimate) <= inputBudget) candidates.push(historyOpts);
  }
  let lastSizeError: unknown;
  for (const opts of candidates) {
    try {
      return await requestSummary(provider, opts, emitUsage);
    } catch (err) {
      if (signal?.aborted || !isSummarySizeFailure(err)) throw err;
      lastSizeError = err;
    }
  }
  // Bounded textual transcript fallback, shrinking further after each size
  // rejection until the provider accepts the reduced transcript.
  for (let attempt = 0; attempt <= SUMMARY_SHRINK_STEPS.length; attempt++) {
    const scale = attempt === 0 ? 1 : SUMMARY_SHRINK_STEPS[attempt - 1]!;
    const budget = Math.max(64, Math.floor(inputBudget * scale));
    let opts: SummaryStreamOptions;
    try {
      opts = serializedSummaryOptions({ events, targetModel, systemPrompt, inputBudget: budget, outputCap, estimate, signal });
    } catch (err) {
      if (lastSizeError !== undefined) throw lastSizeError;
      throw err;
    }
    try {
      return await requestSummary(provider, opts, emitUsage);
    } catch (err) {
      if (signal?.aborted || !isSummarySizeFailure(err)) throw err;
      lastSizeError = err;
    }
  }
  throw lastSizeError ?? new Error("summariser input exceeds its token budget");
}
