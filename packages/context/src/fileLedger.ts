// Deterministic file ledger for compaction handoffs: which paths were read
 // vs modified in a dropped window. Survives as structured lists so a resuming
 // model does not have to re-discover them from prose Key-files bullets.

import { pathsFromPatchHeaders } from "@codepilot/paths/patchPaths.js";
import type { Event } from "@codepilot/contracts/events.js";

export interface FileLedger {
  read: string[];
  modified: string[];
}

const READ_TOOLS = new Set(["read_file", "grep", "glob", "ls", "read_image"]);
const MODIFY_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "notebook_edit",
  "image_gen",
]);

function addPath(set: Set<string>, path: unknown): void {
  if (typeof path === "string" && path.trim().length > 0) set.add(path.trim());
}

/**
 * Extract read vs modified file paths from a window of events (typically the
 * turns about to be dropped by compaction).
 */
export function extractFileLedger(events: readonly Event[]): FileLedger {
  const read = new Set<string>();
  const modified = new Set<string>();

  for (const e of events) {
    if (e.type !== "tool_call") continue;
    const inp = (e.input ?? {}) as Record<string, unknown>;
    if (MODIFY_TOOLS.has(e.name)) {
      if (e.name === "apply_patch" && typeof inp.patch === "string") {
        for (const p of pathsFromPatchHeaders(inp.patch)) modified.add(p);
      } else {
        addPath(modified, inp.path);
      }
      continue;
    }
    if (READ_TOOLS.has(e.name)) {
      addPath(read, inp.path);
      // grep/glob may use `path` as a search root; also accept `glob` no-op.
    }
  }

  // A path both read and modified counts as modified only.
  for (const p of modified) read.delete(p);

  return {
    read: [...read].sort(),
    modified: [...modified].sort(),
  };
}

/** Merge ledgers across compaction rounds. Modified is retained in full
 * (capped); read is capped more aggressively. Newer entries win ordering. */
export function mergeFileLedgers(
  prior: FileLedger | undefined,
  next: FileLedger,
  caps: { read: number; modified: number } = { read: 40, modified: 80 },
): FileLedger {
  const read = new Set<string>([...(prior?.read ?? []), ...next.read]);
  const modified = new Set<string>([...(prior?.modified ?? []), ...next.modified]);
  for (const p of modified) read.delete(p);
  const readArr = [...read].sort();
  const modArr = [...modified].sort();
  return {
    read: readArr.length > caps.read ? readArr.slice(-caps.read) : readArr,
    modified: modArr.length > caps.modified ? modArr.slice(-caps.modified) : modArr,
  };
}

/** Format for handoff injection (tagged sections). */
export function formatFileLedger(ledger: FileLedger): string {
  const lines: string[] = [];
  if (ledger.read.length > 0) {
    lines.push("<read-files>");
    lines.push(...ledger.read);
    lines.push("</read-files>");
  }
  if (ledger.modified.length > 0) {
    lines.push("<modified-files>");
    lines.push(...ledger.modified);
    lines.push("</modified-files>");
  }
  return lines.join("\n");
}
