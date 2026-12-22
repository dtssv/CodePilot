// Dependency-free JS walker backend for grep: bounded directory walk with
// depth/size ceilings, whole-file and per-line matching, count aggregation,
// and spill-free incremental reads. Selected by `grep.backend: "walker"` or
// as the fallback when the ripgrep binary is unavailable.

import { readFile, readdir, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import type { GrepHit } from "./grep.js";
import { shouldSkipWalkDir } from "./_shared.js";
import { toPosixPath } from "@codepilot/paths/posixPath.js";
import { clampGrepLine, windowGrepLine } from "./grepWindow.js";

const WALKER_MAX_DEPTH = 16;
const WALKER_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Notes accumulated while the JS walker applies hard caps (rendered as a footer). */
type WalkerLimitNotes = {
  depthCapped: boolean;
  skippedLargeFiles: number;
  hitResultCap: boolean;
};

export function emptyWalkerNotes(): WalkerLimitNotes {
  return { depthCapped: false, skippedLargeFiles: 0, hitResultCap: false };
}

export function formatWalkerLimitFooter(notes: WalkerLimitNotes): string | null {
  const parts: string[] = [];
  if (notes.depthCapped) parts.push(`depth limit ${WALKER_MAX_DEPTH}`);
  if (notes.skippedLargeFiles > 0) {
    parts.push(`skipped ${notes.skippedLargeFiles} files >${WALKER_MAX_FILE_BYTES / (1024 * 1024)}MB`);
  }
  if (notes.hitResultCap) parts.push("result cap reached");
  if (parts.length === 0) return null;
  return `[search limits: ${parts.join("; ")}]`;
}

/** How many chars of the match list to keep inline before spilling the rest to
 * an artifact. Head-only (first matches are usually the most relevant); spill
 * triggers when the full list exceeds this window. A huge grep result otherwise
 * sits verbatim in the transcript and gets re-sent every turn, ballooning
 * tokens and slowing the whole session. */

export function compileLiteralPattern(
  pattern: string,
  caseSensitive: boolean,
): { re: RegExp; forRipgrep: string } | { error: string } {
  // Peel a leading (?i) if present so it does not become literal text.
  let body = pattern;
  let flags = caseSensitive ? "" : "i";
  const lead = /^\(\?([a-z]*)\)/i.exec(body);
  if (lead) {
    const enable = (lead[1] ?? "").split("-")[0] ?? "";
    if (enable.includes("i") && !flags.includes("i")) flags += "i";
    body = body.slice(lead[0].length);
  }
  try {
    return { re: new RegExp(escapeRegExp(body), flags), forRipgrep: body };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `invalid literal pattern: ${msg}` };
  }
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function matchWholeFile(
  abs: string,
  rel: string,
  re: RegExp,
  include: ((rel: string) => boolean) | null,
  out: string[],
  cap: number,
  notes: WalkerLimitNotes,
): Promise<void> {
  if (out.length >= cap) {
    notes.hitResultCap = true;
    return;
  }
  if (include && !include(rel)) return;
  try {
    const st = await stat(abs);
    if (st.size > WALKER_MAX_FILE_BYTES) {
      notes.skippedLargeFiles++;
      return;
    }
    const text = await readFile(abs, "utf-8");
    if (re.test(text)) {
      out.push(rel);
      if (out.length >= cap) notes.hitResultCap = true;
    }
  } catch {
    /* skip */
  }
}

export async function walkFiles(
  root: string,
  dir: string,
  re: RegExp,
  include: ((rel: string) => boolean) | null,
  out: string[],
  cap: number,
  depth: number,
  includeIgnored = false,
  notes: WalkerLimitNotes = emptyWalkerNotes(),
): Promise<void> {
  if (out.length >= cap) {
    notes.hitResultCap = true;
    return;
  }
  if (depth > WALKER_MAX_DEPTH) {
    notes.depthCapped = true;
    return;
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= cap) {
      notes.hitResultCap = true;
      return;
    }
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      const rel =
        abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs === root ? "" : abs;
      if (shouldSkipWalkDir(rel || ent.name, ent.name, includeIgnored)) continue;
      await walkFiles(root, abs, re, include, out, cap, depth + 1, includeIgnored, notes);
    } else if (ent.isFile()) {
      const rel = abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs;
      await matchWholeFile(abs, rel, re, include, out, cap, notes);
    }
  }
}

export async function walkCounts(
  root: string,
  dir: string,
  re: RegExp,
  include: ((rel: string) => boolean) | null,
  out: { file: string; count: number }[],
  cap: number,
  depth: number,
  includeIgnored = false,
  notes: WalkerLimitNotes = emptyWalkerNotes(),
): Promise<void> {
  if (out.length >= cap) {
    notes.hitResultCap = true;
    return;
  }
  if (depth > WALKER_MAX_DEPTH) {
    notes.depthCapped = true;
    return;
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= cap) {
      notes.hitResultCap = true;
      return;
    }
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      const rel =
        abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs === root ? "" : abs;
      if (shouldSkipWalkDir(rel || ent.name, ent.name, includeIgnored)) continue;
      await walkCounts(root, abs, re, include, out, cap, depth + 1, includeIgnored, notes);
    } else if (ent.isFile()) {
      const rel = abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs;
      await countFile(abs, rel, re, include, out, cap, notes);
    }
  }
}

export async function countFile(
  abs: string,
  rel: string,
  re: RegExp,
  include: ((rel: string) => boolean) | null,
  out: { file: string; count: number }[],
  cap: number,
  notes: WalkerLimitNotes,
): Promise<void> {
  if (out.length >= cap) {
    notes.hitResultCap = true;
    return;
  }
  if (include && !include(rel)) return;
  try {
    const st = await stat(abs);
    if (st.size > WALKER_MAX_FILE_BYTES) {
      notes.skippedLargeFiles++;
      return;
    }
    const text = await readFile(abs, "utf-8");
    const lines = text.split(/\r?\n/);
    let n = 0;
    for (const line of lines) {
      // Reset lastIndex for global-ish patterns; our regexes are not /g by default.
      if (re.test(line)) n++;
    }
    if (n > 0) {
      out.push({ file: rel, count: n });
      if (out.length >= cap) notes.hitResultCap = true;
    }
  } catch {
    /* skip */
  }
}

export async function walk(
  root: string,
  dir: string,
  re: RegExp,
  include: ((rel: string) => boolean) | null,
  ctxLines: number,
  out: GrepHit[],
  cap: number,
  depth: number,
  includeIgnored = false,
  notes: WalkerLimitNotes = emptyWalkerNotes(),
): Promise<void> {
  if (out.length >= cap) {
    notes.hitResultCap = true;
    return;
  }
  if (depth > WALKER_MAX_DEPTH) {
    notes.depthCapped = true;
    return;
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= cap) {
      notes.hitResultCap = true;
      return;
    }
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      const rel =
        abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs === root ? "" : abs;
      if (shouldSkipWalkDir(rel || ent.name, ent.name, includeIgnored)) continue;
      await walk(root, abs, re, include, ctxLines, out, cap, depth + 1, includeIgnored, notes);
    } else if (ent.isFile()) {
      const rel = abs.startsWith(root + sep) ? toPosixPath(abs.slice(root.length + 1)) : abs;
      if (include && !include(rel)) continue;
      await searchFile(abs, rel, re, ctxLines, out, cap, notes);
    }
  }
}

/** Cached absolute path to the ripgrep binary, or `"rg"` to use PATH, or `null` if
 * probing already proved nothing usable exists. */
let cachedRgBinary: string | null | undefined;

/**
 * Resolve the ripgrep binary: packaged `@vscode/ripgrep` first, then a bare
 * `rg` on PATH. Result is cached for the process lifetime.
 */

export async function searchFile(
  abs: string,
  rel: string,
  re: RegExp,
  ctxLines: number,
  out: GrepHit[],
  cap: number,
  notes: WalkerLimitNotes,
): Promise<void> {
  try {
    const st = await stat(abs);
    if (st.size > WALKER_MAX_FILE_BYTES) {
      notes.skippedLargeFiles++;
      return;
    }
    const text = await readFile(abs, "utf-8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (out.length >= cap) {
        notes.hitResultCap = true;
        return;
      }
      if (re.test(lines[i]!)) {
        const start = Math.max(0, i - ctxLines);
        const end = Math.min(lines.length, i + ctxLines + 1);
        // The match line windows around its first hit; context lines keep
        // head clamping since they carry no hit of their own.
        const hitAt = re.exec(lines[i]!)?.index;
        out.push({
          file: rel,
          line: i,
          text: lines
            .slice(start, end)
            .map((text, k) => (start + k === i ? windowGrepLine(text, hitAt) : clampGrepLine(text)))
            .join("\n"),
        });
        if (out.length >= cap) notes.hitResultCap = true;
        i = end - 1;
      }
    }
  } catch {
 // binary or unreadable; skip
  }
}

