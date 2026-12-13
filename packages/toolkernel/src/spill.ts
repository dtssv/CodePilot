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

/**
 * Spill `content` to an artifact and return a bounded head+tail inline view
 * with a gap marker. Use when both ends carry signal (e.g. a command's first
 * lines AND its exit status). Unchanged at or below the threshold.
 */
export async function spillHeadTail(
  ctx: ToolContext,
  content: string,
  hint: string,
  opts: { head?: number; tail?: number; threshold?: number } = {},
): Promise<{ content: string; artifactRef?: string }> {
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
  // the split-length the retrieval API windows over, so the model can plan
  // startLine slices instead of guessing the artifact's scale from chars.
  const totalLines = newlineCount(content) + 1;
  const omittedLines = visualLineCount(content.slice(headEnd, tailStart));
  const marker = artifactRef
    ? `full output in artifact ${artifactRef} (${totalLines.toLocaleString()} lines total) — use read_artifact with startLine/maxLines for any slice`
    : `artifact write failed (${spillError}); no full copy was saved — narrow the command's output instead`;
  const view =
    content.slice(0, headEnd) +
    `\n\n[... ${omittedChars.toLocaleString()} chars omitted (${omittedLines.toLocaleString()} lines); ${marker} ...]\n\n` +
    content.slice(tailStart);
  return { content: view, artifactRef };
}

function newlineCount(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/** Lines a span visually occupies: each completed newline plus a trailing
 * partial line. Line-snapped spans end on a newline, so this is exact for
 * them; mid-line cuts (no newline in budget) count the fragment as one. */
function visualLineCount(text: string): number {
  if (text.length === 0) return 0;
  const n = newlineCount(text);
  return text.endsWith("\n") ? n : n + 1;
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
