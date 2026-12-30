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

import { open, stat } from "node:fs/promises";

export type WriteBaseline = {
  /** Exact on-disk bytes at capture (including BOM if present). */
  raw: string;
  mtimeMs: number;
  size: number;
};

type BaselineCheck =
  | { ok: true }
  | {
      ok: false;
      message: string;
      /** Live bytes when drift was confirmed — callers may re-observe. */
      currentRaw?: string | undefined;
      currentStat?: { mtimeMs: number; size: number } | undefined;
    };

async function readFd(absPath: string): Promise<{ raw: string; mtimeMs: number; size: number }> {
  const fh = await open(absPath, "r");
  try {
    const st = await fh.stat();
    const raw = await fh.readFile("utf-8");
    return { raw, mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    await fh.close();
  }
}

/** Read path contents and stat together as a commit baseline on one fd. */
export async function captureWriteBaseline(absPath: string): Promise<WriteBaseline> {
  return readFd(absPath);
}

/**
 * Confirm `absPath` still matches `baseline` before committing a whole-file
 * rewrite. mtime/size is a filter (≤1ms jitter allowed); on any drift, compare
 * full bytes so a content-preserving touch still passes. Stat/re-read failure
 * fails closed — never write when the baseline cannot be verified.
 */
export async function assertWriteBaseline(absPath: string, baseline: WriteBaseline): Promise<BaselineCheck> {
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(absPath);
  } catch (err) {
    return {
      ok: false,
      message: `failed to re-stat ${absPath} before write: ${(err as Error).message}. Refusing to commit (FILE_BASELINE_UNVERIFIABLE).`,
    };
  }
  // The common case is an untouched file: mtime/size already prove the
  // baseline without re-opening or decoding the full contents.
  if (Math.abs(st.mtimeMs - baseline.mtimeMs) <= 1 && st.size === baseline.size) {
    return { ok: true };
  }

  let live: { raw: string; mtimeMs: number; size: number };
  try {
    live = await readFd(absPath);
  } catch (err) {
    return {
      ok: false,
      message: `failed to re-read ${absPath} before write: ${(err as Error).message}. Refusing to commit (FILE_BASELINE_UNVERIFIABLE).`,
    };
  }
  if (live.raw === baseline.raw) {
    return { ok: true };
  }

  return {
    ok: false,
    currentRaw: live.raw,
    currentStat: { mtimeMs: live.mtimeMs, size: live.size },
    message:
      `${absPath} was modified on disk while the edit was being prepared ` +
      `(FILE_UNEXPECTEDLY_MODIFIED; was ${baseline.size} bytes, now ${live.size}). ` +
      `Re-read and retry against current contents.`,
  };
}
