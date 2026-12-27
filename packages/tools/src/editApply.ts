// editApply: the pure edit engine — applyEdit / locateEditRanges /
// applyEditsOnOriginal. No I/O, no schema — string-in/string-out only.

import {
  applyBlockReplacements,
  applyNormalizedLineBlocks,
  closestSnippet,
  detectLineEnding,
  findNormalizedLineBlocks,
  normaliseLine,
  rangesOverlap,
  replaceViaLfView,
  splitLinesWithEol,
  withRegionEndings,
  lineBlocksToByteRanges,
  nonOverlappingBlocks,
  type EditOutcome,
} from "./editMatch.js";
import { applyTypographicReplacement, findTypographicRanges, normaliseTrailingWhitespaceTypography, normaliseTypography } from "./editTypography.js";
export type { EditOutcome } from "./editMatch.js";

export function applyEdit(
  original: string,
  args: {
    search: string;
    replace: string;
    global_replace?: boolean | undefined;
    regex?: boolean | undefined;
  },
): EditOutcome {
  if (args.search === "") {
    return {
      ok: false,
      strategy: "validate",
      occurrences: 0,
      message: "search must not be empty",
    };
  }
  // Refuse no-op edits that would only rewrite the file.
  if (!args.regex && args.search === args.replace) {
    return {
      ok: false,
      strategy: "validate",
      occurrences: 0,
      message: "search and replace are identical — no changes to apply",
    };
  }
  const global = args.global_replace ?? false;

  if (args.regex) {
    let re: RegExp;
    try {
      re = new RegExp(args.search, global ? "g" : "");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        strategy: "regex",
        occurrences: 0,
        message: `invalid regex: ${msg}`,
      };
    }
    if (!global) {
      const m = re.exec(original);
      if (!m)
        return {
          ok: false,
          strategy: "regex",
          occurrences: 0,
          message: "no match",
        };
      return {
        ok: true,
        strategy: "regex",
        occurrences: 1,
        message: original.replace(re, args.replace),
      };
    }
    const matches = original.match(new RegExp(args.search, "g"));
    const occ = matches?.length ?? 0;
    if (occ === 0)
      return {
        ok: false,
        strategy: "regex",
        occurrences: 0,
        message: "no match",
      };
    return {
      ok: true,
      strategy: "regex",
      occurrences: occ,
      message: original.replace(re, args.replace),
    };
  }

  // 1. Exact match on an LF view so CRLF / mixed endings still match model
  // search strings, then splice back into the original bytes per region.
  {
    const viaView = replaceViaLfView(original, args.search, args.replace, global);
    if (viaView) return viaView;
  }

  {
    const outcome = applyTypographicReplacement(original, args);
    if (outcome) return outcome;
  }

  {
    const outcome = applyNormalizedLineBlocks(original, args, normaliseTrailingWhitespaceTypography, "trailing-whitespace");
    if (outcome) return outcome;
  }

  // Leading-whitespace tolerance remains hint-only: collapsing indentation can
  // mis-edit indentation-sensitive languages. Surface the candidate so the
  // model can fix the search string (same spirit as an ambiguous miss).
  {
    const blocks = findNormalizedLineBlocks(original, args.search, normaliseLine);
    if (blocks.length > 0) {
      return {
        ok: false,
        strategy: "trimmed-lines",
        occurrences: blocks.length,
        message:
          blocks.length > 1
            ? `ambiguous after whitespace trim (${blocks.length} blocks); tighten search to exact indentation`
            : `whitespace-trimmed match at line ${blocks[0]!.start + 1} not applied (indent-sensitive); resubmit search with the file's exact indentation`,
      };
    }
  }

  {
    const normSearchLines = args.search.split(/\r?\n/).map(normaliseTypography);
    const lines = original.split(/\r?\n/);
    const blocks: { start: number; end: number }[] = [];
    for (let i = 0; i + normSearchLines.length <= lines.length; i++) {
      const window = lines.slice(i, i + normSearchLines.length).map(normaliseTypography);
      if (window.join("\n") === normSearchLines.join("\n")) {
        blocks.push({ start: i, end: i + normSearchLines.length });
      }
    }
    if (blocks.length > 0) {
      return {
        ok: false,
        strategy: "loose-typographic",
        occurrences: blocks.length,
        message:
          blocks.length > 1
            ? `ambiguous after typography normalization (${blocks.length} blocks); resubmit exact text from the file`
            : `typographic-normalized match at line ${blocks[0]!.start + 1} not applied; resubmit search with the file's exact characters and spacing`,
      };
    }
  }

  // 4. Single-line unique search.
  if (!args.search.includes("\n")) {
    const lines = original.split(/\r?\n/);
    const idx = lines.indexOf(args.search);
    if (idx >= 0) {
      // Confirm uniqueness.
      const occ = lines.filter((l) => l === args.search).length;
      if (occ === 1 || global) {
        return {
          ok: true,
          strategy: "single-line",
          occurrences: occ,
          message: applyBlockReplacements(original, args.replace, [{ start: idx, end: idx + 1 }]),
        };
      }
      return {
        ok: false,
        strategy: "single-line",
        occurrences: occ,
        message: `ambiguous: ${occ} identical lines`,
      };
    }
  }

  let message = "search text not found";
  if (args.replace && original.includes(args.replace)) {
    message += "; replace text is already in the file, so this edit may already be applied";
  } else {
    const closest = closestSnippet(original, args.search);
    if (closest) {
      message += `; closest match:\n${closest}`;
    }
  }
  return {
    ok: false,
    strategy: "none",
    occurrences: 0,
    message,
  };
}

/** Best-effort nearby fragment for a failed exact search (≤12 lines, 200 chars). */

/**
 * Locate replaceable byte ranges on `original` for one edit (same strategies
 * as {@link applyEdit}). Returns null when the strategy would not write.
 */
export function locateEditRanges(
  original: string,
  args: {
    search: string;
    replace: string;
    global_replace?: boolean | undefined;
    regex?: boolean | undefined;
  },
):
  | {
      ok: true;
      strategy: string;
      occurrences: number;
      ranges: { start: number; end: number }[];
      replace: string;
    }
  | { ok: false; strategy: string; occurrences: number; message: string } {
  const probe = applyEdit(original, args);
  if (!probe.ok) {
    return {
      ok: false,
      strategy: probe.strategy,
      occurrences: probe.occurrences,
      message: probe.message,
    };
  }
  const global = args.global_replace ?? false;
  const replace = args.replace;

  if (args.regex) {
    const re = new RegExp(args.search, global ? "g" : "");
    const ranges: { start: number; end: number }[] = [];
    if (!global) {
      const m = re.exec(original);
      if (m && m.index !== undefined) {
        ranges.push({ start: m.index, end: m.index + m[0].length });
      }
    } else {
      for (const m of original.matchAll(new RegExp(args.search, "g"))) {
        if (m.index !== undefined) {
          ranges.push({ start: m.index, end: m.index + m[0].length });
        }
      }
    }
    return {
      ok: true,
      strategy: "regex",
      occurrences: ranges.length,
      ranges,
      replace,
    };
  }

  {
    const view = original.replace(/\r\n/g, "\n");
    const searchLf = args.search.replace(/\r\n/g, "\n");
    if (searchLf.length > 0 && view.includes(searchLf)) {
      const removed: number[] = [];
      for (const m of original.matchAll(/\r\n/g)) {
        removed.push(m.index! - removed.length);
      }
      const toSource = (lfOffset: number): number => lfOffset + removed.filter((at) => at < lfOffset).length;
      const ranges: { start: number; end: number }[] = [];
      let pos = 0;
      while (pos <= view.length) {
        const idx = view.indexOf(searchLf, pos);
        if (idx < 0) break;
        ranges.push({
          start: toSource(idx),
          end: toSource(idx + searchLf.length),
        });
        if (!global) break;
        pos = idx + searchLf.length;
      }
      if (ranges.length > 0 && probe.strategy === "exact") {
        return {
          ok: true,
          strategy: "exact",
          occurrences: ranges.length,
          ranges,
          replace,
        };
      }
    }
  }

  if (probe.strategy === "typographic") {
    const found = findTypographicRanges(original, args.search);
    const ranges = global ? found.ranges : found.ranges.slice(0, 1);
    if (ranges.length > 0) {
      return {
        ok: true,
        strategy: probe.strategy,
        occurrences: ranges.length,
        ranges,
        replace,
      };
    }
  }

  if (probe.strategy === "trailing-whitespace") {
    const found = findNormalizedLineBlocks(original, args.search, normaliseTrailingWhitespaceTypography);
    const ranges = lineBlocksToByteRanges(
      original,
      global ? nonOverlappingBlocks(found) : found.slice(0, 1),
      (splitLinesWithEol(args.search).at(-1)?.eol.length ?? 0) > 0,
    );
    if (ranges.length > 0) {
      return {
        ok: true,
        strategy: probe.strategy,
        occurrences: ranges.length,
        ranges,
        replace,
      };
    }
  }

  if (probe.strategy === "single-line" && !args.search.includes("\n")) {
    const lines = original.split(/\r?\n/);
    const blocks: { start: number; end: number }[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === args.search) {
        blocks.push({ start: i, end: i + 1 });
        if (!global) break;
      }
    }
    if (blocks.length > 0) {
      return {
        ok: true,
        strategy: probe.strategy,
        occurrences: blocks.length,
        ranges: lineBlocksToByteRanges(original, blocks, false),
        replace,
      };
    }
  }

  // Fallback: single applyEdit result — treat whole-file replace as one span
  // only when search is unique under indexOf on LF view (should be rare).
  return {
    ok: false,
    strategy: probe.strategy,
    occurrences: probe.occurrences,
    message: `cannot locate non-overlapping ranges for strategy "${probe.strategy}"`,
  };
}

/**
 * Apply many edits against the **original** text (not a working copy). All
 * searches locate on `original`; overlapping ranges fail. Single-edit path
 * delegates to {@link applyEdit}.
 */
export function applyEditsOnOriginal(
  original: string,
  edits: Array<{
    search: string;
    replace: string;
    global_replace?: boolean | undefined;
    regex?: boolean | undefined;
  }>,
): {
  ok: boolean;
  message: string;
  strategy: string;
  occurrences: number;
  applied: { strategy: string; occurrences: number }[];
  result?: string | undefined;
} {
  if (edits.length === 0) {
    return {
      ok: false,
      message: "no edits",
      strategy: "validate",
      occurrences: 0,
      applied: [],
    };
  }
  if (edits.length === 1) {
    const outcome = applyEdit(original, edits[0]!);
    return {
      ok: outcome.ok,
      message: outcome.message,
      strategy: outcome.strategy,
      occurrences: outcome.occurrences,
      applied: outcome.ok ? [{ strategy: outcome.strategy, occurrences: outcome.occurrences }] : [],
      result: outcome.ok ? outcome.message : undefined,
    };
  }

  const planned: Array<{
    strategy: string;
    occurrences: number;
    ranges: { start: number; end: number }[];
    replace: string;
    editIndex: number;
  }> = [];

  for (let i = 0; i < edits.length; i++) {
    const loc = locateEditRanges(original, edits[i]!);
    if (!loc.ok) {
      return {
        ok: false,
        message: `edit #${i + 1} ${loc.strategy}: ${loc.message}`,
        strategy: loc.strategy,
        occurrences: loc.occurrences,
        applied: [],
      };
    }
    planned.push({ ...loc, editIndex: i });
  }

  // Flatten + sort ranges: O(n log n) adjacent check across distinct edits.
  {
    const flat: { start: number; end: number; editIndex: number }[] = [];
    for (const p of planned) {
      for (const r of p.ranges) flat.push({ start: r.start, end: r.end, editIndex: p.editIndex });
    }
    flat.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < flat.length; i++) {
      const prev = flat[i - 1]!;
      const cur = flat[i]!;
      if (prev.editIndex === cur.editIndex) continue;
      if (rangesOverlap(prev, cur)) {
        const a = Math.min(prev.editIndex, cur.editIndex) + 1;
        const b = Math.max(prev.editIndex, cur.editIndex) + 1;
        return {
          ok: false,
          message: `edit #${a} overlaps edit #${b} (regions must be disjoint on the original file)`,
          strategy: "overlap",
          occurrences: 0,
          applied: [],
        };
      }
    }
  }

  type Splice = {
    start: number;
    end: number;
    replace: string;
    editIndex: number;
  };
  const splices: Splice[] = [];
  for (const p of planned) {
    const edit = edits[p.editIndex]!;
    for (const r of p.ranges) {
      const region = original.slice(r.start, r.end);
      const fileEol = detectLineEnding(original);
      let text: string;
      if (edit.regex === true) {
        // Expand $1 / $& against this match only (range is one regex hit).
        try {
          text = region.replace(new RegExp(edit.search), edit.replace);
        } catch {
          text = edit.replace;
        }
      } else {
        text = withRegionEndings(region, p.replace.replace(/\r\n/g, "\n"), detectLineEnding(region) || fileEol);
      }
      splices.push({
        start: r.start,
        end: r.end,
        replace: text,
        editIndex: p.editIndex,
      });
    }
  }
  splices.sort((a, b) => b.start - a.start);

  let out = original;
  const fileEol = detectLineEnding(original);
  for (const s of splices) {
    const region = out.slice(s.start, s.end);
    const replacement = withRegionEndings(region, s.replace.replace(/\r\n/g, "\n"), detectLineEnding(region) || fileEol);
    out = out.slice(0, s.start) + replacement + out.slice(s.end);
  }

  return {
    ok: true,
    message: out,
    strategy: "multi",
    occurrences: splices.length,
    applied: planned.map((p) => ({
      strategy: p.strategy,
      occurrences: p.occurrences,
    })),
    result: out,
  };
}
