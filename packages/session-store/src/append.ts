// JSONL append pipeline: event stamping, tree chaining, image offload,
// write serialization, draft deferral and crash rollback. The append is the
// authoritative write path of the session store — every durable fact about a
// session passes through appendSessionEvent exactly once.

import { mkdir, open, stat, truncate, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import { invalidateSessionIndex } from "./derivedIndex.js";
import { linkIdForEvent, readGitBranch, stampEventMeta } from "./eventMeta.js";
import { formatSessionHeaderLine } from "./format.js";
import type { StoreWriteHost } from "./hostTypes.js";
import { offloadEventImages, recordContentReplacements } from "./images.js";
import { cwdSidecarPath, normalizeCwd, sessionPath } from "./paths.js";

/** Write the format header for a session that has no events yet (a fresh fork
 * must carry its parent reference before the first appended event). */
export async function ensureSessionFormatHeader(host: StoreWriteHost): Promise<void> {
  const path = sessionPath(host.id);
  const existingSize = await stat(path)
    .then((s) => s.size)
    .catch(() => 0);
  if (existingSize > 0) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${formatSessionHeaderLine(host.forkedFrom)}\n`, {
    mode: 0o600,
  });
  invalidateSessionIndex();
}

function reportPersistHalt(host: StoreWriteHost): void {
  if (host._persistHaltReported) return;
  host._persistHaltReported = true;
  host.notify({
    type: "system_notice",
    id: `persist-halt-${host.id}`,
    kind: "session_persist_halted",
    text: "This session stopped writing because a failed append could not be rolled back. Reopen the session after repairing the log.",
  });
}

/** Test-only: fail the next append after this many payload bytes have landed. */
let failAppendAfterBytes: number | undefined;
/** Test-only: make the rollback truncate fail. */
let failAppendTruncate = false;

export function _setAppendFaultForTests(opts: { failAfterBytes?: number | undefined; failTruncate?: boolean | undefined }): void {
  failAppendAfterBytes = opts.failAfterBytes;
  failAppendTruncate = opts.failTruncate === true;
}

export class SessionPersistHaltedError extends Error {
  readonly code = "SESSION_PERSIST_HALTED";
  constructor(message: string) {
    super(message);
    this.name = "SessionPersistHaltedError";
  }
}

async function writePayload(fh: Awaited<ReturnType<typeof open>>, payload: string): Promise<void> {
  const buf = Buffer.from(payload, "utf-8");
  if (failAppendAfterBytes === undefined) {
    await fh.appendFile(buf);
    return;
  }
  const n = Math.max(0, Math.min(failAppendAfterBytes, buf.length));
  failAppendAfterBytes = undefined;
  if (n > 0) await fh.write(buf.subarray(0, n));
  throw new Error(`injected append failure after ${n} bytes`);
}

async function rollbackAppend(path: string, size: number): Promise<void> {
  if (failAppendTruncate) {
    failAppendTruncate = false;
    throw new Error("injected truncate failure");
  }
  await truncate(path, size);
  const fh = await open(path, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Best-effort directory fsync after creating a session file: file fsync
 * orders the bytes, but the directory entry itself needs a separate sync on
 * POSIX filesystems. Unsupported platforms/filesystems simply skip it. */
async function syncDirectoryEntry(path: string): Promise<void> {
  try {
    const fh = await open(path, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    /* directory sync is best-effort */
  }
}

export async function sessionPersistEvent(host: StoreWriteHost, e: Event): Promise<void> {
  // Read-only open: never touch the JSONL. The in-memory transcript is still
  // maintained by callers (they push to this.events); only the durable write
  // is suppressed, since this process does not hold the write lease.
  if (host.readOnly) return;
  if (host._persistHalted) {
    reportPersistHalt(host);
    throw new SessionPersistHaltedError(`session ${host.id} stopped writing after an append rollback failed`);
  }
  // Probe git branch once per session instead of spawning git on the append hot path.
  if (host.gitBranchCache === undefined) {
    host.setGitBranchCache(readGitBranch(host.cwd));
  }
  host.setNodeSeq((host.nodeSeq ?? 0) + 1);
  const nodeId = `n_${host.id}_${host.nodeSeq}`;
  const treeParent = host.treeLeafNodeId;
  const stamped = stampEventMeta(e, {
    cwd: host.cwd,
    gitBranch: host.gitBranchCache,
    parentId: host.lastPersistedLinkId,
    nodeId,
    treeParent,
    version: host.coreVersion,
  });
  const prevLinkId = host.lastPersistedLinkId;
  const link = linkIdForEvent(stamped);
  if (link) host.setLastPersistedLinkId(link);
  // Advance the tree leaf synchronously, at stamp time. Persist callers are
  // fire-and-forget (`void this.persistEvent(...)`), so the write queue — not
  // the call order — is the only total order, and every event must chain off
  // its queue predecessor. Deferring the leaf update to write completion let
  // concurrent persists read the same stale leaf, forking accidental sibling
  // branches that the branch projection then silently drops (taking write-
  // ahead tool_started / invocation evidence with them).
  const prevTreeLeaf = host.treeLeafNodeId;
  host.setTreeLeafNodeId(nodeId);
  host.appendPersisted(stamped);
  const path = sessionPath(host.id);
  const gateIn = host._insertionGate ?? Promise.resolve();
  let releaseGate!: () => void;
  host._insertionGate = new Promise<void>((res) => {
    releaseGate = res;
  });
  // Offload large inline image base64 to the content-addressed artifact store
  // before writing the JSONL line. Identical images dedup by hash, and a
  // 5 MB screenshot no longer bloats the session log (or gets re-read on every
  // resume). The in-memory `stamped`/`this.persisted` copies keep their base64;
  // only the on-disk line is slimmed. Rehydrated in `loadFromDisk`.
  let forDisk: Event;
  let offloads: Array<{ ref: string; bytes: number }>;
  try {
    ({ event: forDisk, offloads } = await offloadEventImages(host, stamped));
    await gateIn;
  } catch (err) {
    releaseGate();
    throw err;
  }
  const line = JSON.stringify(forDisk);
  // Startup noise must not materialize a file for a session the user never
  // typed into: a created-then-abandoned session would otherwise leave a
  // format+model zombie behind. The lines are held in memory and flush — in
  // order — when the first substantive event materializes the session, so a
  // prompted session's file is byte-identical to eager persistence.
  const isStartupNoise = e.type === "model" || e.type === "system_notice" || e.type === "context_injection";
  if (!host._materialized && isStartupNoise) {
    (host._deferredLines ??= []).push(line);
    if (host.allPersisted) host.appendAllPersisted(stamped);
    releaseGate();
    return;
  }
  let flushedLines: string[] = [];
  let materializeNow = false;
  if (!host._materialized) {
    host._materialized = true;
    materializeNow = true;
    flushedLines = host._deferredLines ?? [];
    host._deferredLines = undefined;
  }
  const needHeaderCheck = !host._flushClaimed;
  host._flushClaimed = true;
  // Serialize the append per session: fire-and-forget persistEvent calls run
  // concurrently, and without a queue they could land out of push order,
  // leaving the on-disk parentId chain inconsistent with line order. fsync
  // before resolving so an acked event survives a power loss. Mode 0600:
  // the JSONL can hold pasted secrets.
  const write = (host._persistQueue ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(path), { recursive: true });
    // Write a format-version header as the first line of brand-new session files.
    let prefix = "";
    if (needHeaderCheck) {
      const existingSize = await stat(path)
        .then((s) => s.size)
        .catch(() => 0);
      if (existingSize === 0) {
        prefix = `${formatSessionHeaderLine(host.forkedFrom)}\n`;
      }
    }
    const before = await stat(path)
      .then((s) => s.size)
      .catch(() => 0);
    const fh = await open(path, "a", 0o600);
    try {
      if (needHeaderCheck) {
        // Upgrade the mode of files created before the 0600 hardening;
        // `open("a", mode)` only applies the mode at creation time.
        await fh.chmod(0o600).catch(() => undefined);
      }
      const body = flushedLines.length > 0 ? flushedLines.map((l) => `${l}\n`).join("") : "";
      await writePayload(fh, `${prefix + body + line}\n`);
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => undefined);
      try {
        await rollbackAppend(path, before);
      } catch (rollbackErr) {
        host._persistHalted = true;
        reportPersistHalt(host);
        throw new SessionPersistHaltedError(
          `session ${host.id} append failed and rollback could not restore the previous length (${(rollbackErr as Error).message})`,
        );
      }
      throw err;
    }
    await fh.close();
    if (prefix) await syncDirectoryEntry(dirname(path));
    // The workspace sidecar materializes with the session file so an
    // unprompted draft leaves no on-disk trace of any kind.
    if (materializeNow) {
      await writeFile(cwdSidecarPath(host.id), normalizeCwd(host.cwd), "utf-8").catch(() => undefined);
    }
    invalidateSessionIndex();
  });
  host._persistQueue = write.catch(() => undefined);
  // Insertion into the chain is synchronous from here back to the gate wait,
  // so queue order matches stamp order even when offloads interleave.
  releaseGate();
  try {
    await write;
    if (host.allPersisted) host.appendAllPersisted(stamped);
  } catch (err) {
    // Roll back the in-memory markers so memory and disk don't fork. Splice
    // by identity (not pop): a later event may already sit behind this one,
    // and the link/leaf heads must only rewind when nothing newer claimed them.
    host.removePersistedEvent(stamped);
    if (link && host.lastPersistedLinkId === link) host.setLastPersistedLinkId(prevLinkId);
    if (host.treeLeafNodeId === nodeId) host.setTreeLeafNodeId(prevTreeLeaf);
    throw err;
  }
  // Additive mirror: hand the exact JSONL line to an optional external sink
  // AFTER the canonical append resolves. Enqueue is synchronous, bounded, and
  // fail-soft — it never blocks or fails this write (JSONL is the source of
  // truth). No-op when no plugin/host registered a sink. Lines held back by
  // draft deferral enqueue here in file order, alongside the write that
  // flushed them.
  if (flushedLines.length > 0) {
    for (const l of flushedLines) host.eventSink?.enqueue(host.id, l);
  }
  host.eventSink?.enqueue(host.id, line);
  // Record every large-payload offload as a durable content_replacement so a
  // fork can replicate it and artifact GC / audit can walk referenced refs
  // from the JSONL. Covers both image offload (just done above) and a
  // tool_result whose large content was spilled upstream (it arrives here
  // already carrying an artifactRef). These records never go to the model and
  // are rendered quietly. Skipped while persisting a content_replacement
  // itself, so there is no recursion.
  if (stamped.type !== "content_replacement") {
    await recordContentReplacements(host, stamped, offloads, (rec) => sessionPersistEvent(host, rec));
  }
}
