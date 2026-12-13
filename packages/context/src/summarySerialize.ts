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


/** Error tool_results keep a short diagnostic head for Errors;
 * successful bodies are omitted. */
const SUMMARY_ERROR_RESULT_CHARS = 400;
const SUMMARY_RESULT_CHARS = 800;
const SUMMARY_DEGRADED_RESULT_CHARS = 160;
const SUMMARY_USER_CLIP_CHARS = 2_000;


/** Fidelity levels for the transcript sent to the summariser. Higher levels
 * omit more detail so the request can fit a bounded input budget. */
export type SummarySerializationLevel = 0 | 1 | 2 | 3 | 4;

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const side = Math.max(1, Math.floor(maxChars / 2));
  return `${text.slice(0, side)}\n[... ${text.length - maxChars} chars omitted ...]\n${text.slice(-side)}`;
}

type ToolCallMeta = { name: string; target?: string };

/** Pull a path/pattern/query from tool_use input for summary stubs. */
function toolCallTarget(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "glob", "pattern", "query", "url", "command"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) {
      // Commands can be long — keep a short head for the stub only.
      return key === "command" && v.length > 120 ? `${v.slice(0, 120)}…` : v;
    }
  }
  return undefined;
}

function collectToolCallMeta(events: Event[]): Map<string, ToolCallMeta> {
  const meta = new Map<string, ToolCallMeta>();
  for (const e of events) {
    if (e.type !== "message") continue;
    for (const b of e.content) {
      if (b.type !== "tool_use") continue;
      meta.set(b.id, { name: b.name, target: toolCallTarget(b.input) });
    }
  }
  return meta;
}

/** Summariser input for one event. Tool bodies are stubbed (paths/meta only)
 * so the checkpoint does not paste read_file/code dumps. */
export function serializeForSummary(
  e: Event,
  callMeta: Map<string, ToolCallMeta> = new Map(),
  level: SummarySerializationLevel = 0,
): string {
  switch (e.type) {
    case "message": {
      if (level >= 4) return "";
      if (level >= 3 && e.role !== "user") return "";
      const text = e.content
        .map((b) => {
          if (b.type === "text") {
            return level >= 3 ? clipMiddle(b.text, SUMMARY_USER_CLIP_CHARS) : b.text;
          }
          if (b.type === "tool_use" && level < 3) {
            return `[call ${b.name} ${JSON.stringify(truncateToolCallInput(b.input))}]`;
          }
          return "";
        })
        .filter((s) => s !== "")
        .join("\n");
      return text ? `${e.role.toUpperCase()}: ${text}` : "";
    }
    case "tool_result": {
      const meta = callMeta.get(e.toolCallId);
      const target = meta?.target;
      const targetBit = target ? ` target=${JSON.stringify(target)}` : "";
      const refBit = e.artifactRef ? ` artifact=${e.artifactRef}` : "";
      if (level >= 2) {
        return `RESULT ${e.name}${targetBit}${refBit} (omitted)`;
      }
      const errorCap = level >= 1 ? SUMMARY_DEGRADED_RESULT_CHARS : SUMMARY_ERROR_RESULT_CHARS;
      if (e.isError) {
        const head =
          e.content.length > errorCap
            ? `${e.content.slice(0, errorCap)}…`
            : e.content;
        return `RESULT ${e.name} (error)${targetBit}${refBit}: ${head.replace(/\s+/g, " ").trim()}`;
      }
      // Success: include a bounded head of the body — the summariser cannot
      // tell verified facts from guesses when every result reads "omitted",
      // and a handoff built on guesses re-does work. Whitespace-collapsed,
      // capped; the full body stays on disk for re-reads.
      if (e.content === "") {
        return `RESULT ${e.name}${targetBit}${refBit} (empty)`;
      }
      const resultCap = level >= 1 ? SUMMARY_DEGRADED_RESULT_CHARS : SUMMARY_RESULT_CHARS;
      const body =
        e.content.length > resultCap
          ? `${e.content.slice(0, resultCap)}…`
          : e.content;
      return `RESULT ${e.name}${targetBit}${refBit} (${e.content.length} chars): ${body.replace(/\s+/g, " ").trim()}`;
    }
    case "plan": {
      if (level >= 4) return "";
      const text = `PLAN: ${e.steps.map((s) => `[${s.status}] ${s.id} ${s.title}`).join("; ")}`;
      return level >= 3 ? clipMiddle(text, SUMMARY_USER_CLIP_CHARS) : text;
    }
    case "compaction":
      if (level >= 4) return "";
      return level >= 3
        ? `EARLIER SUMMARY:\n${clipMiddle(e.summary, SUMMARY_USER_CLIP_CHARS)}`
        : `EARLIER SUMMARY:\n${e.summary}`;
    case "error":
      if (level >= 4) return "";
      return level >= 3 ? `ERROR: ${clipMiddle(e.message, SUMMARY_USER_CLIP_CHARS)}` : `ERROR: ${e.message}`;
    default:
      return "";
  }
}

/** Full transcript text fed to the summariser model. */
export function serializeEventsForSummary(
  events: Event[],
  level: SummarySerializationLevel = 0,
): string {
  const callMeta = collectToolCallMeta(events);
  return events
    .map((e) => serializeForSummary(e, callMeta, level))
    .filter((s) => s !== "")
    .join("\n---\n");
}

/** Choose the highest-fidelity serialisation whose estimated cost fits the
 * summariser input budget. Throws when even user messages cannot fit; the
 * caller then uses the deterministic local compaction path instead of paying
 * for a request that is already known to be oversized. */
export function serializeEventsForSummaryWithinBudget(
  events: Event[],
  budgetTokens: number,
  estimateTokens: (text: string) => number = defaultTokenEstimator,
): string {
  for (const level of [0, 1, 2, 3] as SummarySerializationLevel[]) {
    const text = serializeEventsForSummary(events, level);
    if (estimateTokens(text) <= budgetTokens) return text;
  }

  const renderSuffix = (start: number): string => {
    const marker = `[... ${start} oldest events omitted ...]`;
    const body = serializeEventsForSummary(events.slice(start), 3);
    return body ? `${marker}\n---\n${body}` : marker;
  };
  if (estimateTokens(renderSuffix(events.length)) > budgetTokens) {
    throw new Error("summariser input exceeds its token budget");
  }
  let lo = 1;
  let hi = events.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (estimateTokens(renderSuffix(mid)) <= budgetTokens) hi = mid;
    else lo = mid + 1;
  }
  return renderSuffix(lo);
}

const SUMMARY_REQUIRED_HEADINGS = [
  "## Goals",
  "## Concepts",
  "## Key files",
  "## Errors",
  "## Done",
  "## Pending",
  "## Current",
  "## Up next",
  "## Critical",
];

/** Structural acceptance bar for a checkpoint: non-empty and at least most of
 * the fixed handoff sections are present. Invalid output is treated as a
 * summarisation failure rather than persisted as if it were a handoff. */
export function hasSummaryStructure(text: string): boolean {
  if (!text.trim()) return false;
  const lines = new Set(text.split("\n").map((line) => line.trim()));
  const present = SUMMARY_REQUIRED_HEADINGS.filter((heading) => lines.has(heading)).length;
  return present >= Math.ceil(SUMMARY_REQUIRED_HEADINGS.length * 0.7);
}
