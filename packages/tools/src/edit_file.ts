// edit_file: search/replace edits with fallback match strategies (exact,
// whitespace-tolerant, typographic-tolerant, unique-line, regex) and an
// optional transactional multi-edit mode.

import { z } from "zod";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { lineDelta } from "./editMatch.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
export type { EditOutcome } from "./editMatch.js";
import { applyEditsOnOriginal } from "./editApply.js";
export { applyEdit, applyEditsOnOriginal, locateEditRanges } from "./editApply.js";
import { composeWriteResultNotices, guardDeliveryWrite, guardPath } from "./_shared.js";
import { atomicWriteFile } from "@codepilot/paths/atomicWrite.js";
import { withWriteLocks } from "./writeLock.js";
import { restoreUtf8Bom, stripUtf8Bom } from "./utf8Bom.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import {
  assertWriteBaseline,
  captureWriteBaseline,
} from "./writeBaseline.js";

/** Dominant line ending in `text` (`\r\n` when CRLF is more common, else `\n`). */
const singleEdit = z.object({
  search: z
    .string()
    .min(1)
    .describe("Exact text to find (must be non-empty)."),
  replace: z.string().describe("Replacement text."),
  global_replace: z
    .boolean()
    .optional()
    .describe("Replace every occurrence (default false)."),
  regex: z
    .boolean()
    .optional()
    .describe("Interpret `search` as a regular expression (default false)."),
});

const schema = z
  .object({
    path: z.string().describe("File path to edit."),
    search: z
      .string()
      .min(1)
      .optional()
      .describe("Exact text to find (single-edit mode; must be non-empty when set)."),
    replace: z.string().optional().describe("Replacement text (single-edit mode)."),
    global_replace: z
      .boolean()
      .optional()
      .describe("Replace every occurrence (default false)."),
    regex: z
      .boolean()
      .optional()
      .describe("Interpret `search` as a regular expression (default false)."),
    edits: z
      .array(singleEdit)
      .optional()
      .describe(
        "Multi-edit mode: an ordered list of search/replace pairs applied " +
          "atomically. Mutually exclusive with the top-level search/replace."
      ),
  })
  .refine(
    (v) => (v.edits && v.edits.length > 0) !== (v.search !== undefined),
    { message: "provide either `edits` or top-level `search`/`replace`, not both" }
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEditShape(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = { ...value };
  const pairs: [string, string][] = [
    ["oldText", "newText"],
    ["old_string", "new_string"],
  ];
  for (const [oldKey, newKey] of pairs) {
    if (
      out.search === undefined &&
      out.replace === undefined &&
      typeof out[oldKey] === "string" &&
      typeof out[newKey] === "string"
    ) {
      out.search = out[oldKey];
      out.replace = out[newKey];
    }
    delete out[oldKey];
    delete out[newKey];
  }
  if (out.global_replace === undefined && typeof out.replace_all === "boolean") {
    out.global_replace = out.replace_all;
  }
  delete out.replace_all;
  return out;
}

/** Normalize common malformed edit_file argument shapes without changing semantics. */
export function prepareEditFileArguments(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };

  if (typeof out.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(out.edits);
      if (Array.isArray(parsed)) out.edits = parsed;
      else if (isRecord(parsed)) out.edits = [parsed];
    } catch {
      return out;
    }
  } else if (isRecord(out.edits)) {
    out.edits = [out.edits];
  }

  if (Array.isArray(out.edits)) {
    out.edits = out.edits.map(normalizeEditShape);
    return out;
  }

  return normalizeEditShape(out);
}


/** Pure: given the current file text and inputs, produce the new text. */


export const editFileTool: ToolDef<typeof schema> = {
  name: "edit_file",
  exposure: "direct",
  description:
    "Search/replace on one file (prefer over write_file). Single: search/replace; " +
    "multi: edits:[{search,replace}] applied atomically in order against the **original** file " +
    "(no overlapping regions) — batch related edits in one call. " +
    "`search` must match disk: copy from read_file without `N|`/`N:` line-number prefixes; " +
    "use the smallest unique string that cannot match elsewhere. " +
    "On miss/ambiguous: fix from the error (tighten context or set global_replace) — do not resubmit the same search.",
  inputSchema: schema,
  outputSchema: z.object({
    path: z.string(),
    edits: z.number(),
    linesAdded: z.number(),
    linesRemoved: z.number(),
  }),
  permission: "write",
  permissionDomain: { kind: "path", inputField: "path", streamingPrecheck: true },
  replay: "never",
  interrupt: { behavior: "block" },
  prepareArguments: prepareEditFileArguments,
  async execute(input, ctx) {
    const guard = await guardPath(ctx, input.path, "write");
    if (guard) return guard;
    const delivery = await guardDeliveryWrite(ctx, input.path);
    if (delivery) return delivery;
    const p = resolve(ctx.cwd, input.path);
    // Lock covers read→match→write so parallel workers cannot interleave.
    return withWriteLocks([p], async () => {
      let baseline: Awaited<ReturnType<typeof captureWriteBaseline>>;
      try {
        baseline = await captureWriteBaseline(p);
      } catch (err) {
        return {
          content: `failed to read ${p}: ${(err as Error).message}`,
          isError: true,
        };
      }
      // Strip BOM for matching (model snippets from read_file rarely include it);
      // restore on write so UTF-8 BOM files stay BOM files.
      const { text: original, hadBom } = stripUtf8Bom(baseline.raw);

      // No fs_guard / requireObserved here: surgical edits gate on `search`
      // matching live disk. Blind full-replace (`write_file`) keeps the guard.

      const edits =
        input.edits && input.edits.length > 0
          ? input.edits
          : [{ search: input.search!, replace: input.replace ?? "", global_replace: input.global_replace, regex: input.regex }];

      // All edits locate against the **original** (no overlapping regions).
      const batch = applyEditsOnOriginal(original, edits);
      if (!batch.ok || batch.result === undefined) {
        // search === replace is a no-op when that text is already on disk.
        // Reporting it as an error cancels later exclusive tools in the batch.
        const identical = edits.every((edit) => !edit.regex && edit.search === (edit.replace ?? ""));
        const present = edits.every((edit) => {
          const haystack = original.replace(/\r\n/g, "\n");
          const needle = edit.search.replace(/\r\n/g, "\n");
          return needle.length > 0 && haystack.includes(needle);
        });
        if (identical && present) {
          return {
            content: `edit_file: no changes to apply on ${p} (content already matched).`,
            structuredContent: { path: p, edits: 0, linesAdded: 0, linesRemoved: 0 },
          };
        }
        const droppedHint = ctx.isCompactedDroppedPath?.(p)
          ? ` This file's earlier content was dropped during context compaction — call read_file on ${p} before retrying.`
          : "";
        return {
          content: `edit_file failed (${batch.strategy}): ${batch.message}. No changes were written.${droppedHint}`,
          isError: true,
        };
      }
      const working = batch.result;
      const deltas = batch.applied;
      const applied = deltas.map(
        (d, i) =>
          `#${i + 1} ${d.strategy} (${d.occurrences} occurrence${d.occurrences === 1 ? "" : "s"})`,
      );

      if (working === original) {
        return {
          content: `edit_file: no changes to apply on ${p} (content already matched).`,
          structuredContent: { path: p, edits: 0, linesAdded: 0, linesRemoved: 0 },
        };
      }

      // External writer may have landed while we matched — refuse rather than
      // clobber. Fail closed if the baseline cannot be re-verified.
      const fresh = await assertWriteBaseline(p, baseline);
      if (!fresh.ok) {
        if (fresh.currentRaw !== undefined && fresh.currentStat) {
          try {
            ctx.observeFile?.(
              p,
              fresh.currentStat,
              hashFileContent(Buffer.from(fresh.currentRaw, "utf-8")),
            );
          } catch {
            /* best-effort: keep the conflict visible to later edits */
          }
        }
        return {
          content: `edit_file failed: ${fresh.message}`,
          isError: true,
        };
      }

      const written = restoreUtf8Bom(working, hadBom);
      await atomicWriteFile(p, written, "utf-8");
      try {
        const st = await stat(p);
        ctx.reobserveFile?.(
          p,
          { mtimeMs: st.mtimeMs, size: st.size },
          hashFileContent(Buffer.from(written, "utf-8")),
        );
      } catch {
        /* best-effort */
      }
      if (ctx.emitEvent) {
        for (let i = 0; i < deltas.length; i++) {
          try {
            await ctx.emitEvent({
              type: "edit_delta",
              path: p,
              index: i,
              total: deltas.length,
              strategy: deltas[i]!.strategy,
              occurrences: deltas[i]!.occurrences,
            });
          } catch {
            /* best-effort */
          }
        }
      }
      const delta = lineDelta(original, working);
      const deltaStr =
        delta.added > 0 ? `+${delta.added} lines` : delta.removed > 0 ? `-${delta.removed} lines` : "same line count";
      // postWrite note + once-only deeper-subtree instruction injection —
      // composition lives in the shared helper so every mutating tool agrees.
      const note = await composeWriteResultNotices(p, ctx);
      // Diff is for permission preview / UI only — keep tool_result to a short summary.
      return {
        content:
          `applied ${applied.length} edit(s) to ${p} (${deltaStr})\n${applied.join("\n")}${note}`,
        structuredContent: {
          path: p,
          edits: applied.length,
          linesAdded: delta.added,
          linesRemoved: delta.removed,
        },
      };
    });
  },
};
