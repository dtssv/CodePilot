// notebook_edit: edit Jupyter notebook (.ipynb) cells by index — replace
// source, change type, insert, or delete — without rewriting the whole
// file. Reads the notebook, applies the mutation in memory, writes the full
// JSON back atomically; existing cell IDs are preserved.

import { z } from "zod";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, isAbsolute } from "node:path";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { composeWriteResultNotices, guardDeliveryWrite, guardFreshWrite, guardPath } from "./shared.js";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { withWriteLocks } from "./writeLock.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { assertWriteBaseline, captureWriteBaseline } from "./writeBaseline.js";

// ---------------------------------------------------------------------------
// Notebook JSON types (minimal subset of nbformat v4)
// ---------------------------------------------------------------------------

interface NotebookCell {
  cell_type: "code" | "markdown" | "raw";
  id: string;
  source: string[];
  metadata: Record<string, unknown>;
  outputs?: unknown[] | undefined;
  execution_count?: number | null | undefined;
}

interface Notebook {
  nbformat: number;
  nbformat_minor: number;
  metadata: Record<string, unknown>;
  cells: NotebookCell[];
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const schema = z.object({
  notebook_path: z.string().describe("Absolute or cwd-relative path to the .ipynb file."),
  cell_index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Index of the cell to edit or replace (0-based). Required for " +
        "'replace' and 'delete' modes. For 'insert' mode, this is the index " +
        "BEFORE which the new cell is inserted (use cell_index = N to append " +
        "after the last cell).",
    ),
  cell_type: z
    .enum(["code", "markdown", "raw"])
    .optional()
    .describe("Cell type for 'insert' and 'replace' modes. For 'replace', omit to " + "keep the existing cell type. For 'insert', defaults to 'code'."),
  edit_mode: z
    .enum(["insert", "replace", "delete"])
    .default("replace")
    .describe(
      "'replace' (default): replace the source of the cell at cell_index. " +
        "'insert': insert a new cell before cell_index. " +
        "'delete': delete the cell at cell_index.",
    ),
  new_source: z
    .string()
    .describe(
      "The new source content for the cell. For 'replace' and 'insert', " +
        "this is the full cell source (multi-line strings are fine). For " +
        "'delete', this is ignored.",
    ),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve a path against the tool context's cwd. */
function resolvePath(p: string, cwd: string): string {
  return isAbsolute(p) ? p : join(cwd, p);
}

function parseNotebook(text: string): Notebook {
  const nb = JSON.parse(text) as Notebook;
  if (!Array.isArray(nb.cells)) {
    throw new Error("invalid notebook: missing or non-array 'cells' field");
  }
  return nb;
}

/** Read and parse a .ipynb file. Throws on missing/invalid JSON. */
async function readNotebook(path: string): Promise<Notebook> {
  const baseline = await captureWriteBaseline(path);
  return parseNotebook(baseline.raw);
}

/** Serialize a notebook back to JSON with a trailing newline. */
function serializeNotebook(nb: Notebook): string {
  return `${JSON.stringify(nb, null, 1)}\n`;
}

/** Split a string into the source-array format Jupyter uses (array of
 * lines, each line includes its trailing newline except possibly the last). */
function toSourceArray(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  // Jupyter stores source as an array where every element except the last
  // includes a trailing newline.
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i < lines.length - 1) out.push(`${lines[i]!}\n`);
    else out.push(lines[i]!); // last line, no trailing newline
  }
  return out;
}

/** Join a Jupyter source array back into a single string. */
function fromSourceArray(src: string[]): string {
  return src.join("");
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const notebookEditTool: ToolDef<typeof schema> = {
  name: "notebook_edit",
  exposure: "deferred",
  description:
    "Edit a .ipynb cell by index: replace (default), insert, or delete. " +
    "Preserves notebook JSON outside the target cell. For regular files use edit_file/write_file; to read use read_file.",
  inputSchema: schema,
  outputSchema: z.object({
    path: z.string(),
    action: z.string(),
    cellIndex: z.number().nullable(),
  }),
  permission: "write",
  permissionDomain: { kind: "path", inputField: "notebook_path" },
  replay: "never",
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    const guard = await guardPath(ctx, input.notebook_path, "write");
    if (guard) return guard;
    const delivery = await guardDeliveryWrite(ctx, input.notebook_path);
    if (delivery) return delivery;
    const path = resolvePath(input.notebook_path, ctx.cwd);

    return withWriteLocks([path], async () => {
      // Cell-index edits are blind without a view of the notebook — require a
      // prior read_file this session, and block if the file went stale since.
      let baseline: Awaited<ReturnType<typeof captureWriteBaseline>>;
      try {
        baseline = await captureWriteBaseline(path);
      } catch (err) {
        return {
          content: `Failed to read notebook: ${(err as Error).message}`,
          isError: true,
        };
      }
      const fresh = await guardFreshWrite(ctx, path, { mtimeMs: baseline.mtimeMs, size: baseline.size }, baseline.raw, { requireObserved: true });
      if (fresh) return fresh;

      let nb: Notebook;
      try {
        nb = parseNotebook(baseline.raw);
      } catch (err) {
        return {
          content: `Failed to read notebook: ${(err as Error).message}`,
          isError: true,
        };
      }

      const mode = input.edit_mode ?? "replace";
      const idx = input.cell_index;
      let resultMsg: string;
      let mutated = false;

      if (mode === "delete") {
        if (idx === undefined || idx < 0 || idx >= nb.cells.length) {
          return {
            content: `cell_index ${idx} out of range (notebook has ${nb.cells.length} cells)`,
            isError: true,
          };
        }
        const removed = nb.cells.splice(idx, 1)[0]!;
        mutated = true;
        resultMsg = `Deleted cell ${idx} (type: ${removed.cell_type}, ${removed.source.length} source line(s)). Notebook now has ${nb.cells.length} cell(s).`;
      } else if (mode === "insert") {
        const insertAt = idx ?? nb.cells.length;
        if (insertAt < 0 || insertAt > nb.cells.length) {
          return {
            content: `cell_index ${insertAt} out of range for insert (notebook has ${nb.cells.length} cells, valid insert range 0..${nb.cells.length})`,
            isError: true,
          };
        }
        const newCell: NotebookCell = {
          cell_type: input.cell_type ?? "code",
          id: randomUUID(),
          source: toSourceArray(input.new_source),
          metadata: {},
        };
        if (newCell.cell_type === "code") {
          newCell.outputs = [];
          newCell.execution_count = null;
        }
        nb.cells.splice(insertAt, 0, newCell);
        mutated = true;
        resultMsg = `Inserted ${newCell.cell_type} cell at index ${insertAt} (id: ${newCell.id}). Notebook now has ${nb.cells.length} cell(s).`;
      } else {
        // mode === "replace"
        if (idx === undefined || idx < 0 || idx >= nb.cells.length) {
          return {
            content: `cell_index ${idx} out of range (notebook has ${nb.cells.length} cells)`,
            isError: true,
          };
        }
        const cell = nb.cells[idx]!;
        const oldType = cell.cell_type;
        if (input.cell_type) {
          cell.cell_type = input.cell_type;
          if (input.cell_type === "code" && !cell.outputs) {
            cell.outputs = [];
            cell.execution_count = null;
          } else if (input.cell_type !== "code") {
            delete cell.outputs;
            delete cell.execution_count;
          }
        }
        const oldLen = cell.source.length;
        cell.source = toSourceArray(input.new_source);
        const typeChanged = oldType !== cell.cell_type;
        mutated = true;
        resultMsg =
          `Replaced cell ${idx} source (${oldLen} → ${cell.source.length} line(s))` +
          (typeChanged ? `, changed type ${oldType} → ${cell.cell_type}` : "") +
          `. Notebook has ${nb.cells.length} cell(s).`;
      }

      if (mutated) {
        const serialized = serializeNotebook(nb);
        const check = await assertWriteBaseline(path, baseline);
        if (!check.ok) {
          if (check.currentRaw !== undefined && check.currentStat) {
            try {
              ctx.observeFile?.(path, check.currentStat, hashFileContent(Buffer.from(check.currentRaw, "utf-8")));
            } catch {
              /* best-effort */
            }
          }
          return {
            content: `notebook_edit failed: ${check.message}`,
            isError: true,
          };
        }
        try {
          await atomicWriteFile(path, serialized, "utf-8");
        } catch (err) {
          return {
            content: `Cell edited in memory but failed to write notebook: ${(err as Error).message}`,
            isError: true,
          };
        }
        // Re-observe so a subsequent notebook_edit in the same session sees the
        // just-written state as fresh (not stale against the pre-write stat).
        try {
          const s = await stat(path);
          ctx.reobserveFile?.(path, { mtimeMs: s.mtimeMs, size: s.size }, hashFileContent(Buffer.from(serialized, "utf-8")));
        } catch {
          /* best-effort */
        }
      }
      return {
        content: resultMsg + (mutated ? await composeWriteResultNotices(path, ctx) : ""),
        structuredContent: {
          path,
          action: input.edit_mode,
          cellIndex: input.cell_index ?? null,
        },
      };
    });
  },
};

// ---------------------------------------------------------------------------
// Exports for testing
// ---------------------------------------------------------------------------

export { toSourceArray, fromSourceArray, readNotebook, serializeNotebook };
export type { Notebook, NotebookCell };
