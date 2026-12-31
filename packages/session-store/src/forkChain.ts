// Read-time resolution of fork lineage for metadata consumers (list, search,
// retention). Header- and id-level walkers (forkParentId, forkChainStamp,
// forkChildrenIds, referencedSessionIds) scan only what they need; the full
// event merge shares the pure kernel in forkMerge.ts with the authoritative
// async pipeline, so cutoff/migration/branch semantics cannot drift between
// the two readers. IO here is synchronous because its callers are batch
// index/housekeeping scans built on the synchronous SQLite API.

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Event } from "@codepilot/contracts/events.js";
import { assembleForkChain, type ChainLink, parseSessionLines } from "./forkMerge.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { getSessionsDir, resolveSessionDir, scanSessionsDirSync } from "./paths.js";
import { buildBranchPathFromTree } from "./treePath.js";

/** Transcript paths of a session inside the store root `dir`, honouring
 * whichever layout (flat legacy / date-tiered) the family lives in. */
function sessionFilePaths(dir: string, id: string): { live: string; cold: string } {
  const base = resolveSessionDir(id, dir);
  return {
    live: join(base, `${id}.jsonl`),
    cold: join(base, `${id}.jsonl.br`),
  };
}

/** Read a session's JSONL whether live (`.jsonl`) or cold (`.jsonl.br`). */
export function readSessionTextSync(dir: string, id: string): string {
  const paths = sessionFilePaths(dir, id);
  try {
    return readFileSync(paths.live, "utf-8");
  } catch {
    /* try cold */
  }
  try {
    return brotliDecompressSync(readFileSync(paths.cold)).toString("utf-8");
  } catch {
    return "";
  }
}

/** Bytes pulled from a live transcript when only the format header is needed.
 * The header is a single short JSON line; this window is large enough that a
 * truncated first line is treated as a signal to fall back to a full read. */
const HEADER_WINDOW_BYTES = 64 * 1024;

/** First JSONL line of a session — the format header, or the first event on
 * pre-header files. Live transcripts are read from the start of the file;
 * cold `.jsonl.br` files still decompress because brotli has no prefix. */
export function readSessionHeaderLineSync(dir: string, id: string): string {
  const paths = sessionFilePaths(dir, id);
  try {
    const fd = openSync(paths.live, "r");
    try {
      const buf = Buffer.alloc(HEADER_WINDOW_BYTES);
      const n = readSync(fd, buf, 0, HEADER_WINDOW_BYTES, 0);
      const text = buf.subarray(0, n).toString("utf-8");
      const nl = text.indexOf("\n");
      if (nl !== -1) return text.slice(0, nl);
      if (n < HEADER_WINDOW_BYTES) return text;
    } finally {
      closeSync(fd);
    }
  } catch {
    /* missing live file — try cold below */
  }
  const text = readSessionTextSync(dir, id);
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
}

/** Walk the fork chain upward from `id` with synchronous IO, collecting
 * parsed links root-first (own session last). Stops at the first missing
 * ancestor or non-forking header; cycles and depth are capped. */
function readChainLinksSync(dir: string, id: string, ownText?: string): ChainLink[] {
  const ownRaw = ownText ?? readSessionTextSync(dir, id);
  const ownParsed = parseSessionLines(ownRaw);
  const readLeaf = (linkId: string): string => {
    try {
      return readFileSync(join(resolveSessionDir(linkId, dir), `${linkId}.leaf`), "utf-8").trim();
    } catch {
      return "";
    }
  };
  const links: ChainLink[] = [{ id, rawText: ownRaw, parsed: ownParsed, leaf: readLeaf(id) }];
  const seen = new Set<string>([id]);
  let origin = ownParsed.forkOrigin;
  while (origin && !seen.has(origin.sessionId) && seen.size <= 32) {
    seen.add(origin.sessionId);
    const text = readSessionTextSync(dir, origin.sessionId);
    if (!text) break;
    const parsed = parseSessionLines(text);
    links.unshift({
      id: origin.sessionId,
      rawText: text,
      parsed,
      leaf: readLeaf(origin.sessionId),
    });
    origin = parsed.forkOrigin;
  }
  return links;
}

/** Visible-branch events for a session with the fork prefix merged in —
 * the same kernel semantics as the async pipeline: migration applied,
 * atEventIndex cutoffs honoured, branch-filtered to the selected leaf. */
export function loadSessionEventsSync(dir: string, id: string): Event[] {
  const assembled = assembleForkChain(readChainLinksSync(dir, id), (events) => events);
  return buildBranchPathFromTree(assembled.events, assembled.branchTree, assembled.leafNodeId);
}

/** Same as {@link loadSessionEventsSync} when the caller already read the
 * session's own `.jsonl` text, avoiding a second full-file read. */
export function loadSessionEventsWithOwnTextSync(dir: string, id: string, ownText: string): Event[] {
  const assembled = assembleForkChain(readChainLinksSync(dir, id, ownText), (events) => events);
  return buildBranchPathFromTree(assembled.events, assembled.branchTree, assembled.leafNodeId);
}

/** The session's fork parent id from its format header line, or undefined
 * for root sessions. Only the header line is parsed — provenance never
 * appears later in the log. */
export function forkParentIdSync(dir: string, id: string): string | undefined {
  const first = readSessionHeaderLineSync(dir, id);
  if (!first.trim()) return undefined;
  try {
    return parseSessionForkOrigin(JSON.parse(first))?.sessionId;
  } catch {
    return undefined;
  }
}

/** Newest mtime along this session's fork chain, so a parent append also
 * invalidates the child's derived index row. */
export function forkChainStampSync(dir: string, id: string, seen: Set<string> = new Set()): number {
  if (seen.has(id) || seen.size > 32) return 0;
  seen.add(id);
  let stamp = 0;
  const paths = sessionFilePaths(dir, id);
  try {
    stamp = statSync(paths.live).mtimeMs;
  } catch {
    try {
      stamp = statSync(paths.cold).mtimeMs;
    } catch {
      return 0;
    }
  }
  const first = readSessionHeaderLineSync(dir, id);
  if (first.trim()) {
    try {
      const parsed = JSON.parse(first) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        const parentId = parseSessionForkOrigin(parsed)?.sessionId;
        if (parentId) stamp = Math.max(stamp, forkChainStampSync(dir, parentId, seen));
      }
    } catch {
      /* skip malformed header */
    }
  }
  return stamp;
}

/** Ids of sessions that name `parentId` as their fork parent — the direct
 * children whose inherited prefix would silently truncate if the parent were
 * deleted. Scans headers only. */
export function forkChildrenIdsSync(parentId: string, dir: string = getSessionsDir()): string[] {
  const children: string[] = [];
  for (const entry of scanSessionsDirSync(dir)) {
    if (forkParentIdSync(dir, entry.id) === parentId) children.push(entry.id);
  }
  return children;
}

/** Ids that some session file names as its fork parent. Retention must keep
 * these even when they look stale, or children lose their inherited prefix. */
export function referencedSessionIdsSync(dir: string = getSessionsDir()): Set<string> {
  const referenced = new Set<string>();
  for (const entry of scanSessionsDirSync(dir)) {
    const line = readSessionHeaderLineSync(dir, entry.id);
    if (!line.trim()) continue;
    try {
      const parentId = parseSessionForkOrigin(JSON.parse(line));
      if (parentId) referenced.add(parentId.sessionId);
    } catch {
      /* skip malformed */
    }
  }
  return referenced;
}
