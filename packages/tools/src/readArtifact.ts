// read_artifact: load the full content of an artifact written via the artifact
// spill mechanism (referenced by `art_<hash>`).

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { chunkVisualLines } from "@codepilot/kernel/spill.js";
import { INLINE_OUTPUT_TOKEN_BUDGET, truncateNumberedByBudget } from "./readFile.js";

const schema = z.object({
  ref: z.string().describe('Artifact ref ("art_<hash>").'),
  startLine: z.number().int().nonnegative().optional().describe("0-based line offset."),
  maxLines: z.number().int().positive().max(20_000).optional().describe("Max lines (default 5000)."),
});

export const readArtifactTool: ToolDef<typeof schema> = {
  name: "read_artifact",
  exposure: "deferred",
  description:
    "Read spilled tool output by `art_<hash>` ref; page with startLine/maxLines. Prefer over re-running the producer when a stub still carries the ref. " +
    "Lines wider than 2000 chars wrap to consecutive numbered lines (wrap boundaries look like newlines). " +
    "Inline output is token-budget capped with a byte ceiling like read_file; raise startLine for the next slice. Session-scoped — re-run the producer if the ref is gone.",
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
      // No cat -n prefixes — the same token target + byte ceiling as read_file.
      const { body, truncated: byteTruncated, bytes: usedBytes, tokens: usedTokens } = truncateNumberedByBudget(window);
      // The budgeter keeps whole lines only, so the emitted line count is
      // exact and the continuation never overlaps or skips content.
      const kept = byteTruncated ? (body === "" ? 0 : body.split("\n").length) : window.length;
      const notes: string[] = [];
      if (byteTruncated) {
        notes.push(
          `truncated at ${usedBytes} bytes; next startLine=${start + kept} ` +
            `(${usedTokens.toLocaleString()} of ${INLINE_OUTPUT_TOKEN_BUDGET.toLocaleString()} tokens used)`,
        );
      } else if (lineTruncated) {
        notes.push(`truncated, ${lines.length - (start + max)} more lines; next startLine=${start + max}`);
      }
      return {
        content: notes.length > 0 ? `${body}\n\n[${notes.join("; ")}]` : body,
      };
    } catch (err) {
      return {
        content: `read_artifact failed: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};
