// cwd sidecar IO: persists the workspace cwd for a session next to its JSONL,
// used by listSessions filtering and artifact GC attribution. Pure leaf over
// paths.js primitives — no session-folder dependencies.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cwdSidecarPath, normalizeCwd, SESSIONS_DIR } from "./paths.js";

/** Persist the workspace cwd for a session (used by listSessions filtering). */
export async function persistSessionCwd(id: string, cwd: string): Promise<void> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(cwdSidecarPath(id), normalizeCwd(cwd), "utf-8");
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
