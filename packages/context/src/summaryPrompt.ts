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

/**
 * Handoff checkpoint prompt. Fixed section order (goals → concepts → files →
 * errors → done → pending → current → next → critical) so a resuming agent can
 * find open work without pasted code.
 */
export const SUMMARY_SYSTEM_PROMPT = `You are writing a handoff checkpoint so another coding agent can continue this session without the dropped turns.

Output ONLY the Markdown below. No preamble, no closing line, no tool calls, no mention that context was compacted. Do not address the user and do not say "I". Keep every section (use "(none)" when empty). Terse single-line bullets. Whole checkpoint under ~900 tokens.

## Goals
- Every distinct user request, correction, and hard constraint for this work, in order. Quote exact wording when it matters.
- Preserve all non-superseded user messages and explicit constraints (e.g. "do not touch X", "must use Y") so early directives survive long sessions.
- Do not drop an earlier goal because a later message refined it — keep both if both still apply.
- If the user said what "done" looks like, one short line for that.

## Concepts
- Technologies, frameworks, patterns, and conventions in play — or "(none)".
- One-line each; no code dumps.

## Key files
- \`path/to/file.ts:42 — why it matters\` (at most ~15). Include examined, edited, or created paths.
- Paths + why only — NEVER paste file contents, diffs, or tool output.

## Errors
- Each error or failure hit, how it was fixed (or that it is still open), plus related user feedback — or "(none)".
- Prefer verbatim error strings / commands when diagnostic.

## Done
- Finished work and verified outcomes — or "(none)".
- When a plan exists, list every \`[completed]\` step as \`[completed] id — title\`.
- Include consequential git state when relevant (uncommitted / committed / pushed).

## Pending
- Explicitly requested work not yet started — or "(none)".
- When a plan exists, list every \`[pending]\` step as \`[pending] id — title\`. Also list unfinished user asks that are not started.

## Current
- Precisely what is in flight at this checkpoint — or "(none)".
- When a plan exists, list every \`[in_progress]\` step as \`[in_progress] id — title\`, plus partial edits and open questions waiting on the user (exact wording).
- Do not put completed work here — that belongs in Done.

## Up next
1. The single next action that continues the user's most recent explicit ask (prefer the next incomplete plan step id, or file:line) — or "(none)".
2. Optional follow-up if already clear — or "(none)".

## Critical
- Decisions and one-line why (what was picked over what).
- Constraints, preferences, open questions, traps/gotchas, and identifiers needed to continue.
- One-line facts only (e.g. \`FooService\` exports \`bar\`). Or "(none)" if empty.

Rules:
- Keep every section, even when empty; never drop a section.
- Terse bullets, not prose paragraphs.
- Preserve verbatim: file paths, commands, error strings, URLs, identifiers, env values, branch/commit names, and user-supplied literals. Never paraphrase those.
- NEVER paste file contents, diffs, or tool bodies. Transcript tool results are stubbed on purpose — record path + one-line takeaway; re-read if exact text is needed. Do not invent code.
- Distinguish verified from assumed: tool-backed facts (read/grep/test) state plainly; unaided agent claims mark as "assumed"/"unverified".
- Source separation: do not merge topics from an earlier distinct task into the current one.
- If an earlier checkpoint appears in the history: keep still-true facts, drop stale ones, merge newer progress; move finished Current items into Done; where they conflict, the newer conversation wins.
- Up next must stay aligned with the latest user request — do not invent a new task.
- Write in the user's language (the dominant language of their messages). Keep verbatim-quoted literals as-is.`;


/** Compose the summariser system prompt: the base checkpoint spec plus an
 * optional, clearly-delimited "Additional Instructions" block carrying the
 * user's compact instructions (what the summary MUST preserve). */
export function composeSummaryPrompt(extraInstructions?: string): string {
  const extra = (extraInstructions ?? "").trim();
  if (extra.length === 0) return SUMMARY_SYSTEM_PROMPT;
  return (
    SUMMARY_SYSTEM_PROMPT +
    "\n\n## Additional Instructions\n" +
    "The user has explicitly asked that the summary preserve the following. " +
    "Treat these as hard requirements and do not drop them:\n\n" +
    extra
  );
}

/**
 * Merge compact instructions from three sources (project → focus → hook) into
 * one block; later sources are appended, not erased. Blank sources are skipped
 * and exact duplicates collapsed. Returns undefined when nothing was supplied.
 */
export function mergeCompactInstructions(sources: {
  project?: string;
  focus?: string;
  hook?: string;
}): string | undefined {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of [sources.project, sources.focus, sources.hook]) {
    const trimmed = (raw ?? "").trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    parts.push(trimmed);
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
