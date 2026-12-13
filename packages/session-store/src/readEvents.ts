// Legacy simple session reader: JSONL text load (live or cold) plus the
// fork-prefix-merged event view. Leaf-composable over paths/format/treePath/
// compression — the richer thaw/repair/migration pipeline lives in read.ts;
// both are format knowledge owned by session-store, unified migration pending.

import { readFile } from "node:fs/promises";
import type { Event } from "@codepilot/contracts/events.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { compressedSessionPath, leafSidecarPath, sessionPath } from "./paths.js";
import { decompressSessionBuffer } from "./compression.js";
import { buildBranchPath, selectBranchLeaf } from "./treePath.js";

/**
 * Read a session's JSONL text whether live (`.jsonl`) or cold (`.jsonl.br`).
 * Returns "" when neither exists; never materializes plaintext for cold sessions.
 */
export async function readSessionJsonlText(id: string): Promise<string> {
  try {
    return await readFile(sessionPath(id), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return "";
  }
  try {
    return decompressSessionBuffer(await readFile(compressedSessionPath(id)));
  } catch {
    return "";
  }
}

/** Events for a session, with a forked child's inherited prefix merged in. */
export async function readSessionEventsWithFork(
  id: string,
  seen: Set<string> = new Set(),
): Promise<Event[]> {
  if (seen.has(id) || seen.size > 32) return [];
  seen.add(id);
  const events: Event[] = [];
  let parentId: string | undefined;
  for (const line of (await readSessionJsonlText(id)).split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        parentId = parseSessionForkOrigin(parsed)?.sessionId;
        continue;
      }
      events.push(parsed);
    } catch {
      /* skip malformed */
    }
  }
  const base = parentId
    ? [...(await readSessionEventsWithFork(parentId, seen)), ...events]
    : events;
  const leaf = await readFile(leafSidecarPath(id), "utf-8").catch(() => "");
  return buildBranchPath(base, selectBranchLeaf(base, leaf.trim() || undefined));
}
