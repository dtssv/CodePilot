// Cutoff helpers for summary compaction. Tool-result bodies stay verbatim;
// oversized payloads spill to disk before they enter history.

import type { Event } from "@codepilot/contracts/events.js";
import type { ReasoningReplayPolicy } from "@codepilot/contracts/chatProvider.js";
import { type CompactionAuxiliaryUsage, estimateEventTokens } from "./geometry.js";
import { estimateTokens as defaultTokenEstimator } from "./tokens.js";

export interface CompactionResult {
  events: Event[];
  summary: string;
  foldedCount: number;
  droppedRange?: { from: number; to: number } | undefined;
  /** Aggregated usage reported by auxiliary summary model calls. */
  auxiliaryUsage?: CompactionAuxiliaryUsage | undefined;
  /** Per-rung decision trace: which mechanism fired, why (or why skipped),
   * and the working-set tokens before/after. Cheap observability so a
   * compaction decision is auditable from the log alone. */
  rungs?: import("./rungs.js").CompactionRungTrace[] | undefined;
  /** Severest degradation tier this run reached ("verbatim" when nothing
   * changed). Named so callers never re-derive degradation from the presence
   * of a summary or trim — a fallback hard-trim reports "hard-trim" even
   * though a boundary event exists. */
  level?: import("./transcriptLevels.js").TranscriptLevel | undefined;
  /** Set when the summariser ran but no usable summary was applied. Without
   * this the caller cannot tell a clean compaction from a degraded one:
   * `"aborted"` — the run applied nothing (retryable error on a proactive
   * compaction; the original history is intact and the next trigger retries);
   * `"hard-trim-fallback"` — history WAS hard-trimmed without the model-written
   * handoff (forced runs cannot stay over window; degradation beats stuck). */
  summaryFailure?:
    | {
        cause: "error" | "degenerate";
        detail: string;
        outcome: "aborted" | "hard-trim-fallback";
      }
    | undefined;
}

// Coefficients live in geometry.ts (the single coefficient home); re-exported
// here so the long-standing import surface does not move.
export { KEEP_RECENT_TOKENS_RATIO } from "./geometry.js";
import { KEEP_RECENT_TOKENS_RATIO as KEEP_RECENT_TOKENS_RATIO_IMPL, MAX_KEEP_RECENT_TOKENS } from "./geometry.js";
/** Floor for the default token tail: on small windows the ratio alone would
 * keep too little of the active exchange. */
export const MIN_KEEP_RECENT_TOKENS = 8_000;
/** Message floor once tokens drive the cut, so a few huge recent messages
 * cannot shrink the tail to nothing. */
export const MIN_KEEP_RECENT_MESSAGES = 5;

/** Default `keepRecentTokens` for a window: up to 15% of it, floored at 8k
 * and capped at 15k so large windows do not retain an oversized raw tail. */
export function defaultKeepRecentTokens(window: number): number {
  if (!Number.isFinite(window) || window <= 0) return MIN_KEEP_RECENT_TOKENS;
  return Math.min(MAX_KEEP_RECENT_TOKENS, Math.max(MIN_KEEP_RECENT_TOKENS, Math.floor(window * KEEP_RECENT_TOKENS_RATIO_IMPL)));
}

/** Token criterion for {@link findCutoff}. */
export interface CutoffOptions {
  /** Keep at least ~this many tokens verbatim at the tail. */
  keepRecentTokens?: number | undefined;
  estimateTokens?: ((text: string) => number) | undefined;
  reasoningReplay?: ReasoningReplayPolicy | undefined;
}

/**
 * Index such that everything before it may be dropped.
 *
 * `keep` counts user/assistant messages (a message + its tool_call/tool_result
 * events count as 1). With `opts.keepRecentTokens`, tokens are the primary
 * criterion: walk back from the newest event summing
 * estimated tokens, and cut at the first message boundary at/after the point
 * where the sum reaches the budget. `keep` then acts as a floor — the cut is
 * whichever of the two keeps MORE. Either way the cut is finally pulled back so
 * no kept tool_result loses its tool_use ({@link snapCutoffToToolPairs}).
 */
export function findCutoff(events: Event[], keep: number, opts: CutoffOptions = {}): number {
  const messageIdx: number[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") messageIdx.push(i);
    else if (e.type === "message" && e.role === "assistant") messageIdx.push(i);
  }
  if (messageIdx.length <= keep) return 0; // nothing to drop
  let cut = messageIdx[messageIdx.length - keep - 1]!;
  const keepTokens = opts.keepRecentTokens;
  if (keepTokens !== undefined && keepTokens > 0) {
    cut = Math.min(cut, tokenCutoff(events, messageIdx, keepTokens, opts.estimateTokens ?? defaultTokenEstimator, opts.reasoningReplay));
  }
  // Results after the last assistant message have not been shown to the
  // model yet; dropping them would hide work the model never saw.
  const lastAssistant = lastAssistantIndex(events);
  if (lastAssistant >= 0) cut = Math.min(cut, lastAssistant);
  return snapCutoffToToolPairs(events, cut);
}

/** Token-driven cut: the first message boundary at/after the event where the
 * newest-first running total reaches `keepTokens`, and the boundary is never
 * a tool_result. If only tool output follows that point, keep its assistant
 * message. 0 when the whole transcript fits. */
function tokenCutoff(
  events: Event[],
  messageIdx: number[],
  keepTokens: number,
  est: (text: string) => number,
  reasoningReplay?: ReasoningReplayPolicy,
): number {
  let acc = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    // Policy for the current-tail cutoff is applied per isolated event; the
    // current-turn rule only matters for historical assistants far older than
    // the kept tail and is handled by the full-transcript estimate.
    acc += estimateEventTokens([events[i]!], est, reasoningReplay === "current-turn" ? undefined : reasoningReplay);
    if (acc < keepTokens) continue;
    for (const m of messageIdx) if (m >= i) return m;
    return messageIdx[messageIdx.length - 1] ?? 0;
  }
  return 0;
}

/**
 * Pull `cut` earlier until every tool_result at/after it still has its
 * tool_use in the kept range. A dropped tool_use with a kept tool_result is
 * a request providers reject.
 * No-op on a well-ordered log, where results follow their assistant message.
 */
export function snapCutoffToToolPairs(events: Event[], cut: number): number {
  if (cut <= 0 || cut >= events.length) return cut;
  const needed = new Set<string>();
  const kept = new Set<string>();
  for (let i = cut; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "tool_result") needed.add(e.toolCallId);
    else if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) if (b.type === "tool_use") kept.add(b.id);
    }
  }
  for (const id of kept) needed.delete(id);
  let out = cut;
  for (let i = cut - 1; i >= 0 && needed.size > 0; i--) {
    const e = events[i]!;
    if (e.type !== "message" || e.role !== "assistant") continue;
    let owns = false;
    for (const b of e.content) {
      if (b.type === "tool_use" && needed.delete(b.id)) owns = true;
    }
    if (owns) out = i;
  }
  return out;
}

function lastAssistantIndex(events: Event[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant") return i;
  }
  return -1;
}
