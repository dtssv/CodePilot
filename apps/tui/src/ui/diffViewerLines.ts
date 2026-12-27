/**
 * Pure display-line builder for the TUI diff viewer. Converts the shared
 * ui-kit DiffModel into unified or side-by-side styled cells, preserving
 * inline word-level spans for changed lines.
 */
import { buildSideBySideRows, buildUnifiedRows, type DiffCell, type DiffModel, type DiffSpan, type DiffViewMode, diffLinePrefix } from "@codepilot/ui-kit";

import { padToWidth, textWidth } from "./textWidth.js";

export type DiffSegmentKind = "line-no" | "prefix" | "same" | "add" | "del" | "meta";

const EMPTY_DIFF_COPY = {
  newFile: "  (new file — no hunk body in diff)",
  empty: "  (binary or empty diff)",
};

export interface DiffSegment {
  text: string;
  kind: DiffSegmentKind;
}

export type DiffCellKind = "context" | "add" | "remove" | "meta";

export interface DiffDisplayCell {
  width: number;
  text: string;
  kind: DiffCellKind;
  segments: DiffSegment[];
}

export interface DiffDisplayLine {
  kind: "unified" | "split";
  text: string;
  cells: DiffDisplayCell[];
}

function charWidth(ch: string): number {
  return Math.max(0, textWidth(ch));
}

function pushSegment(segments: DiffSegment[], kind: DiffSegmentKind, text: string): void {
  if (text.length === 0) return;
  const last = segments[segments.length - 1];
  if (last && last.kind === kind) last.text += text;
  else segments.push({ kind, text });
}

function segmentsText(segments: readonly DiffSegment[]): string {
  let out = "";
  for (const segment of segments) out += segment.text;
  return out;
}

/** Clip styled segments to at most `width` display cells, ending in "…". */
export function clipSegments(segments: readonly DiffSegment[], width: number): DiffSegment[] {
  const max = Math.max(0, width);
  let total = 0;
  for (const segment of segments) total += textWidth(segment.text);
  if (total <= max) return segments.map((segment) => ({ ...segment }));
  if (max <= 0) return [];
  const target = max - 1;
  const out: DiffSegment[] = [];
  let used = 0;
  let clipped = false;
  for (const segment of segments) {
    let part = "";
    for (const ch of segment.text) {
      const cw = charWidth(ch);
      if (used + cw > target) {
        clipped = true;
        break;
      }
      part += ch;
      used += cw;
    }
    pushSegment(out, segment.kind, part);
    if (clipped) break;
  }
  pushSegment(out, out[out.length - 1]?.kind ?? "same", "…");
  return out;
}

/** Wrap styled segments to `width` columns, preserving span kinds per run. */
export function wrapSegments(segments: readonly DiffSegment[], width: number): DiffSegment[][] {
  const max = Math.max(1, width);
  const lines: DiffSegment[][] = [];
  let current: DiffSegment[] = [];
  let used = 0;
  for (const segment of segments) {
    for (const ch of segment.text) {
      const cw = charWidth(ch);
      if (used + cw > max && used > 0) {
        lines.push(current);
        current = [];
        used = 0;
      }
      pushSegment(current, segment.kind, ch);
      used += cw;
    }
  }
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines;
}

function lineSpansToSegments(spans: readonly DiffSpan[], kind: DiffCellKind): DiffSegment[] {
  if (kind === "meta") return spans.map((span) => ({ kind: "meta" as const, text: span.text }));
  if (kind === "add") {
    return spans.map((span) => ({ kind: span.kind === "add" ? ("add" as const) : ("same" as const), text: span.text }));
  }
  if (kind === "remove") {
    return spans.map((span) => ({ kind: span.kind === "del" ? ("del" as const) : ("same" as const), text: span.text }));
  }
  return spans.map((span) => ({ kind: "same" as const, text: span.text }));
}

function wrapUnifiedMeta(text: string, width: number): DiffDisplayLine[] {
  const plain = text.replace(/\t/g, "    ");
  const chunks = wrapSegments([{ kind: "meta", text: plain }], width);
  return chunks.map((segments) => {
    const clipped = clipSegments(segments, width);
    return {
      kind: "unified",
      text: segmentsText(clipped),
      cells: [{ width, text: segmentsText(clipped), kind: "meta", segments: clipped }],
    };
  });
}

function buildUnifiedDisplay(model: DiffModel, width: number): DiffDisplayLine[] {
  const contentWidth = Math.max(4, width);
  const out: DiffDisplayLine[] = [];
  if (model.binary) return wrapUnifiedMeta("binary file", contentWidth);
  if (model.lines.length === 0) return wrapUnifiedMeta(model.isNew ? EMPTY_DIFF_COPY.newFile : EMPTY_DIFF_COPY.empty, contentWidth);
  for (const row of buildUnifiedRows(model)) {
    if (row.kind === "meta") {
      out.push(...wrapUnifiedMeta(row.line.text, contentWidth));
      continue;
    }
    const cellKind: DiffCellKind = row.kind === "add" ? "add" : row.kind === "remove" ? "remove" : "context";
    const segments: DiffSegment[] = [{ kind: "prefix", text: row.prefix }];
    for (const seg of lineSpansToSegments(row.line.spans, cellKind)) pushSegment(segments, seg.kind, seg.text);
    const wrapped = wrapSegments(segments, contentWidth);
    wrapped.forEach((chunk, index) => {
      const clipped = clipSegments(chunk, contentWidth);
      const text = segmentsText(clipped);
      void index;
      out.push({
        kind: "unified",
        text,
        cells: [{ width: contentWidth, text, kind: cellKind, segments: clipped }],
      });
    });
  }
  return out;
}

function cellFromSide(cell: DiffCell | undefined, width: number, fallbackKind: DiffCellKind): DiffDisplayCell {
  if (!cell) {
    return { width, text: "", kind: "context", segments: [] };
  }
  const kind: DiffCellKind = cell.kind === "add" ? "add" : cell.kind === "remove" ? "remove" : cell.kind === "meta" ? "meta" : "context";
  const lineNo = cell.lineNo !== undefined ? String(cell.lineNo).padStart(4) : "    ";
  const segments: DiffSegment[] = [
    { kind: "line-no", text: lineNo },
    { kind: "prefix", text: ` ${diffLinePrefix(cell.kind)} ` },
    ...lineSpansToSegments(cell.spans, kind),
  ];
  const clipped = clipSegments(segments, width);
  return { width, text: segmentsText(clipped), kind: clipped.length === 0 ? fallbackKind : kind, segments: clipped };
}

function buildSplitDisplay(model: DiffModel, width: number): DiffDisplayLine[] {
  const total = Math.max(10, width);
  const leftWidth = Math.max(4, Math.floor((total - 3) / 2));
  const rightWidth = Math.max(4, total - 3 - leftWidth);
  const out: DiffDisplayLine[] = [];
  if (model.binary) return wrapUnifiedMeta("binary file", total);
  if (model.lines.length === 0) return wrapUnifiedMeta(model.isNew ? EMPTY_DIFF_COPY.newFile : EMPTY_DIFF_COPY.empty, total);
  for (const row of buildSideBySideRows(model)) {
    if (row.kind === "meta") {
      const meta = clipSegments([{ kind: "meta", text: row.meta?.text ?? "" }], total);
      const text = segmentsText(meta);
      out.push({ kind: "split", text, cells: [{ width: total, text, kind: "meta", segments: meta }] });
      continue;
    }
    const left = cellFromSide(row.left, leftWidth, "remove");
    const right = cellFromSide(row.right, rightWidth, "add");
    out.push({
      kind: "split",
      text: `${padToWidth(left.text, leftWidth)} │ ${right.text}`,
      cells: [left, right],
    });
  }
  return out;
}

/** Build the display lines for one file in the requested view mode. */
export function buildDiffDisplayLines(model: DiffModel, mode: DiffViewMode, width: number): DiffDisplayLine[] {
  return mode === "side-by-side" ? buildSplitDisplay(model, width) : buildUnifiedDisplay(model, width);
}
