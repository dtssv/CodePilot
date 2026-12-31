// cwd sidecar IO: persists the workspace cwd for a session next to its JSONL,
// used by listSessions filtering and artifact GC attribution. Pure leaf over
// paths.js primitives — no session-folder dependencies.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { invalidateSessionIndex } from "./derivedIndex.js";
import { cwdSidecarPath, normalizeCwd } from "./paths.js";

/** Persist the workspace cwd for a session (used by listSessions filtering).
 * Skips the write and index invalidation when the sidecar already matches, so
 * resume does not churn mtime and trigger a spurious index re-read. */
export async function persistSessionCwd(id: string, cwd: string): Promise<void> {
  const next = normalizeCwd(cwd);
  const path = cwdSidecarPath(id);
  try {
    const current = (await readFile(path, "utf-8")).trim();
    if (current === next) return;
  } catch {
    /* missing sidecar: create below */
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, next, "utf-8");
  invalidateSessionIndex();
}

export async function loadCwdFromDisk(id: string): Promise<string | undefined> {
  try {
    const t = await readFile(cwdSidecarPath(id), "utf-8");
    const v = t.trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}
