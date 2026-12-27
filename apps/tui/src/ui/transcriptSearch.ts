// Transcript search over the rendered row projection: the search surface is
// exactly what the user sees — user prompts, assistant text, tool output is
// excluded (it dominates noise), but errors, system notices and compaction
// summaries are in, since "where was that error" is a top use case.

import type { Row } from "./state.js";

export interface SearchMatch {
  /** Index into the visible rows array passed to {@link searchRows}. */
  rowIndex: number;
  /** Row key — stable transcript-entry anchor for viewport jumps. */
  key: string;
  /** Short context around the first hit, for picker/notice display. */
  snippet: string;
}

/** Searchable plain-text content of a row, or "" for non-text rows. */
export function rowSearchText(row: Row): string {
  switch (row.kind) {
    case "user":
      return row.text;
    case "assistant":
      return row.msg.text;
    case "error":
      return row.message;
    case "system":
    case "system_notice":
      return row.text;
    case "compaction":
    case "branch_summary":
      return row.summary;
    default:
      return "";
  }
}

function snippetAround(text: string, at: number, halfwidth = 30): string {
  const start = Math.max(0, at - halfwidth);
  const end = Math.min(text.length, at + halfwidth);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return prefix + text.slice(start, end).replace(/\s+/g, " ").trim() + suffix;
}

/** Case-insensitive substring search across rows, chronological order. */
export function searchRows(rows: readonly Row[], keys: readonly string[], query: string): SearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const out: SearchMatch[] = [];
  rows.forEach((row, i) => {
    const text = rowSearchText(row);
    if (!text) return;
    const at = text.toLowerCase().indexOf(q);
    if (at < 0) return;
    out.push({
      rowIndex: i,
      key: keys[i] ?? `row-${i}`,
      snippet: snippetAround(text, at),
    });
  });
  return out;
}
