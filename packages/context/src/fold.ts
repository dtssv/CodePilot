// Local tool-result folding (no LLM).

import type { Event } from "@codepilot/contracts/events.js";
import { estimateEventTokens } from "./geometry.js";
import { estimateTokens as defaultTokenEstimator } from "./tokens.js";

export interface CompactionResult {
  events: Event[];
  summary: string;
  foldedCount: number;
  droppedRange?: { from: number; to: number };
  /** Per-rung decision trace: which mechanism fired, why (or why skipped),
   * and the working-set tokens before/after. Cheap observability so a
   * compaction decision is auditable from the log alone. */
  rungs?: import("./rungs.js").CompactionRungTrace[];
  /** Severest degradation tier this run reached ("verbatim" when nothing
   * changed). Named so callers never re-derive degradation from the presence
   * of a summary or trim — a fallback hard-trim reports "hard-trim" even
   * though a boundary event exists. */
  level?: import("./transcriptLevels.js").TranscriptLevel;
  /** Set when the summariser ran but no usable summary was applied. Without
   * this the caller cannot tell a clean compaction from a degraded one:
   * `"aborted"` — the run applied nothing (retryable error on a proactive
   * compaction; the original history is intact and the next trigger retries);
   * `"hard-trim-fallback"` — history WAS hard-trimmed without the model-written
   * handoff (forced runs cannot stay over window; degradation beats stuck). */
  summaryFailure?: {
    cause: "error" | "degenerate";
    detail: string;
    outcome: "aborted" | "hard-trim-fallback";
  };
}

export interface FoldOptions {
  /** Message floor of the verbatim tail. Default 8 in count-only mode, or
   * {@link MIN_KEEP_RECENT_MESSAGES} once `keepRecentTokens` is set. */
  keepRecentMessages?: number;
  /** Token budget of the verbatim tail (primary criterion when set). Unset →
   * legacy message-count cutoff. See {@link findCutoff}. */
  keepRecentTokens?: number;
  /** Estimator for `keepRecentTokens` (defaults to the shared heuristic). */
  estimateTokens?: (text: string) => number;
  minChars?: number;
 /** Rolling tool-output window. When set, fold old tool_results once the
 * still-unfolded count exceeds this — regardless of size or token budget
 * (an early, token-independent trigger). `minChars` is ignored for these
 * overflow results. */
  maxUnfoldedToolResults?: number;
 /** Tool names whose results are folded only after every other eligible result
 * (file reads are the model's working memory; bash/grep/glob outputs summarise
 * well). */
  deferTools?: ReadonlySet<string>;
  /** Freeze map: once folded, reuse the same stub text so the prefix does not
   * churn. */
  stubMemo?: Map<string, string>;
}

/** Default defer list: reads stay verbatim until nothing else is left. */
export const FOLD_DEFER_TOOLS: ReadonlySet<string> = new Set(["read_file", "read_artifact"]);

// Coefficients live in geometry.ts (the single coefficient home); re-exported
// here so the long-standing import surface does not move.
export { DEFAULT_MAX_TOOL_RESULTS_IN_CONTEXT, KEEP_RECENT_TOKENS_RATIO } from "./geometry.js";
import { KEEP_RECENT_TOKENS_RATIO as KEEP_RECENT_TOKENS_RATIO_IMPL } from "./geometry.js";
/** Floor for the default token tail: on small windows the ratio alone would
 * keep too little of the active exchange. */
export const MIN_KEEP_RECENT_TOKENS = 8_000;
/** Message floor once tokens drive the cut, so a few huge recent messages
 * cannot shrink the tail to nothing. */
export const MIN_KEEP_RECENT_MESSAGES = 5;

/** Default `keepRecentTokens` for a window: 15% of it, never below 8k. */
export function defaultKeepRecentTokens(window: number): number {
  if (!Number.isFinite(window) || window <= 0) return MIN_KEEP_RECENT_TOKENS;
  return Math.max(MIN_KEEP_RECENT_TOKENS, Math.floor(window * KEEP_RECENT_TOKENS_RATIO_IMPL));
}

/** Token criterion for {@link findCutoff}. */
export interface CutoffOptions {
  /** Keep at least ~this many tokens verbatim at the tail. */
  keepRecentTokens?: number;
  estimateTokens?: (text: string) => number;
}

/** Pure pass that folds old tool_result content into a short stub + summary. */
export function foldToolResults(
  events: Event[],
  options: FoldOptions = {}
): { events: Event[]; foldedCount: number } {
  const keep =
    options.keepRecentMessages ??
    (options.keepRecentTokens !== undefined ? MIN_KEEP_RECENT_MESSAGES : 8);
 // 1200 chars ≈ a short file read (~30 numbered lines). Anything smaller is
 // almost certainly still useful verbatim; folding it saves little and costs
 // a re-read. The fold-for-budget escalation path lowers this when needed.
  const minChars = options.minChars ?? 1200;
  const defer = options.deferTools ?? FOLD_DEFER_TOOLS;
  const stubMemo = options.stubMemo;
  const cutoff = findCutoff(events, keep, {
    keepRecentTokens: options.keepRecentTokens,
    estimateTokens: options.estimateTokens,
  });
  let folded = 0;
 // Pass 1: fold everything except deferred tools. Pass 2 (only when nothing
 // else qualified): fold deferred tools too. This keeps read_file bodies
 // alive as long as there is any bash/grep output left to sacrifice.
  const eligible = (e: Event, allowDeferred: boolean): e is Event & { type: "tool_result" } =>
    e.type === "tool_result" &&
    e.content.length > minChars &&
    !e.content.startsWith("[folded tool_result") &&
    (allowDeferred || !defer.has(e.name));
  const foldAt = (e: Event & { type: "tool_result" }) => {
    folded++;
    const frozen = stubMemo?.get(e.toolCallId);
    const content = frozen ?? summariseToolResult(e);
    if (stubMemo && !frozen) stubMemo.set(e.toolCallId, content);
    return { ...e, content, artifactRef: e.artifactRef ?? undefined };
  };
  let out = events.map((e, idx) => {
    if (idx >= cutoff || !eligible(e, false)) return e;
    return foldAt(e as Event & { type: "tool_result" });
  });
  if (folded === 0) {
    out = events.map((e, idx) => {
      if (idx >= cutoff || !eligible(e, true)) return e;
      return foldAt(e as Event & { type: "tool_result" });
    });
  }
  // Rolling tool-output window: once still-unfolded old results exceed
  // `maxUnfoldedToolResults`, fold the oldest down to that count — even if each
  // is under `minChars`. Deferred tools (read_file) folded last, preserving order.
  const cap = options.maxUnfoldedToolResults;
  if (cap !== undefined && cap >= 0) {
    out = foldRollingWindow(out, cutoff, cap, defer, foldAt);
  }
  return { events: out, foldedCount: folded };
}

/** Fold the oldest unfolded tool_results before `cutoff` until at most `cap`
 * remain, ignoring the per-result size floor. Oldest first; within the same
 * age, non-deferred (bash/grep) before deferred (read_file). */
function foldRollingWindow(
  events: Event[],
  cutoff: number,
  cap: number,
  defer: ReadonlySet<string>,
  foldAt: (e: Event & { type: "tool_result" }) => Event,
): Event[] {
  const isUnfolded = (e: Event): e is Event & { type: "tool_result" } =>
    e.type === "tool_result" && !e.content.startsWith("[folded tool_result");
  const oldIdx: number[] = [];
  for (let i = 0; i < cutoff; i++) if (isUnfolded(events[i]!)) oldIdx.push(i);
  const overflow = oldIdx.length - cap;
  if (overflow <= 0) return events;
  // Prefer folding non-deferred results first; take the oldest `overflow`.
  const ordered = [
    ...oldIdx.filter((i) => !defer.has((events[i] as Event & { type: "tool_result" }).name)),
    ...oldIdx.filter((i) => defer.has((events[i] as Event & { type: "tool_result" }).name)),
  ];
  const toFold = new Set(ordered.slice(0, overflow));
  return events.map((e, idx) =>
    toFold.has(idx) ? foldAt(e as Event & { type: "tool_result" }) : e,
  );
}

/** Build the short stub that replaces a full tool_result body in the model view. */
export function buildToolResultStub(e: Event & { type: "tool_result" }): string {
  return summariseToolResult(e);
}

function summariseToolResult(e: Event & { type: "tool_result" }): string {
  const head = e.content.slice(0, 160).replace(/\s+/g, " ");
  const tail = e.content.length > 400
    ? `... [${e.content.length - 240} chars elided] ... ` + e.content.slice(-80).replace(/\s+/g, " ")
    : "";
 // The model must read this as "already done", not as a gap to re-fill —
 // otherwise it re-runs the same read once the original output is folded.
 // Explicitly forbid re-calling the same tool (esp. read_file) — that is
 // the #1 fold-induced doom loop we have observed in real sessions.
  const refetch = e.artifactRef
    ? ` If you truly need the full text again, call read_artifact with ref ${e.artifactRef} — do NOT re-call ${e.name} on the same target.`
    : ` Do NOT re-call ${e.name} for the same target; work from the summary below or ask the user.`;
 // Provenance tag so a later summary (or the model) can tell a tool-verified
 // fact from an unverified claim. Read/search tools yield ground truth about
 // files; mutating/exec tools are actions, not facts to cite.
  const tag = provenanceTag(e.name, e.isError === true);
  return `[folded tool_result of ${e.name} (${e.content.length} chars) ${tag} — this call already ran and you already saw its output.${refetch}${
    e.artifactRef ? ` artifactRef=${e.artifactRef}` : ""
  }]\n${head}${tail}`;
}

/** Classify a folded tool result's provenance for later citation/summary. */
function provenanceTag(toolName: string, isError: boolean): string {
  if (isError) return "[ERROR]";
  switch (toolName) {
    case "read_file":
    case "read_artifact":
    case "grep":
    case "glob":
    case "ls":
    case "diagnostics":
    case "lsp_navigate":
      return "[VERIFIED via tool output]";
    case "web_fetch":
    case "web_search":
      return "[EXTERNAL — verify before citing]";
    default:
      return "[ACTION]";
  }
}

/**
 * Index such that everything before it may be folded / dropped.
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
  if (messageIdx.length <= keep) return 0; // nothing to fold
  let cut = messageIdx[messageIdx.length - keep - 1]!;
  const keepTokens = opts.keepRecentTokens;
  if (keepTokens !== undefined && keepTokens > 0) {
    cut = Math.min(
      cut,
      tokenCutoff(events, messageIdx, keepTokens, opts.estimateTokens ?? defaultTokenEstimator),
    );
  }
 // Results after the last assistant message have not been shown to the
 // model yet; folding them would tell it "you already saw this" when it
 // never did.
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
): number {
  let acc = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    acc += estimateEventTokens([events[i]!], est);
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
