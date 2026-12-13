// editTypography: Unicode typographic normalization matching — the fuzzy
// strategy that locates and replaces text differing only in smart quotes,
// dashes or non-breaking spaces. Pure functions; line-ending primitives come
// from editMatch (one-way dependency).

import {
  detectLineEnding,
  withRegionEndings,
  type EditOutcome,
} from "./editMatch.js";

function normaliseTypographicCharacters(s: string): string {
  return s
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
}
export function normaliseTrailingWhitespaceTypography(s: string): string {
  return normaliseTypographicCharacters(s).replace(/\s+$/g, "");
}
/** Loose whitespace/typography normalization used only to locate hint candidates. */
export function normaliseTypography(s: string): string {
  return normaliseTypographicCharacters(s)
    .replace(/[\t ]+/g, " ")
    .replace(/^\s+|\s+$/g, "");
}
export function findTypographicRanges(
  source: string,
  search: string,
): { ranges: { start: number; end: number }[]; occurrences: number } {
  const view = source.replace(/\r\n/g, "\n");
  const normalizedView = normaliseTypographicCharacters(view);
  const normalizedSearch = normaliseTypographicCharacters(search.replace(/\r\n/g, "\n"));
  if (normalizedSearch.length === 0) return { ranges: [], occurrences: 0 };

  const removed: number[] = [];
  for (const m of source.matchAll(/\r\n/g)) {
    removed.push(m.index! - removed.length);
  }
  const toSource = (lfOffset: number): number =>
    lfOffset + removed.filter((at) => at < lfOffset).length;

  const ranges: { start: number; end: number }[] = [];
  let pos = 0;
  while (pos <= normalizedView.length) {
    const idx = normalizedView.indexOf(normalizedSearch, pos);
    if (idx < 0) break;
    ranges.push({ start: toSource(idx), end: toSource(idx + normalizedSearch.length) });
    pos = idx + normalizedSearch.length;
  }
  return { ranges, occurrences: ranges.length };
}
export function applyTypographicReplacement(
  original: string,
  args: { search: string; replace: string; global_replace?: boolean },
): EditOutcome | null {
  const found = findTypographicRanges(original, args.search);
  if (found.occurrences === 0) return null;
  const global = args.global_replace ?? false;
  if (!global && found.occurrences > 1) {
    return {
      ok: false,
      strategy: "typographic",
      occurrences: found.occurrences,
      message: `ambiguous after typographic normalization (${found.occurrences} occurrences); tighten search or pass global_replace=true`,
    };
  }

  const selected = global ? found.ranges : found.ranges.slice(0, 1);
  const fileEol = detectLineEnding(original);
  const replaceLf = args.replace.replace(/\r\n/g, "\n");
  let out = original;
  for (let i = selected.length - 1; i >= 0; i--) {
    const range = selected[i]!;
    const region = original.slice(range.start, range.end);
    const replacement = withRegionEndings(
      region,
      replaceLf,
      detectLineEnding(region) || fileEol,
    );
    out = out.slice(0, range.start) + replacement + out.slice(range.end);
  }
  return {
    ok: true,
    strategy: "typographic",
    occurrences: selected.length,
    message: out,
  };
}
