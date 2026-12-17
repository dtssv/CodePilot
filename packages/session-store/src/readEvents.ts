// Compatibility shims over the unified read pipeline (read.ts). The merge
// semantics — fork-prefix composition with atEventIndex cutoffs, migration,
// leaf selection — live in forkMerge.ts and are applied exactly once; this
// module only keeps the historical import paths working.

import type { Event } from "@codepilot/contracts/events.js";
import { readFile } from "node:fs/promises";
import { compressedSessionPath, sessionPath } from "./paths.js";
import { decompressSessionBuffer } from "./compression.js";
import { readMergedSessionEvents } from "./read.js";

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

/** Visible-branch events for a session, with a forked child's inherited
 * prefix merged in — branch-filtered, migrated, fork cutoffs applied. */
export async function readSessionEventsWithFork(id: string): Promise<Event[]> {
  const merged = await readMergedSessionEvents(id);
  return merged?.events ?? [];
}
