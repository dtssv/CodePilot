// Hunk location and application: context-anchored fuzzy locate plus the
// line-splice that preserves original EOL bytes. Pure text transformation —
// no filesystem access.

import {
  closestSnippet,
  detectLineEnding,
  splitLinesWithEol,
  type LineWithEol,
} from "./editMatch.js";
import type { Hunk } from "./apply_patch_parse.js";

/**
 * Splice `insert` bodies into `lines` at `start`, deleting `deleteCount`
 * entries. Untouched lines keep their original CR/LF/CRLF bytes; new lines use
 * the replaced region's EOL when present, else the file's dominant EOL.
 */
function spliceLinesWithEol(
  lines: LineWithEol[],
  start: number,
  deleteCount: number,
  insert: string[],
  fileEol: string,
): string {
  const region = lines.slice(start, start + deleteCount);
  const fallbackEol =
    region.find((l) => l.eol.length > 0)?.eol ??
    lines[start - 1]?.eol ??
    fileEol;
  const next: LineWithEol[] = insert.map((body, i) => {
    if (i === insert.length - 1) {
      if (region.length > 0 && region[region.length - 1]!.eol === "" && i >= region.length - 1) {
        return { body, eol: "" };
      }
      if (deleteCount === 0 && start >= lines.length) {
        // Append at EOF: mid-lines already got fallbackEol; last line has no
        // trailing newline unless the file previously ended with one (handled
        // by the caller ensuring the prior last line has an eol).
        return { body, eol: "" };
      }
      if (deleteCount === 0 && start < lines.length) {
        return { body, eol: fileEol };
      }
      return { body, eol: fallbackEol };
    }
    return { body, eol: fallbackEol };
  });
  const out = [...lines.slice(0, start), ...next, ...lines.slice(start + deleteCount)];
  return out.map((l) => l.body + l.eol).join("");
}

/** Apply a single hunk to a file's text. Returns the new text or throws. */
export function applyHunk(original: string, hunk: Hunk): string {
  const lines = splitLinesWithEol(original);
  const bodies = lines.map((l) => l.body);
  const fileEol = detectLineEnding(original);
  // Optional @@ change_context: narrow the search window to after that line.
  let searchFrom = 0;
  if (hunk.changeContext && hunk.changeContext.length > 0) {
    const anchor = findChangeContext(bodies, hunk.changeContext, hunk.eof === true);
    if (anchor < 0) {
      throw new Error(
        `hunk did not apply: @@ context not found: ${JSON.stringify(hunk.changeContext)}`,
      );
    }
    searchFrom = anchor + 1;
  }

  // Build a search signature: the sequence of ctx + del lines (in order).
  const searchSig: string[] = [];
  const replacement: string[] = [];
  for (const l of hunk.lines) {
    if (l.type === "ctx") {
      searchSig.push(l.text);
      replacement.push(l.text);
    } else if (l.type === "del") {
      searchSig.push(l.text);
    } else {
      replacement.push(l.text);
    }
  }
  if (searchSig.length === 0 && replacement.length > 0) {
    // Pure insertion — append at end (or after @@ anchor).
    if (hunk.changeContext) {
      return spliceLinesWithEol(lines, searchFrom, 0, replacement, fileEol);
    }
    const withNl = [...lines];
    const last = withNl[withNl.length - 1];
    if (last && last.eol === "" && (last.body.length > 0 || withNl.length > 1)) {
      // Ensure a newline before appending so new lines are separate.
      withNl[withNl.length - 1] = { body: last.body, eol: fileEol };
    }
    return spliceLinesWithEol(withNl, withNl.length, 0, replacement, fileEol);
  }

  const hay = bodies.slice(searchFrom);
  let located = findUniqueSubArray(hay, searchSig, hunk.eof === true);
  if (located.tier === "miss") {
    located = findUniqueSubArrayTolerant(hay, searchSig, hunk.eof === true);
  }
  if (located.tier === "miss") {
    located = findUniqueSubArrayTypographic(hay, searchSig, hunk.eof === true);
  }
  if (located.tier === "miss" || located.index < 0) {
    // Same closest-window hint as edit_file — avoids an extra read_file round-trip.
    const closest = closestSnippet(hay.join("\n"), searchSig.join("\n"));
    throw new Error(
      `hunk did not apply: context/removed lines not found. ` +
        `Expected: ${JSON.stringify(searchSig.slice(0, 3))}…` +
        (closest ? `\nClosest in file:\n${closest}` : ""),
    );
  }
  if (located.tier === "ambiguous") {
    throw new Error(
      `hunk did not apply: ambiguous match (${located.count} occurrences). ` +
        `Add more context lines or an @@ anchor so the hunk matches exactly once.`,
    );
  }
  const start = located.index + searchFrom;

  // Prefer original ctx line bodies (preserves whitespace the tolerant tier
  // may have folded); use patch `+` lines as-is for additions.
  const rebuilt: string[] = [];
  let k = 0;
  for (const l of hunk.lines) {
    if (l.type === "ctx") {
      rebuilt.push(bodies[start + k]!);
      k++;
    } else if (l.type === "del") {
      k++;
    } else {
      rebuilt.push(l.text);
    }
  }
  return spliceLinesWithEol(lines, start, searchSig.length, rebuilt, fileEol);
}

/** Locate a single-line @@ change_context anchor. */
function findChangeContext(hay: string[], needle: string, fromEnd: boolean): number {
  const norm = (s: string) => s.replace(/^\s+|\s+$/g, "");
  const target = norm(needle);
  if (fromEnd) {
    for (let i = hay.length - 1; i >= 0; i--) {
      if (norm(hay[i]!) === target || hay[i]!.includes(needle)) return i;
    }
  } else {
    for (let i = 0; i < hay.length; i++) {
      if (norm(hay[i]!) === target || hay[i]!.includes(needle)) return i;
    }
  }
  return -1;
}

type LocateResult = {
  index: number;
  tier: "exact" | "tolerant" | "typographic" | "ambiguous" | "miss";
  count: number;
};

/** Collect every start index where `needle` matches under `matchAt`. */
function locateAll(
  hay: string[],
  needle: string[],
  matchAt: (i: number) => boolean,
  fromEnd: boolean,
): number[] {
  if (needle.length === 0) return [0];
  const hits: number[] = [];
  if (fromEnd) {
    for (let i = hay.length - needle.length; i >= 0; i--) {
      if (matchAt(i)) hits.push(i);
    }
  } else {
    for (let i = 0; i <= hay.length - needle.length; i++) {
      if (matchAt(i)) hits.push(i);
    }
  }
  return hits;
}

function uniqueFromHits(
  hits: number[],
  tier: LocateResult["tier"],
): LocateResult {
  if (hits.length === 0) return { index: -1, tier: "miss", count: 0 };
  if (hits.length > 1) {
    return { index: hits[0]!, tier: "ambiguous", count: hits.length };
  }
  return { index: hits[0]!, tier, count: 1 };
}

function findUniqueSubArray(hay: string[], needle: string[], fromEnd = false): LocateResult {
  const matchAt = (i: number): boolean => {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) return false;
    }
    return true;
  };
  return uniqueFromHits(locateAll(hay, needle, matchAt, fromEnd), "exact");
}

function findUniqueSubArrayTolerant(
  hay: string[],
  needle: string[],
  fromEnd = false,
): LocateResult {
  const norm = (s: string) => s.replace(/^\s+|\s+$/g, "");
  const matchAt = (i: number): boolean => {
    for (let j = 0; j < needle.length; j++) {
      if (norm(hay[i + j]!) !== norm(needle[j]!)) return false;
    }
    return true;
  };
  return uniqueFromHits(locateAll(hay, needle, matchAt, fromEnd), "tolerant");
}

/** Fold smart/curly quotes → straight, Unicode dashes → hyphen-minus, exotic
 * spaces → plain space, collapse inner whitespace runs, and trim ends, per
 * line. Used only after exact and whitespace-tolerant matches have failed. */
function findUniqueSubArrayTypographic(
  hay: string[],
  needle: string[],
  fromEnd = false,
): LocateResult {
  const norm = (s: string) =>
    s
      .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
      .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
      .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
      .replace(/[\t ]+/g, " ")
      .replace(/^\s+|\s+$/g, "");
  const matchAt = (i: number): boolean => {
    for (let j = 0; j < needle.length; j++) {
      if (norm(hay[i + j]!) !== norm(needle[j]!)) return false;
    }
    return true;
  };
  return uniqueFromHits(locateAll(hay, needle, matchAt, fromEnd), "typographic");
}

/** Count `+` / `-` lines in update hunks (context ignored). */
export function hunkLineStats(hunks: Hunk[] | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks ?? []) {
    for (const l of h.lines) {
      if (l.type === "add") added++;
      else if (l.type === "del") removed++;
    }
  }
  return { added, removed };
}

/** e.g. `+3/-1`, `+5`, `-2`, or empty when both zero. */
export function formatLineStats(added: number, removed: number): string {
  if (added <= 0 && removed <= 0) return "";
  const parts: string[] = [];
  if (added > 0) parts.push(`+${added}`);
  if (removed > 0) parts.push(`-${removed}`);
  return parts.join("/");
}

/** Line count for add/delete summaries (trailing empty split ignored like editors). */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r\n/g, "\n").split("\n").length;
}
