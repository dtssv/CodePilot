// Session retention + cold compression (brotli via node:zlib).
// Retention deletes non-pinned sessions older than `retentionDays` by mtime.
// Cold compression freezes idle sessions to `.jsonl.br` and thaws them before
// writing. A session is either live (`.jsonl`) or cold (`.jsonl.br`), never
// both; a failed op leaves the existing file untouched.

import { chmod, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";

import { invalidateSessionIndex } from "./derivedIndex.js";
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

export type ColdStorageStep = "wrote-temp" | "synced-temp" | "verified" | "replaced" | "synced-dir" | "removed-source";

let crashAfter: ColdStorageStep | undefined;

/** Test-only power-loss injection. The next freeze/thaw throws after `step`. */
export function _setColdStorageCrashForTests(step: ColdStorageStep | undefined): void {
  crashAfter = step;
}

function maybeCrash(step: ColdStorageStep): void {
  if (crashAfter !== step) return;
  crashAfter = undefined;
  throw new Error(`injected cold-storage crash after ${step}`);
}

async function syncPath(path: string): Promise<void> {
  // Windows FlushFileBuffers needs a writable handle; fsync on a read-only
  // handle fails EPERM. These are files this module just wrote.
  const fh = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Windows cannot open a directory for fsync; the file syncs still run. */
async function syncDir(path: string): Promise<void> {
  if (process.platform === "win32") return;
  await syncPath(path);
}

async function writeSynced(path: string, data: Buffer | string): Promise<void> {
  await writeFile(path, data, { mode: 0o600 });
  try {
    await chmod(path, 0o600);
  } catch {
    /* posix bits are advisory on some filesystems */
  }
  maybeCrash("wrote-temp");
  await syncPath(path);
  maybeCrash("synced-temp");
}

/**
 * Freeze a live session: compress to a temp file, fsync, verify the round
 * trip, atomically replace the cold path, fsync the directory, then delete
 * the plaintext. A crash at any step leaves at least one readable copy.
 */
export async function freezeSession(id: string): Promise<boolean> {
  const live = sessionPath(id);
  const cold = compressedSessionPath(id);
  const tmp = `${cold}.tmp`;
  try {
    const text = await readFile(live, "utf-8");
    const compressed = compressSessionText(text);
    await writeSynced(tmp, compressed);
    const roundTrip = decompressSessionBuffer(await readFile(tmp));
    if (roundTrip !== text) throw new Error("cold-storage verify failed");
    maybeCrash("verified");
    await rename(tmp, cold);
    maybeCrash("replaced");
    await syncDir(dirname(cold));
    maybeCrash("synced-dir");
    await unlink(live);
    maybeCrash("removed-source");
    invalidateSessionIndex();
    return true;
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      /* ignore */
    }
    if (err instanceof Error && err.message.startsWith("injected cold-storage crash")) throw err;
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
  const tmp = `${live}.tmp`;
  try {
    const text = decompressSessionBuffer(coldBuf);
    await writeSynced(tmp, text);
    if ((await readFile(tmp, "utf-8")) !== text) throw new Error("thaw verify failed");
    maybeCrash("verified");
    await rename(tmp, live);
    maybeCrash("replaced");
    await syncDir(dirname(live));
    maybeCrash("synced-dir");
    await unlink(cold).catch(() => undefined);
    maybeCrash("removed-source");
    invalidateSessionIndex();
    return true;
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      /* ignore */
    }
    if (err instanceof Error && err.message.startsWith("injected cold-storage crash")) throw err;
    return false;
  }
}

void COLD_SUFFIX;
void LIVE_SUFFIX;
