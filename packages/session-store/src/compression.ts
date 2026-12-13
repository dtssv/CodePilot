// Session retention + cold compression (brotli via node:zlib).
// Retention deletes non-pinned sessions older than `retentionDays` by mtime.
// Cold compression freezes idle sessions to `.jsonl.br` and thaws them before
// writing. A session is either live (`.jsonl`) or cold (`.jsonl.br`), never
// both; a failed op leaves the existing file untouched.

import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";

import { compressedSessionPath, sessionPath } from "./paths.js";

/** Compress UTF-8 JSONL text with brotli (quality tuned for text). The codec
 * lives in the store so every read/write path shares one implementation. */
export function compressSessionText(text: string): Buffer {
  return brotliCompressSync(Buffer.from(text, "utf-8"), {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(text),
    },
  });
}

/** Decompress a brotli-compressed session buffer back to UTF-8 JSONL text. */
export function decompressSessionBuffer(buf: Buffer): string {
  return brotliDecompressSync(buf).toString("utf-8");
}

const COLD_SUFFIX = ".jsonl.br";
const LIVE_SUFFIX = ".jsonl";

/** True when a session is cold (a `.jsonl.br` exists for it). Cheap stat. */
export async function isSessionCold(id: string): Promise<boolean> {
  try {
    await stat(compressedSessionPath(id));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a cold session's JSONL text, or null when it is not cold / unreadable.
 * Used by read paths (list/search/index) that want cold content without first
 * thawing the whole session to disk.
 */
export async function readColdSessionText(id: string): Promise<string | null> {
  try {
    const buf = await readFile(compressedSessionPath(id));
    return decompressSessionBuffer(buf);
  } catch {
    return null;
  }
}

/**
 * Freeze a live session: compress `.jsonl` to `.jsonl.br`, then remove the
 * plaintext. No-op when already cold or on error. The compressed file is
 * written before the plaintext is unlinked, so a crash never loses the transcript.
 */
export async function freezeSession(id: string): Promise<boolean> {
  const live = sessionPath(id);
  const cold = compressedSessionPath(id);
  try {
    const text = await readFile(live, "utf-8");
    const compressed = compressSessionText(text);
    // Write to a temp then rename so a reader never sees a partial `.br`.
    const tmp = `${cold}.tmp`;
    await writeFile(tmp, compressed);
    await rename(tmp, cold);
    await unlink(live);
    return true;
  } catch (err) {
    // Clean up a partial temp if present; leave the plaintext intact.
    try {
      await unlink(`${cold}.tmp`);
    } catch {
      /* ignore */
    }
    return false;
  }
}

/**
 * Thaw a cold session back to a live `.jsonl` so it can be appended to.
 * MUST run before opening for writing. No-op when not cold. If both files
 * exist (crash during freeze), the plaintext wins and the stale `.br` is dropped.
 */
export async function thawSession(id: string): Promise<boolean> {
  const live = sessionPath(id);
  const cold = compressedSessionPath(id);
  let coldBuf: Buffer;
  try {
    coldBuf = await readFile(cold);
  } catch {
    return false; // not cold
  }
  // Crash-recovery: a live plaintext already exists → it is the truth; drop the
  // stale compressed copy without overwriting the plaintext.
  try {
    await stat(live);
    await unlink(cold).catch(() => undefined);
    return true;
  } catch {
    /* no live file — proceed to decompress */
  }
  try {
    const text = decompressSessionBuffer(coldBuf);
    const tmp = `${live}.tmp`;
    await writeFile(tmp, text, "utf-8");
    await rename(tmp, live);
    await unlink(cold).catch(() => undefined);
    return true;
  } catch (err) {
    try {
      await unlink(`${live}.tmp`);
    } catch {
      /* ignore */
    }
    return false;
  }
}
