// Model-view overlays for durable compaction folds. Summary boundaries record
// folds for their retained tail; standalone micro-fold events carry older
// overlays. The full text stays in the append-only JSONL and this only shapes
// the model-facing copy rebuilt on resume/replay.

import type { Event } from "@codepilot/contracts/events.js";

export type CompactionFold = NonNullable<Extract<Event, { type: "compaction" }>["folds"]>[number];

/** Inline preview retained for an older tool result after a compaction tail
 * fold; the marker/pointer follows it and keeps the total bounded. */
const TAIL_RESULT_HEAD_CHARS = 900;
const FOLDED_TOOL_PREFIX = "[folded tool_result";

/** Latest fold record per toolCallId from durable compaction folds in `events`. */
export function collectCompactionFolds(events: readonly Event[]): Map<string, CompactionFold> {
  const folds = new Map<string, CompactionFold>();
  for (const e of events) {
    if (e.type !== "compaction") continue;
    if (!e.folds || e.folds.length === 0) continue;
    for (const f of e.folds) {
      if (f.toolCallId && f.content) folds.set(f.toolCallId, f);
    }
  }
  return folds;
}

/** Latest stub per toolCallId from durable compaction folds in `events`. */
export function collectPruneOverlays(events: readonly Event[]): Map<string, string> {
  const stubs = new Map<string, string>();
  for (const [toolCallId, f] of collectCompactionFolds(events)) stubs.set(toolCallId, f.content);
  return stubs;
}

/** Assistant message ids whose reasoning blocks are omitted from the live view. */
export function collectReasoningStripIds(events: readonly Event[]): Set<string> {
  const ids = new Set<string>();
  for (const e of events) {
    if (e.type !== "compaction" || !e.stripReasoningMessageIds) continue;
    for (const id of e.stripReasoningMessageIds) ids.add(id);
  }
  return ids;
}

/**
 * Overlay durable prune stubs onto tool_result bodies and reasoning strips onto
 * assistant messages. Original events in the JSONL are unchanged; this only
 * shapes the model-facing copy.
 */
export function applyToolResultPruneOverlays(events: readonly Event[]): Event[] {
  const stubs = collectPruneOverlays(events);
  const stripIds = collectReasoningStripIds(events);
  if (stubs.size === 0 && stripIds.size === 0) return events as Event[];
  let changed = false;
  const out = events.map((e) => {
    if (e.type === "tool_result") {
      const stub = stubs.get(e.toolCallId);
      if (!stub || e.content === stub) return e;
      changed = true;
      return { ...e, content: stub };
    }
    if (e.type === "message" && e.role === "assistant" && stripIds.has(e.id) && e.content.some((b) => b.type === "reasoning")) {
      changed = true;
      return { ...e, content: e.content.filter((b) => b.type !== "reasoning") };
    }
    return e;
  });
  return changed ? out : (events as Event[]);
}

function safeHead(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  // Do not split a surrogate pair at the cut.
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

function foldedResultStub(e: Extract<Event, { type: "tool_result" }>): string {
  const name = e.name || "tool";
  const total = e.content.length;
  const head = safeHead(e.content, TAIL_RESULT_HEAD_CHARS);
  const full = e.artifactRef ? `read_artifact ${e.artifactRef} for full text` : "re-run only if the full body is needed";
  return `${FOLDED_TOOL_PREFIX} of ${name} (${total.toLocaleString()} chars) — earlier output in this compacted turn; ${full}]\n${head}`;
}

/**
 * Compress a summary compaction's retained tail before it enters the live
 * view: older tool results are replaced with artifact-backed previews and
 * older assistant reasoning blocks are stripped. The newest assistant message
 * (the active tool-loop turn) and the tool results after it stay verbatim so
 * the model keeps the observations it is about to act on.
 *
 * Returns copied events only when something changed, plus the overlay facts
 * that belong on the compaction boundary event so resume/replay rebuilds the
 * exact same model view.
 */
export function foldRetainedTail(events: readonly Event[]): {
  events: Event[];
  folds: CompactionFold[];
  stripReasoningMessageIds: string[];
  changed: boolean;
} {
  let lastAssistant = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant <= 0) {
    return { events: events as Event[], folds: [], stripReasoningMessageIds: [], changed: false };
  }
  let changed = false;
  const folds: CompactionFold[] = [];
  const stripReasoningMessageIds: string[] = [];
  const out = events.map((e, index) => {
    if (index >= lastAssistant) return e;
    if (e.type === "tool_result") {
      if (e.content.length <= TAIL_RESULT_HEAD_CHARS + 200 || e.content.startsWith(FOLDED_TOOL_PREFIX)) return e;
      const content = foldedResultStub(e);
      folds.push({
        toolCallId: e.toolCallId,
        content,
        originalChars: e.content.length,
        ...(e.name ? { name: e.name } : {}),
      });
      changed = true;
      return { ...e, content };
    }
    if (e.type === "message" && e.role === "assistant" && e.content.some((b) => b.type === "reasoning")) {
      stripReasoningMessageIds.push(e.id);
      changed = true;
      return { ...e, content: e.content.filter((b) => b.type !== "reasoning") };
    }
    return e;
  });
  return {
    events: changed ? out : (events as Event[]),
    folds,
    stripReasoningMessageIds,
    changed,
  };
}
