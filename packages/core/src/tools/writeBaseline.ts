/**
 * Write-plan freshness for surgical file tools.
 *
 * Process-local write locks serialize our own tools; they do not cover an
 * external writer (formatter, watcher, another agent, the user) that mutates
 * the path between "read for planning" and "commit". Capture the bytes (+ a
 * cheap mtime/size gate) at plan time, and refuse the commit when live disk
 * no longer matches — otherwise a whole-file rewrite silently drops foreign
 * edits.
 *
 * This is concurrency correctness against the planned baseline, not a
 * session-level "model must have read_file'd first" rule.
 */

import { readFile, stat } from "node:fs/promises";

export type WriteBaseline = {
  /** Exact on-disk bytes at capture (including BOM if present). */
  raw: string;
  mtimeMs: number;
  size: number;
};

export type BaselineCheck =
  | { ok: true }
  | {
      ok: false;
      message: string;
      /** Live bytes when drift was confirmed — callers may re-observe. */
      currentRaw?: string;
      currentStat?: { mtimeMs: number; size: number };
    };

/** Read path contents and stat together as a commit baseline. */
export async function captureWriteBaseline(absPath: string): Promise<WriteBaseline> {
  const raw = await readFile(absPath, "utf-8");
  const st = await stat(absPath);
  return { raw, mtimeMs: st.mtimeMs, size: st.size };
}

/**
 * Confirm `absPath` still matches `baseline` before committing a whole-file
 * rewrite. mtime/size is a filter (≤1ms jitter allowed); on any drift, compare
 * full bytes so a content-preserving touch still passes. Stat/re-read failure
 * fails closed — never write when the baseline cannot be verified.
 */
export async function assertWriteBaseline(
  absPath: string,
  baseline: WriteBaseline,
): Promise<BaselineCheck> {
  let stNow: { mtimeMs: number; size: number };
  try {
    const st = await stat(absPath);
    stNow = { mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    return {
      ok: false,
      message:
        `failed to re-stat ${absPath} before write: ${(err as Error).message}. ` +
        `Refusing to commit (FILE_BASELINE_UNVERIFIABLE).`,
    };
  }

  if (
    Math.abs(stNow.mtimeMs - baseline.mtimeMs) <= 1 &&
    stNow.size === baseline.size
  ) {
    return { ok: true };
  }

  let currentRaw: string;
  try {
    currentRaw = await readFile(absPath, "utf-8");
  } catch (err) {
    return {
      ok: false,
      currentStat: stNow,
      message:
        `failed to re-read ${absPath} before write: ${(err as Error).message}. ` +
        `Refusing to commit (FILE_BASELINE_UNVERIFIABLE).`,
    };
  }

  if (currentRaw === baseline.raw) {
    return { ok: true };
  }

  return {
    ok: false,
    currentRaw,
    currentStat: stNow,
    message:
      `${absPath} was modified on disk while the edit was being prepared ` +
      `(FILE_UNEXPECTEDLY_MODIFIED; was ${baseline.size} bytes, now ${stNow.size}). ` +
      `Re-read and retry against current contents.`,
  };
}
