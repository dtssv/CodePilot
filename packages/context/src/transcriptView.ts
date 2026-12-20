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
  FORCED_SHRINK_RATIO,
  shouldCompact,
} from "./geometry.js";
import { applyToolResultPruneOverlays } from "./prune.js";
import { estimateTokens as defaultTokenEstimator, estimateMessagesTokens } from "./tokens.js";
import { truncateToolCallInput } from "./toolInput.js";



/** Cap archived tool_result bodies in the rendered archive transcript. */
const ARCHIVE_TOOL_RESULT_CHARS = 20_000;

/** Render dropped events as Markdown for the history archive: full message
 * text (a design written in chat must survive verbatim), tool calls, and
 * tool results capped with a pointer to their artifact. */
export function renderTranscriptArchive(events: Event[]): string {
  const blocks: string[] = [];
  const stamp = (e: Event): string => {
    const ts = (e as { ts?: number }).ts;
    return ts ? ` · ${new Date(ts).toISOString()}` : "";
  };
  for (const e of events) {
    switch (e.type) {
      case "message": {
        const text = e.content
          .map((b) => (b.type === "text" ? b.text : ""))
          .filter((s) => s !== "")
          .join("\n");
        const images = e.images?.length ? `\n[${e.images.length} image(s) attached]` : "";
        if (text || images) blocks.push(`### ${e.role.toUpperCase()}${stamp(e)}\n\n${text}${images}`);
        break;
      }
      case "tool_call":
        blocks.push(
          `### TOOL CALL ${e.name}${stamp(e)}\n\n${JSON.stringify(truncateToolCallInput(e.input ?? {}))}`,
        );
        break;
      case "tool_result": {
        const ref = e.artifactRef ? ` (artifact ${e.artifactRef})` : "";
        const body =
          e.content.length > ARCHIVE_TOOL_RESULT_CHARS
            ? `${e.content.slice(0, ARCHIVE_TOOL_RESULT_CHARS)}\n… [${e.content.length - ARCHIVE_TOOL_RESULT_CHARS} chars trimmed${e.artifactRef ? `; full text via read_artifact ${e.artifactRef}` : ""}]`
            : e.content;
        blocks.push(`### TOOL RESULT ${e.name}${e.isError ? " (error)" : ""}${ref}${stamp(e)}\n\n${body}`);
        break;
      }
      case "plan":
        blocks.push(`### PLAN\n\n${e.steps.map((s) => `- [${s.status}] ${s.id} ${s.title}`).join("\n")}`);
        break;
      case "compaction":
        blocks.push(`### EARLIER SUMMARY\n\n${e.summary}`);
        break;
      case "token_budget_reset":
        blocks.push(`### CONTEXT BUDGET RESET\n\n${e.message}`);
        break;
      default:
        break;
    }
  }
  return blocks.join("\n\n") + "\n";
}

/**
 * Rebuild the model-facing event list from an append-only transcript: keep
 * everything after the last summary compaction (plus the tail `keepFrom`).
 */
export function liveTranscript(persisted: Event[]): Event[] {
  const hidden = rewoundIndices(persisted);
  const visible = (_: Event, i: number): boolean => !hidden.has(i);
  let last = -1;
  let lastReset = -1;
  for (let i = 0; i < persisted.length; i++) {
    const e = persisted[i]!;
    if (e.type === "compaction" && e.kind !== "micro-fold" && !hidden.has(i)) last = i;
    if (e.type === "token_budget_reset" && !hidden.has(i)) lastReset = i;
  }
  let live: Event[];
  if (lastReset > last) {
    const boundary = persisted[lastReset]!;
    live = [
      boundary,
      ...persisted.slice(lastReset + 1).filter((e, j) => !hidden.has(lastReset + 1 + j)),
    ];
  } else if (last < 0) {
    live = hidden.size === 0 ? persisted.slice() : persisted.filter(visible);
  } else {
    const c = persisted[last] as Extract<Event, { type: "compaction" }>;
    const keepFrom = typeof c.keepFrom === "number" ? Math.min(Math.max(0, c.keepFrom), last) : last;
    const keep = (from: number, to: number) =>
      persisted.slice(from, to).filter((e, j) => !hidden.has(from + j));
    live = [c, ...keep(keepFrom, last), ...keep(last + 1, persisted.length)];
  }
  // Apply durable micro-fold stubs so resume and estimates see the same
  // pruned bodies the next provider request will send.
  return applyToolResultPruneOverlays(live);
}

/** Indices hidden by `rewind` events: each hides the span from the message it
 * names through the rewind event itself. A compaction inside a hidden span is
 * void, so the model view falls back to the pre-compaction transcript. */
export function rewoundIndices(persisted: Event[]): Set<number> {
  const hidden = new Set<number>();
  const firstIndex = new Map<string, number>();
  for (let i = 0; i < persisted.length; i++) {
    const e = persisted[i]!;
    if (e.type === "message" && !firstIndex.has(e.id)) firstIndex.set(e.id, i);
    if (e.type !== "rewind") continue;
    const from = firstIndex.get(e.toMessageId);
    if (from === undefined || from > i) continue;
    for (let j = from; j <= i; j++) hidden.add(j);
  }
  return hidden;
}

/** The displayed history: the full log minus rewound spans (compacted turns
 * stay visible — only a rewind removes turns from the UI). */
export function visibleHistory(persisted: Event[]): Event[] {
  const hidden = rewoundIndices(persisted);
  return hidden.size === 0 ? persisted.slice() : persisted.filter((_, i) => !hidden.has(i));
}
