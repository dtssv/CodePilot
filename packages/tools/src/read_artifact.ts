// read_artifact: load the full content of an artifact written via the artifact
// spill mechanism (referenced by `art_<hash>`).

import { z } from "zod";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { chunkVisualLines } from "@codepilot/toolkernel/spill.js";
import { truncateNumberedByBytes } from "./read_file.js";

/** Same inline UTF-8 budget as read_file — escape hatches must not dump unbounded blobs. */
const INLINE_OUTPUT_BUDGET_BYTES = 50 * 1024;

const schema = z.object({
  ref: z.string().describe("Artifact reference (e.g. \"art_<hash>\")."),
  startLine: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("0-based line offset."),
  maxLines: z
    .number()
    .int()
    .positive()
    .max(20_000)
    .optional()
    .describe("Max lines to return (default 5000)."),
});

export const readArtifactTool: ToolDef<typeof schema> = {
  name: "read_artifact",
  exposure: "direct",
  description:
    "Read spilled tool output by `art_<hash>` ref; window with `startLine`/`maxLines`. " +
    "Prefer this over re-running the producer when a folded stub still carries the ref. " +
    "Lines wider than 2000 chars wrap onto consecutive numbered lines, so even a single " +
    "minified/JSON mega-line is pageable end-to-end — the tradeoff is that a wrap boundary " +
    "looks exactly like a real newline in the output. " +
    "Inline output is byte-capped like `read_file`; raise `startLine` for the next slice. " +
    "Session-scoped — re-run the producer if the ref is gone.",
  inputSchema: schema,
  permission: "read",
  permissionDomain: { kind: "content" },
  async execute(input, ctx) {
    try {
      const text = await ctx.readArtifact(input.ref);
      // Visual-line space shared with the spill marker's total line count:
      // newline-split plus long-line wrap, never truncation — every byte of
      // the artifact is reachable by paging far enough.
      const lines = chunkVisualLines(text);
      const start = input.startLine ?? 0;
      const max = input.maxLines ?? 5000;
      const window = lines.slice(start, start + max);
      const lineTruncated = lines.length > start + max;
      // No cat -n prefixes — byte budget matches raw content (same helper as read_file).
      const { body, truncated: byteTruncated } = truncateNumberedByBytes(
        window,
        INLINE_OUTPUT_BUDGET_BYTES,
      );
      // truncateNumberedByBytes keeps whole lines only, so the emitted line
      // count is exact and the continuation never overlaps or skips content.
      const kept = byteTruncated ? (body === "" ? 0 : body.split("\n").length) : window.length;
      const notes: string[] = [];
      if (byteTruncated) {
        notes.push(
          `truncated at ${INLINE_OUTPUT_BUDGET_BYTES} bytes; next startLine=${start + kept}`,
        );
      } else if (lineTruncated) {
        notes.push(
          `truncated, ${lines.length - (start + max)} more lines; next startLine=${start + max}`,
        );
      }
      return {
        content: notes.length > 0 ? `${body}\n\n[${notes.join("; ")}]` : body,
      };
    } catch (err) {
      return { content: `read_artifact failed: ${(err as Error).message}`, isError: true };
    }
  },
};
