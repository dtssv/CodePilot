// Text geometry for search/replace editing: line-ending-preserving line model
// plus the fallback match machinery (exact, LF-view, typographic-tolerant,
// whitespace/normalized-block tolerant). Pure string operations — no IO, no
// schema, no tool wiring; the application layer lives in edit_file.ts.

export interface EditOutcome {
  ok: boolean;
  strategy: string;
  occurrences: number;
  message: string;
}

export function detectLineEnding(text: string): "\r\n" | "\n" {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}

/** One logical line plus the ending bytes that followed it (empty if EOF). */
export interface LineWithEol {
  body: string;
  eol: string;
}

/** Split `text` into lines while retaining each line's original CR/LF/CRLF bytes. */
export function splitLinesWithEol(text: string): LineWithEol[] {
  const parts: LineWithEol[] = [];
  const re = /\r\n|\n|\r/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    parts.push({ body: text.slice(last, m.index), eol: m[0]! });
    last = m.index + m[0]!.length;
  }
  if (last < text.length || parts.length === 0) {
    parts.push({ body: text.slice(last), eol: "" });
  }
  return parts;
}

function joinLinesWithEol(lines: LineWithEol[]): string {
  return lines.map((l) => l.body + l.eol).join("");
}

export function closestSnippet(original: string, search: string): string | null {
  const searchLines = search.split(/\r?\n/).slice(0, 12);
  if (searchLines.length === 0 || searchLines.every((l) => l === "")) return null;
  const lines = original.split(/\r?\n/);
  const window = searchLines.length;
  if (window > lines.length) return null;
  let bestScore = 0;
  let bestStart = 0;
  for (let i = 0; i + window <= lines.length; i++) {
    let score = 0;
    for (let j = 0; j < window; j++) {
      const a = normaliseLine(lines[i + j]!);
      const b = normaliseLine(searchLines[j]!);
      if (a === b) score += 2;
      else if (b.length > 0 && (a.includes(b) || b.includes(a))) score += 1;
      else {
        // Token overlap for near-misses ("hello wrld" ≈ "hello world").
        for (const tok of b.split(/\s+/)) {
          if (tok.length > 2 && a.includes(tok)) score += 1;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }
  // Require at least one soft match so we don't echo an unrelated window.
  if (bestScore < 1) return null;
  return lines
    .slice(bestStart, bestStart + window)
    .map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l))
    .join("\n");
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Match `search` against a CRLF→LF view of `source`, map hit offsets back to
 * the original buffer, and rebuild each replaced span so untouched regions keep
 * their original CR/LF/CRLF bytes. Returns null when there is no match.
 */
export function replaceViaLfView(
  source: string,
  search: string,
  replace: string,
  globalReplace: boolean,
): EditOutcome | null {
  const view = source.replace(/\r\n/g, "\n");
  const searchLf = search.replace(/\r\n/g, "\n");
  const replaceLf = replace.replace(/\r\n/g, "\n");
  if (searchLf.length === 0) return null;

  // For each LF index, how many extra `\r` bytes precede it in `source`.
  const removed: number[] = [];
  for (const m of source.matchAll(/\r\n/g)) {
    removed.push(m.index! - removed.length);
  }
  const toSource = (lfOffset: number): number =>
    lfOffset + removed.filter((at) => at < lfOffset).length;

  const hits: { start: number; end: number }[] = [];
  let pos = 0;
  while (pos <= view.length) {
    const idx = view.indexOf(searchLf, pos);
    if (idx < 0) break;
    hits.push({ start: toSource(idx), end: toSource(idx + searchLf.length) });
    if (!globalReplace) break;
    pos = idx + searchLf.length;
  }
  if (hits.length === 0) return null;
  if (!globalReplace && countOccurrences(view, searchLf) > 1) {
    return {
      ok: false,
      strategy: "exact",
      occurrences: countOccurrences(view, searchLf),
      message: `ambiguous: ${countOccurrences(view, searchLf)} occurrences (pass global_replace=true to replace all)`,
    };
  }

  const fileEol = detectLineEnding(source);
  let out = source;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i]!;
    const region = source.slice(h.start, h.end);
    const spliced = withRegionEndings(region, replaceLf, detectLineEnding(region) || fileEol);
    out = out.slice(0, h.start) + spliced + out.slice(h.end);
  }
  return {
    ok: true,
    strategy: "exact",
    occurrences: hits.length,
    message: out,
  };
}

/**
 * Join `replacement` (LF-separated) using line-ending bytes from `region` so
 * unchanged context lines inside a match keep their original endings.
 */
export function withRegionEndings(region: string, replacement: string, fallback: string): string {
  const before = splitLinesWithEol(region);
  const afterBodies = replacement.split("\n");
  const endings = before.map((l) => l.eol);
  return afterBodies
    .map((line, index) => {
      if (index === afterBodies.length - 1) return line;
      return line + (endings[index] && endings[index]!.length > 0 ? endings[index]! : fallback);
    })
    .join("");
}

export function findNormalizedLineBlocks(
  original: string,
  search: string,
  normalise: (line: string) => string,
): { start: number; end: number }[] {
  const searchLines = splitLinesWithEol(search);
  const lines = splitLinesWithEol(original);
  if (searchLines.length === 0 || searchLines.length > lines.length) return [];
  const wanted = searchLines.map((line) => normalise(line.body));
  const blocks: { start: number; end: number }[] = [];
  for (let i = 0; i + searchLines.length <= lines.length; i++) {
    let matches = true;
    for (let j = 0; j < wanted.length; j++) {
      if (normalise(lines[i + j]!.body) !== wanted[j]) {
        matches = false;
        break;
      }
    }
    const lastSearch = searchLines[searchLines.length - 1]!;
    const lastTarget = lines[i + searchLines.length - 1]!;
    if (lastSearch.eol.length > 0 && lastTarget.eol.length === 0) matches = false;
    if (matches) blocks.push({ start: i, end: i + searchLines.length });
  }
  return blocks;
}

export function nonOverlappingBlocks(blocks: { start: number; end: number }[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let end = -1;
  for (const block of blocks) {
    if (block.start < end) continue;
    out.push(block);
    end = block.end;
  }
  return out;
}

export function applyNormalizedLineBlocks(
  original: string,
  args: { search: string; replace: string; global_replace?: boolean },
  normalise: (line: string) => string,
  strategy: string,
): EditOutcome | null {
  const blocks = findNormalizedLineBlocks(original, args.search, normalise);
  if (blocks.length === 0) return null;
  const global = args.global_replace ?? false;
  if (!global && blocks.length > 1) {
    return {
      ok: false,
      strategy,
      occurrences: blocks.length,
      message: `ambiguous after ${strategy} normalization (${blocks.length} blocks); tighten search or pass global_replace=true`,
    };
  }
  const selected = global ? nonOverlappingBlocks(blocks) : [blocks[0]!];
  return {
    ok: true,
    strategy,
    occurrences: selected.length,
    message: applyBlockReplacements(
      original,
      args.replace,
      selected,
      splitLinesWithEol(args.search).at(-1)?.eol.length === 0,
    ),
  };
}

export function normaliseLine(s: string): string {
  return s.replace(/\s+$/g, "").replace(/^\s+/g, "");
}

export function applyBlockReplacements(
  original: string,
  replacement: string,
  blocks: { start: number; end: number }[],
  preserveFinalEol = true,
): string {
  const lines = splitLinesWithEol(original);
  // Apply in reverse so indices stay stable.
  const sorted = [...blocks].sort((a, b) => b.start - a.start);
  for (const b of sorted) {
    const region = lines.slice(b.start, b.end);
    const fallbackEol =
      region.find((l) => l.eol.length > 0)?.eol ?? detectLineEnding(original);
    const replacementLines = splitLinesWithEol(replacement);
    const replacementEndsEol = replacementLines[replacementLines.length - 1]!.eol.length > 0;
    const next: LineWithEol[] = replacementLines.map((line, i) => {
      if (i === replacementLines.length - 1 && !replacementEndsEol) {
        return {
          body: line.body,
          eol: preserveFinalEol ? region[region.length - 1]?.eol ?? "" : "",
        };
      }
      return { body: line.body, eol: region[i]?.eol || fallbackEol };
    });
    lines.splice(b.start, b.end - b.start, ...next);
  }
  return joinLinesWithEol(lines);
}

/** Line-count delta between two texts, for the result summary. */
export function lineDelta(before: string, after: string): { added: number; removed: number } {
  const a = before.length === 0 ? 0 : before.split(/\r?\n/).length;
  const b = after.length === 0 ? 0 : after.split(/\r?\n/).length;
  return b >= a ? { added: b - a, removed: 0 } : { added: 0, removed: a - b };
}

export function rangesOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Map line-index blocks to byte ranges on `original` (split on \\r?\\n). */
export function lineBlocksToByteRanges(
  original: string,
  blocks: { start: number; end: number }[],
  includeFinalEol = false,
): { start: number; end: number }[] {
  const lines = splitLinesWithEol(original);
  const starts: number[] = [];
  let off = 0;
  for (const line of lines) {
    starts.push(off);
    off += line.body.length + line.eol.length;
  }
  return blocks.map((b) => {
    const start = starts[b.start] ?? original.length;
    const last = Math.max(b.start, b.end - 1);
    const endLine = lines[last];
    const end = endLine
      ? (starts[last] ?? 0) + endLine.body.length + (includeFinalEol ? endLine.eol.length : 0)
      : start;
    return { start, end };
  });
}
