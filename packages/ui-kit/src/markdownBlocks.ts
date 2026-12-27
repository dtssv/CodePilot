// Markdown block scanner shared by client renderers. It scans block boundaries
// only; client adapters keep their own presentation projection.

import { isFenceClose, parseFenceLine } from "./fence.js";

export type Align = "left" | "center" | "right" | undefined;

export interface CanonicalListItem {
  text: string;
  task?: boolean | undefined;
  done?: boolean | undefined;
}

export type CanonicalBlock =
  | { kind: "code"; lang: string | undefined; lines: string[] }
  | { kind: "heading"; level: number; text: string }
  | {
      kind: "list";
      ordered: boolean;
      start: number;
      items: CanonicalListItem[];
    }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; align: Align[]; rows: string[][] }
  | { kind: "rule"; text: string }
  | { kind: "blank" }
  | { kind: "para"; lines: string[] };

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RULE_LINE = /^\s*(---|\*\*\*|___)\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const LIST_LINE = /^\s*([-*+]|\d+[.)])\s+/;
const ORDERED_LINE = /^\s*\d+[.)]\s+/;
const QUOTE_LINE = /^\s*>\s?/;

/** Split a table row into cells, honouring escaped pipes (`\|`). */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function alignOf(cell: string): Align {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return undefined;
}

/** Scan raw markdown into canonical blocks. Paragraphs keep raw lines so each
 * face joins them its own way (TUI folds to spaces, web keeps newlines). */
export function parseMarkdownBlocks(src: string): CanonicalBlock[] {
  const lines = src.split(/\r?\n/);
  const blocks: CanonicalBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.trim() === "") {
      blocks.push({ kind: "blank" });
      i++;
      continue;
    }

    // Fenced code — the shared primitives carry the CommonMark correctness
    // rules: bare-fence-closes, no nesting at the same length.
    if (line.trimStart().startsWith("```") && parseFenceLine(line.trim())) {
      const open = parseFenceLine(line.trim())!;
      const body: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        const raw = lines[i] ?? "";
        if (isFenceClose(raw.trim(), open.ticks)) {
          closed = true;
          break;
        }
        body.push(raw);
        i++;
      }
      if (closed) i++;
      blocks.push({ kind: "code", lang: open.info || undefined, lines: body });
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1]!.length,
        text: heading[2] ?? "",
      });
      i++;
      continue;
    }

    if (RULE_LINE.test(line)) {
      blocks.push({ kind: "rule", text: line.trim() });
      i++;
      continue;
    }

    // Table: a pipe-bearing line whose next line is the alignment separator.
    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      const header = splitTableRow(line);
      const align = splitTableRow(lines[i + 1] ?? "").map(alignOf);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }

    if (LIST_LINE.test(line)) {
      const ordered = ORDERED_LINE.test(line);
      const start = ordered ? Number(line.trim().match(/^\d+/)?.[0] ?? 1) : 1;
      const items: CanonicalListItem[] = [];
      while (i < lines.length) {
        const l = lines[i] ?? "";
        const nextOrdered = ORDERED_LINE.test(l);
        const nextUnordered = /^\s*[-*+]\s+/.test(l);
        // Do not merge `1. SECTION` with following `-` bullets into one list —
        // that strips section numbers and renumbers everything as 1,2,3…
        if (items.length > 0 && (nextOrdered || nextUnordered) && nextOrdered !== ordered) break;
        const m = l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
        if (m) {
          const body = m[1] ?? "";
          const task = body.match(/^\[([ xX])\]\s+(.*)$/);
          items.push(task ? { text: task[2] ?? "", task: true, done: task[1] !== " " } : { text: body });
          i++;
          continue;
        }
        // Indented continuation lines belong to the current item.
        if (l.trim() !== "" && items.length > 0 && /^\s{2,}/.test(l)) {
          items[items.length - 1]!.text += ` ${l.trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }

    if (QUOTE_LINE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE_LINE.test(lines[i] ?? "")) {
        body.push((lines[i] ?? "").replace(QUOTE_LINE, ""));
        i++;
      }
      blocks.push({ kind: "quote", text: body.join("\n") });
      continue;
    }

    // Paragraph: consecutive non-empty lines that are not another block. Stops
    // before a table header (so a table directly under text still renders) and
    // at a list start once content exists (a list line at position zero would
    // have scanned as a list already).
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !parseFenceLine((lines[i] ?? "").trim()) &&
      !HEADING.test(lines[i] ?? "") &&
      !(para.length > 0 && LIST_LINE.test(lines[i] ?? "")) &&
      !(para.length > 0 && RULE_LINE.test(lines[i] ?? "")) &&
      !(para.length > 0 && QUOTE_LINE.test(lines[i] ?? "")) &&
      !((lines[i] ?? "").includes("|") && TABLE_SEP.test(lines[i + 1] ?? ""))
    ) {
      para.push(lines[i] ?? "");
      i++;
    }
    if (para.length > 0) {
      blocks.push({ kind: "para", lines: para });
    } else {
      // Defensive: always make progress even on a line no rule owns.
      blocks.push({ kind: "para", lines: [line] });
      i++;
    }
  }

  return blocks;
}
