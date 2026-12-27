// Session housekeeping sweeps: retention deletion and idle-session cold
// compression. These run over the whole sessions directory and must skip
// sessions any live process still holds a write lease on — that cross-process
// knowledge lives in the session layer, so the sweeps sit here while the
// per-file codec and freeze/thaw primitives stay in the store.

import { stat, unlink } from "node:fs/promises";
import { createLogger } from "@codepilot/telemetry/logger.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { referencedSessionIdsSync } from "./forkChain.js";
import { freezeSession } from "./compression.js";
import { compressedSessionPath, getSessionsDir, scanSessionsDir } from "./paths.js";
import { deleteSession, loadSessionState } from "./sessionIo.js";
import { liveSessionLockOwner } from "./sessionLock.js";

const log = createLogger("session-compress");

const DAY_MS = 24 * 60 * 60 * 1000;

/** The session ids with a JSONL (live or cold) on disk, and the mtime of that
 * file. Pure enumeration; does not read contents. */
async function enumerateSessionFiles(dir: string): Promise<Array<{ id: string; mtimeMs: number; cold: boolean }>> {
  const out: Array<{ id: string; mtimeMs: number; cold: boolean }> = [];
  for (const entry of await scanSessionsDir(dir)) {
    try {
      const st = await stat(entry.path);
      out.push({ id: entry.id, mtimeMs: st.mtimeMs, cold: entry.cold });
    } catch {
      /* vanished between readdir and stat */
    }
  }
  return out;
}

interface RetentionSweepResult {
  deleted: string[];
  kept: number;
}

/**
 * Delete non-pinned sessions older than `retentionDays` by mtime. Fail-soft:
 * each session is handled independently. Pinned sessions are exempt.
 * Operates on both live and cold sessions.
 */
export async function sweepSessionRetention(opts: {
  config?: CodepilotConfig | undefined;
  now?: number | undefined;
  dir?: string | undefined;
}): Promise<RetentionSweepResult> {
  const days = opts.config?.sessions?.retentionDays ?? 0;
  const result: RetentionSweepResult = { deleted: [], kept: 0 };
  if (!days || days <= 0) return result;
  const dir = opts.dir ?? getSessionsDir();
  const now = opts.now ?? Date.now();
  const cutoff = now - days * DAY_MS;
  const files = await enumerateSessionFiles(dir);
  // A fork child reads its prefix from the parent at load time; deleting that
  // parent would silently truncate the child's history.
  const referenced = referencedSessionIdsSync(dir);
  for (const f of files) {
    if (f.mtimeMs >= cutoff) {
      result.kept++;
      continue;
    }
    if (referenced.has(f.id)) {
      result.kept++;
      continue;
    }
    // Exempt pinned sessions from retention.
    let pinned = false;
    try {
      pinned = (await loadSessionState(f.id)).pinned === true;
    } catch {
      /* unreadable state → treat as unpinned, still subject to retention */
    }
    if (pinned) {
      result.kept++;
      continue;
    }
    // A session with a live lock owner is open in another process — force
    // deleteSession skips that check, so the sweep must not reap it.
    if (liveSessionLockOwner(f.id)) {
      result.kept++;
      continue;
    }
    try {
      // deleteSession removes the JSONL + sidecars + lock; also unlink the cold
      // variant it does not know about.
      await deleteSession(f.id, { force: true });
      await unlink(compressedSessionPath(f.id)).catch(() => undefined);
      result.deleted.push(f.id);
    } catch (err) {
      log.debug(`retention delete ${f.id} failed: ${(err as Error).message}`);
      result.kept++;
    }
  }
  if (result.deleted.length > 0) {
    log.info(`retention swept ${result.deleted.length} session(s) older than ${days}d`);
  }
  return result;
}

interface ColdCompressResult {
  compressed: string[];
  skipped: number;
}

/**
 * Compress live sessions idle for `coldCompressAfterDays` into `.jsonl.br`.
 * On by default; `sessions.coldCompress === false` disables it. Pinned sessions and sessions
 * with a live-writer lock are skipped (freezing a file being appended corrupts it).
 */
export async function compressColdSessions(opts: {
  config?: CodepilotConfig | undefined;
  now?: number | undefined;
  dir?: string | undefined;
}): Promise<ColdCompressResult> {
  const result: ColdCompressResult = { compressed: [], skipped: 0 };
  if (opts.config?.sessions?.coldCompress === false) return result;
  const afterDays = opts.config?.sessions?.coldCompressAfterDays ?? 30;
  const dir = opts.dir ?? getSessionsDir();
  const now = opts.now ?? Date.now();
  const cutoff = now - Math.max(1, afterDays) * DAY_MS;
  const files = await enumerateSessionFiles(dir);
  for (const f of files) {
    if (f.cold) {
      result.skipped++;
      continue; // already compressed
    }
    if (f.mtimeMs >= cutoff) {
      result.skipped++;
      continue; // still warm
    }
    // Skip a session with a live writer lock (it may be appending). A stale
    // lock file is not a holder: apply the same kernel-lock/owner liveness
    // rules the retention sweep and acquire path use.
    if (liveSessionLockOwner(f.id)) {
      result.skipped++;
      continue;
    }
    // Keep pinned sessions live for quick reopen.
    try {
      if ((await loadSessionState(f.id)).pinned === true) {
        result.skipped++;
        continue;
      }
    } catch {
      /* unreadable state → still eligible */
    }
    const ok = await freezeSession(f.id);
    if (ok) result.compressed.push(f.id);
    else result.skipped++;
  }
  if (result.compressed.length > 0) {
    log.info(`cold-compressed ${result.compressed.length} session(s)`);
  }
  return result;
}
