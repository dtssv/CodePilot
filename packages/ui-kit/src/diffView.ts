/** Rendering-agnostic view helpers over the unified diff model: unified and
 * side-by-side rows, inline span cells, and multi-file navigation. */

import type { DiffModel, DiffModelLine, DiffSpan } from "./diffModel.js";

export type DiffViewMode = "unified" | "side-by-side";

export interface DiffCell {
  kind: DiffModelLine["kind"];
  text: string;
  spans: DiffSpan[];
  lineNo?: number | undefined;
}

export interface DiffUnifiedRow {
  kind: DiffModelLine["kind"];
  prefix: string;
  line: DiffModelLine;
}

export interface DiffSideBySideRow {
  kind: "context" | "change" | "remove" | "add" | "meta";
  left?: DiffCell | undefined;
  right?: DiffCell | undefined;
  meta?: DiffModelLine | undefined;
}

/** Sign prefix shown before a unified diff line. */
export function diffLinePrefix(kind: DiffModelLine["kind"]): string {
  switch (kind) {
    case "add":
      return "+";
    case "remove":
      return "-";
    case "context":
      return " ";
    default:
      return "";
  }
}

function cellFromLine(line: DiffModelLine, lineNo?: number): DiffCell {
  return {
    kind: line.kind,
    text: line.text,
    spans: line.spans.map((span) => ({ ...span })),
    ...(lineNo !== undefined ? { lineNo } : {}),
  };
}

/** Unified rows carrying the sign prefix and the original model line. */
export function buildUnifiedRows(model: DiffModel): DiffUnifiedRow[] {
  return model.lines.map((line) => ({
    kind: line.kind,
    prefix: diffLinePrefix(line.kind),
    line,
  }));
}

/** Side-by-side rows pairing each removed line with the added line that
 * replaced it (word spans are already carried by both model lines). */
export function buildSideBySideRows(model: DiffModel): DiffSideBySideRow[] {
  const rows: DiffSideBySideRow[] = [];
  const lines = model.lines;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "remove") {
      const removes: DiffModelLine[] = [];
      while (i < lines.length && lines[i]!.kind === "remove") removes.push(lines[i++]!);
      const adds: DiffModelLine[] = [];
      while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
      const paired = Math.min(removes.length, adds.length);
      for (let k = 0; k < paired; k++) {
        rows.push({
          kind: "change",
          left: cellFromLine(removes[k]!, removes[k]!.oldNo),
          right: cellFromLine(adds[k]!, adds[k]!.newNo),
        });
      }
      for (let k = paired; k < removes.length; k++) {
        rows.push({ kind: "remove", left: cellFromLine(removes[k]!, removes[k]!.oldNo) });
      }
      for (let k = paired; k < adds.length; k++) {
        rows.push({ kind: "add", right: cellFromLine(adds[k]!, adds[k]!.newNo) });
      }
      continue;
    }
    if (line.kind === "add") {
      rows.push({ kind: "add", right: cellFromLine(line, line.newNo) });
      i += 1;
      continue;
    }
    if (line.kind === "context") {
      rows.push({
        kind: "context",
        left: cellFromLine(line, line.oldNo),
        right: cellFromLine(line, line.newNo),
      });
      i += 1;
      continue;
    }
    rows.push({ kind: "meta", meta: line });
    i += 1;
  }
  return rows;
}

/** Build render rows for the requested view mode. */
export function buildDiffRows(model: DiffModel, mode: "unified"): DiffUnifiedRow[];
export function buildDiffRows(model: DiffModel, mode: "side-by-side"): DiffSideBySideRow[];
export function buildDiffRows(model: DiffModel, mode: DiffViewMode): DiffUnifiedRow[] | DiffSideBySideRow[];
export function buildDiffRows(model: DiffModel, mode: DiffViewMode): DiffUnifiedRow[] | DiffSideBySideRow[] {
  return mode === "side-by-side" ? buildSideBySideRows(model) : buildUnifiedRows(model);
}

/** Next/previous file index in a review set, wrapping at the ends. */
export function cycleDiffFileIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((current + delta) % count) + count) % count;
}

/** Clamp a file-selection index into `[0, count - 1]` (0 when empty). */
export function clampDiffFileIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index));
}

/** Locate a file in a review set by its new path (falling back to old path). */
export function diffFileIndexByPath(files: readonly DiffModel[], path: string): number {
  const exact = files.findIndex((file) => file.path === path);
  if (exact >= 0) return exact;
  return files.findIndex((file) => file.oldPath === path);
}

/** Human-readable path label for a file header (rename arrow when needed). */
export function diffFileLabel(file: DiffModel): string {
  const path = file.path ?? "diff";
  if (file.oldPath && file.oldPath !== path) return `${file.oldPath} → ${path}`;
  return path;
}

/** Stable structural tags for a file's state. */
export function diffFileTags(file: DiffModel): string[] {
  const tags: string[] = [];
  if (file.isNew) tags.push("new");
  if (file.isDeleted) tags.push("deleted");
  if (file.isRename || (file.oldPath && file.oldPath !== file.path)) tags.push("renamed");
  if (file.binary) tags.push("binary");
  if (file.missingNewline) tags.push("no-newline");
  return tags;
}

export function diffTotals(files: readonly DiffModel[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    added += file.added;
    removed += file.removed;
  }
  return { added, removed };
}
