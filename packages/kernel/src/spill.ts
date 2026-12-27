// Artifact spill policy: oversized tool output goes to an artifact and the
// model sees a bounded head+tail view. Leaf module — depends only on the
// toolkernel types contract.

import type { ToolContext } from "./types.js";

/** Shared threshold for spilling large tool output to an artifact. Above this
 * many characters, a tool keeps a bounded inline view and stashes the full body
 * via {@link ToolContext.artifact}. Single-sourced so several tools enforce the
 * same budget consistently.
 *
 * Must stay strictly greater than {@link DEFAULT_SPILL_HEAD}+{@link DEFAULT_SPILL_TAIL}
 * so a just-over-threshold spill is shorter than the original (otherwise the
 * head+tail view plus marker can exceed the input, and the `omitted <= 0`
 * guard is unreachable for the defaults). */
export const ARTIFACT_THRESHOLD = 8_000;

/** Default head/tail window for {@link spillHeadTail}. */
const DEFAULT_SPILL_HEAD = 2_000;
const DEFAULT_SPILL_TAIL = 2_000;

/** Width of one visual line in the artifact navigation space. Lines wider
 * than this wrap onto consecutive visual lines in {@link chunkVisualLines},
 * so a single minified/JSON megabyte line stays pageable end-to-end instead
 * of truncating away past the first chunk (line-granular paging cannot seek
 * within a line). Matches read_file's inline per-line cap. */
export const ARTIFACT_LINE_WRAP_CHARS = 2_000;

/** Visual-line decomposition of artifact text: split on newlines, then chunk
 * each logical line into segments of at most {@link ARTIFACT_LINE_WRAP_CHARS}.
 * Every byte is reachable by paging — nothing is ever truncated away — at the
 * cost that wrap boundaries are indistinguishable from real newlines in the
 * output (documented on read_artifact). An empty logical line is one visual
 * line; a line of exactly N×WRAP chars is exactly N visual lines. */
export function chunkVisualLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.length <= ARTIFACT_LINE_WRAP_CHARS) {
      out.push(line);
      continue;
    }
    for (let i = 0; i < line.length; i += ARTIFACT_LINE_WRAP_CHARS) {
      out.push(line.slice(i, i + ARTIFACT_LINE_WRAP_CHARS));
    }
  }
  return out;
}

/** Size of the visual-line space {@link chunkVisualLines} produces, without
 * materialising the lines. The spill marker's total line count MUST equal
 * this so a startLine planned from the marker lands in the same space. */
export function countVisualLines(text: string): number {
  let n = 0;
  for (const line of text.split(/\r?\n/)) {
    n += Math.max(1, Math.ceil(line.length / ARTIFACT_LINE_WRAP_CHARS));
  }
  return n;
}

/**
 * Spill `content` to an artifact and return a bounded head+tail inline view
 * with a gap marker. Use when both ends carry signal (e.g. a command's first
 * lines AND its exit status). Unchanged at or below the threshold.
 */
export async function spillHeadTail(
  ctx: ToolContext,
  content: string,
  hint: string,
  opts: {
    head?: number | undefined;
    tail?: number | undefined;
    threshold?: number | undefined;
  } = {},
): Promise<{ content: string; artifactRef?: string | undefined }> {
  const threshold = opts.threshold ?? ARTIFACT_THRESHOLD;
  if (content.length <= threshold) return { content };
  const headBudget = opts.head ?? DEFAULT_SPILL_HEAD;
  const tailBudget = opts.tail ?? DEFAULT_SPILL_TAIL;
  // Spill is an optimisation, not a correctness dependency: when the artifact
  // write itself fails (full disk, quota, unwritable dir — the crash mode
  // class), the model must still get bounded output with the reason, never a
  // tool error that drops the command's entire output on the floor.
  let artifactRef: string | undefined;
  let spillError: string | undefined;
  try {
    artifactRef = await ctx.artifact(content, hint);
  } catch (err) {
    spillError = err instanceof Error ? err.message : String(err);
  }
  const omitted = content.length - headBudget - tailBudget;
  // Degenerate guard: if head+tail would cover (or overlap) the whole body,
  // just return it verbatim with the ref — slicing would duplicate content.
  if (omitted <= 0) return { content, artifactRef };
  // Snap to line boundaries so the inline view never cuts mid-line the way a
  // raw char slice would (read_file windows already keep whole lines).
  const headEnd = snapHeadLineEnd(content, headBudget);
  const tailStart = snapTailLineStart(content, tailBudget);
  if (tailStart <= headEnd) return { content, artifactRef };
  const omittedChars = tailStart - headEnd;
  // Line provenance in the same units read_artifact navigates: totalLines is
  // the visual-line count the retrieval API windows over (newline-split plus
  // long-line wrap), so the model can plan startLine slices instead of
  // guessing the artifact's scale from chars.
  const totalLines = countVisualLines(content);
  // The gap spans whole logical lines in the common case; a trailing newline
  // belongs to the last omitted line itself, so strip it before counting or
  // the empty segment after it would inflate the scale hint by one.
  const gapText = content.slice(headEnd, tailStart);
  const omittedLines = countVisualLines(gapText.endsWith("\n") ? gapText.slice(0, -1) : gapText);
  const marker = artifactRef
    ? `full output in artifact ${artifactRef} (${totalLines.toLocaleString()} lines total) — use read_artifact with startLine/maxLines for any slice`
    : `artifact write failed (${spillError}); no full copy was saved — narrow the command's output instead`;
  const view =
    content.slice(0, headEnd) +
    `\n\n[... ${omittedChars.toLocaleString()} chars omitted (${omittedLines.toLocaleString()} lines); ${marker} ...]\n\n` +
    content.slice(tailStart);
  return { content: view, artifactRef };
}

/** Largest index ≤ budget that ends on a newline (or budget if none). */
export function snapHeadLineEnd(content: string, budget: number): number {
  if (budget >= content.length) return content.length;
  if (budget <= 0) return 0;
  const nl = content.lastIndexOf("\n", budget - 1);
  return nl >= 0 ? nl + 1 : budget;
}

/** Smallest index ≥ length-budget that starts a line (or length-budget). */
export function snapTailLineStart(content: string, budget: number): number {
  if (budget >= content.length) return 0;
  if (budget <= 0) return content.length;
  const start = content.length - budget;
  const nl = content.indexOf("\n", start);
  if (nl < 0) return start;
  return nl + 1;
}
