// Job log artifacts on disk: bounded log reads, per-job consumption cursors,
// and retention pruning of finished `.json`/`.log` pairs. Live-process registry
// stays in bashJobs.ts; this module only touches files plus cursor state.

import { open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { jobsDir, registryFor, type JobMeta } from "./bashJobs.js";

const JOB_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

let lastPruneAt = 0;
const PRUNE_COOLDOWN_MS = 60_000;

/**
 * Delete finished job `.json`/`.log` pairs older than `retentionMs`.
 * Skips jobs still `running` in the live registry. Best-effort; rate-limited.
 */
export async function pruneOldJobs(cwd: string, retentionMs = JOB_LOG_RETENTION_MS, now = Date.now(), opts?: { force?: boolean | undefined }): Promise<number> {
  if (!opts?.force && now - lastPruneAt < PRUNE_COOLDOWN_MS) return 0;
  lastPruneAt = now;
  const dir = jobsDir(cwd);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  const live = registryFor(cwd).jobs;
  const cutoff = now - retentionMs;
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    const liveJob = live.get(id);
    if (liveJob?.meta.status === "running") continue;
    const metaPath = join(dir, name);
    const logPath = join(dir, `${id}.log`);
    try {
      const st = await stat(metaPath);
      const mtime = st.mtimeMs;
      // Prefer finishedAt from meta when present.
      let finishedAt = mtime;
      try {
        const meta = JSON.parse(await readFile(metaPath, "utf-8")) as JobMeta;
        if (meta.finishedAt) {
          const t = Date.parse(meta.finishedAt);
          if (!Number.isNaN(t)) finishedAt = t;
        } else if (meta.status === "running" || meta.status === "unknown") {
          // Stale "running" on disk after restart — still age by mtime.
        }
      } catch {
        /* use mtime */
      }
      if (finishedAt > cutoff) continue;
      await unlink(metaPath).catch(() => undefined);
      await unlink(logPath).catch(() => undefined);
      consumptionCursors.delete(cursorKey(cwd, id));
      live.delete(id);
      removed++;
    } catch {
      /* best-effort */
    }
  }
  return removed;
}

const JOB_LOG_MAX_CHARS = 100_000;

/**
 * Per-job consumption cursor (byte offset into the log file). `bash_output`
 * advances this on default polls so repeated calls return only new bytes.
 * Keyed by cwd+id because job ids are unique per project dir, not globally.
 */
const consumptionCursors = new Map<string, number>();

function cursorKey(cwd: string, id: string): string {
  return `${cwd}\0${id}`;
}

/** Last consumed byte offset for a job (0 if never polled). */
export function getJobLogCursor(cwd: string, id: string): number {
  return consumptionCursors.get(cursorKey(cwd, id)) ?? 0;
}

/** Set / clear the consumption cursor (tests + explicit offset polls). */
export function setJobLogCursor(cwd: string, id: string, offset: number): void {
  const key = cursorKey(cwd, id);
  if (offset <= 0) consumptionCursors.delete(key);
  else consumptionCursors.set(key, offset);
}

type JobLogSlice = {
  text: string;
  /** Absolute byte offset into the log where `text` begins. */
  fromOffset: number;
  /** Absolute byte offset to pass on the next incremental read. */
  nextOffset: number;
  totalBytes: number;
};

/**
 * Read log bytes starting at `fromOffset` (UTF-8), capped by `maxChars`
 * (measured in UTF-16 code units of the decoded slice, matching prior
 * JOB_LOG_MAX_CHARS behavior). Does not advance the consumption cursor.
 */
export async function readJobLogFrom(cwd: string, id: string, fromOffset: number, maxChars = JOB_LOG_MAX_CHARS): Promise<JobLogSlice> {
  const logPath = join(jobsDir(cwd), `${id}.log`);
  try {
    const totalBytes = (await stat(logPath)).size;
    const start = Math.min(Math.max(0, Math.floor(fromOffset)), totalBytes);
    if (start >= totalBytes) {
      return {
        text: "(no new output)",
        fromOffset: start,
        nextOffset: start,
        totalBytes,
      };
    }
    // Read only a window from `start` — never the whole multi-hundred-MB log.
    // Worst-case UTF-8 is 4 bytes/code unit; +4 KiB covers a torn trailing char.
    const maxBytes = Math.min(totalBytes - start, maxChars * 4 + 4096);
    const fh = await open(logPath, "r");
    let slice: Buffer;
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, start);
      slice = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    // Cap by decoded string length so multi-byte UTF-8 does not undershoot the
    // historical char budget; prefer a trailing newline cut when truncated.
    let text = slice.toString("utf-8");
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      const lastNl = text.lastIndexOf("\n");
      if (lastNl > maxChars * 0.5) text = text.slice(0, lastNl + 1);
      const kept = Buffer.byteLength(text, "utf-8");
      slice = slice.subarray(0, kept);
      text = `${text}\n[... truncated to ${maxChars.toLocaleString()} chars; pass offset=${start + kept} to continue ...]`;
    }
    return {
      text: text.length > 0 ? text : "(no new output)",
      fromOffset: start,
      nextOffset: start + slice.length,
      totalBytes,
    };
  } catch {
    return {
      text: "(no output yet)",
      fromOffset: 0,
      nextOffset: 0,
      totalBytes: 0,
    };
  }
}

/** Consuming incremental read: from the stored cursor (or `fromOffset` when
 * provided), then advance the cursor to `nextOffset`. */
export async function consumeJobLog(cwd: string, id: string, fromOffset?: number, maxChars = JOB_LOG_MAX_CHARS): Promise<JobLogSlice> {
  const key = cursorKey(cwd, id);
  const start = fromOffset !== undefined ? fromOffset : (consumptionCursors.get(key) ?? 0);
  const slice = await readJobLogFrom(cwd, id, start, maxChars);
  consumptionCursors.set(key, slice.nextOffset);
  return slice;
}

/** Read the tail of a job's log (line cap + byte cap). Does not move the
 * consumption cursor — use for completion steers / diagnostic dumps. */
export async function readJobLog(cwd: string, id: string, tailLines = 100, maxChars = JOB_LOG_MAX_CHARS): Promise<string> {
  const logPath = join(jobsDir(cwd), `${id}.log`);
  try {
    const totalBytes = (await stat(logPath)).size;
    if (totalBytes === 0) return "(no output yet)";
    // Tail by reading a bounded window from the end (not the whole file).
    const windowBytes = Math.min(totalBytes, Math.max(maxChars * 4, 256_000));
    const start = totalBytes - windowBytes;
    const fh = await open(logPath, "r");
    let buf: Buffer;
    try {
      buf = Buffer.allocUnsafe(windowBytes);
      const { bytesRead } = await fh.read(buf, 0, windowBytes, start);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    let text = buf.toString("utf-8");
    // If we started mid-file, drop a torn first line so we don't invent garbage.
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    const lines = text.split(/\r?\n/);
    const omittedGuess = start > 0 || lines.length > tailLines;
    const tail = lines.slice(-tailLines);
    const prefix = omittedGuess ? `[...earlier lines omitted]\n` : "";
    let body = prefix + tail.join("\n");
    if (body.length > maxChars) {
      body = `${body.slice(0, maxChars)}\n[... truncated to ${maxChars.toLocaleString()} chars; use a smaller \`tail\` or read the job log file ...]`;
    }
    return body;
  } catch {
    return "(no output yet)";
  }
}
