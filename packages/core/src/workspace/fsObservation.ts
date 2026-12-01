// File-observation store: staleness guard for *blind* full-file replaces.
// Surgical tools (edit_file / apply_patch Update) do NOT consult this store —
// they gate on patch/`old_string` matching live disk instead.
// Blind tools (write_file overwrite, notebook_edit) call checkFresh: when a
// path was observed, refuse if mtime/size drifted (unless content hash matches);
// `requireObserved` hard-gates notebook cell-index edits that have no content match.

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";

/** Large files only hash a head+tail sample (plus size) to stay cheap; smaller
 * files hash in full. The boundary is well above typical source files. */
const FULL_HASH_LIMIT = 256 * 1024;
/** Head/tail sample size for large-file hashing. */
const SAMPLE_BYTES = 64 * 1024;

/**
 * Fast content hash for the stale-write fallback. Full SHA-1 up to
 * `FULL_HASH_LIMIT`; larger files hash size + head + tail sample. Equal hashes
 * mean "very likely identical", used only to rescue a false-positive mtime.
 */
export function hashFileContent(buf: Buffer): string {
  const h = createHash("sha1");
  if (buf.length <= FULL_HASH_LIMIT) {
    h.update(buf);
    return `f:${h.digest("hex")}`;
  }
  h.update(String(buf.length));
  h.update(buf.subarray(0, SAMPLE_BYTES));
  h.update(buf.subarray(buf.length - SAMPLE_BYTES));
  return `s:${h.digest("hex")}`;
}

/** Line window last returned by `read_file` (defaults applied by the tool). */
export type ReadWindow = { startLine: number; maxLines: number };

export interface FileObservation {
  /** Absolute, resolved path. */
  path: string;
  /** mtimeMs at observation time. */
  mtimeMs: number;
  /** Byte size at observation time. */
  size: number;
  /** Content hash at observation time (hashFileContent), when the reader
   * supplied it. Used only to rescue a false-positive mtime; absent on older
   * observations, in which case the mtime/size decision stands. */
  contentHash?: string;
  /** Last `read_file` window for this path (used by the unchanged stub). */
  readWindow?: ReadWindow;
  /** Wall-clock of the observation (for diagnostics only). */
  observedAt: number;
}

export type FreshnessResult =
  | { ok: true }
  | {
      ok: false;
      /**
       * "stale": observed path changed on disk since read.
       * "unobserved": only when {@link FileObservationStore.checkFresh} was
       * called with `requireObserved: true` (blind full-replace paths).
       */
      reason: "unobserved" | "stale";
      message: string;
    };

export interface CheckFreshOptions {
  /**
   * When true, refuse existing files that were never observed this session.
   * Default false — context-match tools (apply_patch / edit_file) validate
   * against live disk instead.
   */
  requireObserved?: boolean;
}

export class FileObservationStore {
  private readonly observations = new Map<string, FileObservation>();

  /** Record that `absPath` was just read, using a fresh stat. An optional
   * `contentHash` (from hashFileContent on the bytes just read) enables the
   * content-equality fallback in checkFresh. Optional `readWindow` enables
   * the `read_file` unchanged stub for the same path+window. */
  observe(
    absPath: string,
    stat: Pick<Stats, "mtimeMs" | "size">,
    contentHash?: string,
    readWindow?: ReadWindow,
  ): void {
    this.observations.set(absPath, {
      path: absPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      contentHash,
      ...(readWindow ? { readWindow } : {}),
      observedAt: Date.now(),
    });
  }

  /**
   * True when this path was previously read with the same line window and the
   * on-disk mtime/size still match — `read_file` can return a short stub.
   */
  isUnchangedRead(
    absPath: string,
    window: ReadWindow,
    currentStat: Pick<Stats, "mtimeMs" | "size">,
  ): boolean {
    const obs = this.observations.get(absPath);
    if (!obs?.readWindow) return false;
    if (
      obs.readWindow.startLine !== window.startLine ||
      obs.readWindow.maxLines !== window.maxLines
    ) {
      return false;
    }
    const mtimeOk = Math.abs(currentStat.mtimeMs - obs.mtimeMs) <= 1;
    return mtimeOk && currentStat.size === obs.size;
  }

  /** Whether `absPath` has been observed (read) this session. */
  has(absPath: string): boolean {
    return this.observations.has(absPath);
  }

  /** Return the latest observation for `absPath`, when one exists. */
  get(absPath: string): FileObservation | undefined {
    return this.observations.get(absPath);
  }

  /**
   * Assert a write/edit to `absPath` is safe against a prior observation.
   * New file → allowed. Never observed → allowed unless `requireObserved`
   * (full overwrite paths such as write_file). Observed + mtime/size mismatch
   * → "stale" unless a matching `currentContentHash` proves bytes unchanged.
   */
  checkFresh(
    absPath: string,
    currentStat: Pick<Stats, "mtimeMs" | "size"> | null,
    currentContentHash?: string,
    opts?: CheckFreshOptions,
  ): FreshnessResult {
    // Creating a brand-new file: nothing to be stale against.
    if (currentStat === null) return { ok: true };

    const obs = this.observations.get(absPath);
    if (!obs) {
      if (opts?.requireObserved) {
        return {
          ok: false,
          reason: "unobserved",
          message:
            `fs_guard: refusing to modify ${absPath} — you have not read it in this session. ` +
            `Call read_file on it first so your edit is based on its actual current contents, ` +
            `not on memory.`,
        };
      }
      // Surgical edits: allow; apply_patch / edit_file still fail if context
      // does not match live disk.
      return { ok: true };
    }

    // mtimeMs can have sub-ms jitter across filesystems; compare with a small
    // tolerance but treat any size change as definitive.
    const mtimeChanged = Math.abs(currentStat.mtimeMs - obs.mtimeMs) > 1;
    const sizeChanged = currentStat.size !== obs.size;
    if (mtimeChanged || sizeChanged) {
      // Content-equality fallback: if we recorded a hash at read time and the
      // current content hashes the same, the mtime moved but the bytes did not
      // (formatter rewrite, touch, FS mtime precision) — allow the edit.
      if (
        obs.contentHash !== undefined &&
        currentContentHash !== undefined &&
        obs.contentHash === currentContentHash
      ) {
        return { ok: true };
      }
      return {
        ok: false,
        reason: "stale",
        message:
          `fs_guard: ${absPath} changed on disk since you last read it ` +
          `(observed ${obs.size} bytes @ ${new Date(obs.mtimeMs).toISOString()}, ` +
          `now ${currentStat.size} bytes @ ${new Date(currentStat.mtimeMs).toISOString()}). ` +
          `Re-read it with read_file, then redo your edit against the current contents.`,
      };
    }

    return { ok: true };
  }

  /**
   * Re-observe after a successful write so a subsequent edit sees the
   * just-written state as fresh. Carries an optional content hash.
   */
  reobserveAfterWrite(
    absPath: string,
    stat: Pick<Stats, "mtimeMs" | "size">,
    contentHash?: string,
  ): void {
    this.observe(absPath, stat, contentHash);
  }
}
