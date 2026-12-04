// ripgrep line-oriented output parsing. `--column` hit lines carry the first
// match's byte column so long-line previews can center on the match; context
// lines carry no column even in `--column` output.

import { relative, sep } from "node:path";
import type { GrepHit } from "./grep.js";
import { windowGrepLine, clampGrepLine, byteColumnToCharIndex } from "./grepWindow.js";

/** Parse ripgrep `--context` output into {@link GrepHit}s relative to `base`.
 * Match lines are `path:line:text`; context lines are `path-line-text`; `--`
 * separates hit groups. Each match + its surrounding context collapses into one
 * hit, mirroring the walker (context lines are already supplied by rg). */
export function parseRipgrep(out: string, base: string, ctxLines: number, cap: number): GrepHit[] {
  const hits: GrepHit[] = [];
  if (out.length === 0) return hits;
  let entries: { file: string; line: number; raw: string; isMatch: boolean }[] = [];
  for (const rawLine of out.split("\n")) {
    if (rawLine === "") continue;
    if (rawLine === "--") {
      finalizeGroup(entries, hits, base, ctxLines);
      entries = [];
      if (hits.length >= cap) break;
      continue;
    }
    const parsed = parseRgLine(rawLine);
    if (parsed) entries.push(parsed);
  }
  if (hits.length < cap) finalizeGroup(entries, hits, base, ctxLines);
  return hits.slice(0, cap);
}

/** One rg output line: `path:line:col:text` (match) or `path-line-col-text`
 * (context) in `--column` output. */
function parseRgLine(
  line: string,
): { file: string; line: number; raw: string; isMatch: boolean } | null {
  const mMatch = /^(.*?):(\d+):(\d+):(.*)$/.exec(line);
  // Context lines carry no column even in `--column` output — only match
  // lines do.
  const mCtx = /^(.*?)-(\d+)-(.*)$/.exec(line);
  if (mMatch) {
    return {
      file: mMatch[1]!,
      line: Number(mMatch[2]!) - 1,
      raw: windowGrepLine(mMatch[4]!, byteColumnToCharIndex(mMatch[4]!, Number(mMatch[3]!))),
      isMatch: true,
    };
  }
  if (mCtx) {
    return {
      file: mCtx[1]!,
      line: Number(mCtx[2]!) - 1,
      raw: clampGrepLine(mCtx[3]!),
      isMatch: false,
    };
  }
  return null;
}

/** Turn a group of rg lines into GrepHit(s). rg merges overlapping context
 * windows, so one `--`-delimited group can hold several matches; each match
 * becomes its own hit carrying `ctxLines` of context, and a match already
 * inside the previous hit's window is skipped — the walker's exact behaviour. */
function finalizeGroup(
  entries: { file: string; line: number; raw: string; isMatch: boolean }[],
  hits: GrepHit[],
  base: string,
  ctxLines: number,
): void {
  let windowEnd = -1;
  let windowFile = "";
  for (const m of entries) {
    if (!m.isMatch) continue;
    if (m.file === windowFile && m.line < windowEnd) continue;
    const lo = m.line - ctxLines;
    const hi = m.line + ctxLines;
    const text = entries
      .filter((e) => e.file === m.file && e.line >= lo && e.line <= hi)
      .map((e) => e.raw)
      .join("\n");
    hits.push({ file: relativeToBase(m.file, base), line: m.line, text });
    windowFile = m.file;
    windowEnd = hi + 1;
  }
}

/** rg may print absolute or base-relative paths; normalize to base-relative. */
export function relativeToBase(file: string, base: string): string {
  if (file.startsWith(base + sep)) return file.slice(base.length + 1);
  const r = relative(base, file);
  let out = r && !r.startsWith("..") ? r : file;
  if (out.startsWith("./")) out = out.slice(2);
  return out;
}
