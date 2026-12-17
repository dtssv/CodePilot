// Read-time resolution of fork lineage for metadata consumers (list, search,
// retention). Header- and id-level walkers (forkParentId, forkChainStamp,
// forkChildrenIds, referencedSessionIds) scan only what they need; the full
// event merge shares the pure kernel in forkMerge.ts with the authoritative
// async pipeline, so cutoff/migration/branch semantics cannot drift between
// the two readers. IO here is synchronous because its callers are batch
// index/housekeeping scans built on the synchronous SQLite API.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Event } from "@codepilot/contracts/events.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { buildBranchPath } from "./treePath.js";
import { assembleForkChain, parseSessionLines, type ChainLink } from "./forkMerge.js";
import { getSessionsDir } from "./paths.js";

/** Read a session's JSONL whether live (`.jsonl`) or cold (`.jsonl.br`). */
export function readSessionTextSync(dir: string, id: string): string {
  try {
    return readFileSync(join(dir, `${id}.jsonl`), "utf-8");
  } catch {
    /* try cold */
  }
  try {
    return brotliDecompressSync(readFileSync(join(dir, `${id}.jsonl.br`))).toString("utf-8");
  } catch {
    return "";
  }
}

/** Walk the fork chain upward from `id` with synchronous IO, collecting
 * parsed links root-first (own session last). Stops at the first missing
 * ancestor or non-forking header; cycles and depth are capped. */
function readChainLinksSync(dir: string, id: string): ChainLink[] {
  const ownParsed = parseSessionLines(readSessionTextSync(dir, id));
  const readLeaf = (linkId: string): string => {
    try {
      return readFileSync(join(dir, `${linkId}.leaf`), "utf-8").trim();
    } catch {
      return "";
    }
  };
  const links: ChainLink[] = [{ id, parsed: ownParsed, leaf: readLeaf(id) }];
  const seen = new Set<string>([id]);
  let origin = ownParsed.forkOrigin;
  while (origin && !seen.has(origin.sessionId) && seen.size <= 32) {
    seen.add(origin.sessionId);
    const text = readSessionTextSync(dir, origin.sessionId);
    if (!text) break;
    const parsed = parseSessionLines(text);
    links.unshift({ id: origin.sessionId, parsed, leaf: readLeaf(origin.sessionId) });
    origin = parsed.forkOrigin;
  }
  return links;
}

/** Visible-branch events for a session with the fork prefix merged in —
 * the same kernel semantics as the async pipeline: migration applied,
 * atEventIndex cutoffs honoured, branch-filtered to the selected leaf. */
export function loadSessionEventsSync(dir: string, id: string): Event[] {
  const assembled = assembleForkChain(readChainLinksSync(dir, id), (events) => events);
  return buildBranchPath(assembled.events, assembled.leafNodeId);
}

/** The session's fork parent id from its format header line, or undefined
 * for root sessions. Only the header line is parsed — provenance never
 * appears later in the log. */
export function forkParentIdSync(dir: string, id: string): string | undefined {
  const text = readSessionTextSync(dir, id);
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  if (!first.trim()) return undefined;
  try {
    return parseSessionForkOrigin(JSON.parse(first))?.sessionId;
  } catch {
    return undefined;
  }
}

/** Newest mtime along this session's fork chain, so a parent append also
 * invalidates the child's derived index row. */
export function forkChainStampSync(
  dir: string,
  id: string,
  seen: Set<string> = new Set(),
): number {
  if (seen.has(id) || seen.size > 32) return 0;
  seen.add(id);
  let stamp = 0;
  let text = "";
  try {
    const st = statSync(join(dir, `${id}.jsonl`));
    stamp = st.mtimeMs;
    text = readFileSync(join(dir, `${id}.jsonl`), "utf-8");
  } catch {
    try {
      const st = statSync(join(dir, `${id}.jsonl.br`));
      stamp = st.mtimeMs;
      text = readSessionTextSync(dir, id);
    } catch {
      return 0;
    }
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        const parentId = parseSessionForkOrigin(parsed)?.sessionId;
        if (parentId) stamp = Math.max(stamp, forkChainStampSync(dir, parentId, seen));
        break;
      }
    } catch {
      /* skip malformed */
    }
  }
  return stamp;
}

/** Ids of sessions that name `parentId` as their fork parent — the direct
 * children whose inherited prefix would silently truncate if the parent were
 * deleted. Scans headers only. */
export function forkChildrenIdsSync(parentId: string, dir: string = getSessionsDir()): string[] {
  const children: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return children;
  }
  for (const name of names) {
    const id = name.endsWith(".jsonl.br")
      ? name.slice(0, -".jsonl.br".length)
      : name.endsWith(".jsonl")
        ? name.slice(0, -".jsonl".length)
        : undefined;
    if (!id) continue;
    if (forkParentIdSync(dir, id) === parentId) children.push(id);
  }
  return children;
}

/** Ids that some session file names as its fork parent. Retention must keep
 * these even when they look stale, or children lose their inherited prefix. */
export function referencedSessionIdsSync(dir: string = getSessionsDir()): Set<string> {
  const referenced = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return referenced;
  }
  for (const name of names) {
    const id = name.endsWith(".jsonl.br")
      ? name.slice(0, -".jsonl.br".length)
      : name.endsWith(".jsonl")
        ? name.slice(0, -".jsonl".length)
        : undefined;
    if (!id) continue;
    for (const line of readSessionTextSync(dir, id).split("\n")) {
      if (!line.trim()) continue;
      try {
        const parentId = parseSessionForkOrigin(JSON.parse(line));
        if (parentId) referenced.add(parentId.sessionId);
      } catch {
        /* skip malformed */
      }
      break; // only the header line carries fork provenance
    }
  }
  return referenced;
}
