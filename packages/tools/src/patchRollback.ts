// Patch commit rollback log: captures every byte a multi-file commit is about
// to disturb and restores them when a mid-commit write fails. Adds need no
// snapshot (rollback is removal); updates and deletes are snapshotted before
// the first write. Rollback failure surfaces the exact files needing manual
// inspection rather than pretending recovery happened.

import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { atomicWriteFile } from "@codepilot/paths/atomicWrite.js";

type PatchRollbackEntry = { path: string; original: string | null };

/** Snapshot the pre-commit bytes of every file the update/delete phases will
 * touch. Content was already read during planning, so sizes are bounded by the
 * patch's own inputs — in-memory snapshots cost nothing extra. */
export async function capturePatchRollback(
  targets: { absPath: string }[],
): Promise<PatchRollbackEntry[]> {
  const entries: PatchRollbackEntry[] = [];
  for (const t of targets) {
    entries.push({
      path: t.absPath,
      original: existsSync(t.absPath) ? await readFile(t.absPath, "utf-8") : null,
    });
  }
  return entries;
}

/** Restore the workspace to pre-patch state: added files are removed,
 * updated/deleted files get their original bytes back. Returns a human note —
 * either confirmation, or the exact list of files whose state is uncertain. */
export async function runPatchRollback(
  entries: PatchRollbackEntry[],
  addedPaths: string[],
): Promise<string> {
  const uncertain: string[] = [];
  for (const p of addedPaths) {
    try {
      if (existsSync(p)) await rm(p);
    } catch {
      uncertain.push(p);
    }
  }
  for (const r of entries) {
    try {
      if (r.original === null) {
        if (existsSync(r.path)) await rm(r.path);
      } else {
        await atomicWriteFile(r.path, r.original, "utf-8");
      }
    } catch {
      uncertain.push(r.path);
    }
  }
  return uncertain.length === 0
    ? "rollback complete — workspace restored to pre-patch state"
    : `rollback INCOMPLETE — manual inspection required for: ${uncertain.join(", ")}`;
}
