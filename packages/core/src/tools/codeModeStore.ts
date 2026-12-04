// Per-session backing for the codemode script store (`store`/`load` in
// code_mode scripts). One JSON file per session under the project state root,
// written atomically; concurrent writers within this process serialize through
// a per-path promise chain. Keys are scoped to the session — a forked session
// starts from a copy of the parent's store taken at fork time (see
// session-fork.ts), matching branch-scope semantics: shared root history,
// divergent writes.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projectStatePath } from "../workspace/projectState.js";

function sanitizeSessionId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "session";
}

/** Absolute path of the store file for one session. */
export function codeModeStorePath(cwd: string, sessionId: string): string {
  return join(
    projectStatePath(cwd, "codemode-store"),
    `${sanitizeSessionId(sessionId)}.json`,
  );
}

/** Read the full store snapshot. Missing or corrupt files read as empty — a
 * torn write must never break the session that owns it. */
export async function readCodeModeStore(
  cwd: string,
  sessionId: string,
): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(codeModeStorePath(cwd, sessionId), "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

// Read-modify-write must not interleave within a process: two parallel
// codemode executions in one session could otherwise lose each other's keys.
const chains = new Map<string, Promise<void>>();

/**
 * Apply one execution's writes: keys in `set` are written, keys in `del`
 * removed. On success the writes become visible to later executions; a failed
 * script never reaches here, so writes are transactional per execution.
 */
export async function applyCodeModeStoreWrites(
  cwd: string,
  sessionId: string,
  set: Record<string, unknown>,
  del: string[],
): Promise<void> {
  const path = codeModeStorePath(cwd, sessionId);
  const run = (chains.get(path) ?? Promise.resolve()).then(async () => {
    const current = await readCodeModeStore(cwd, sessionId);
    for (const key of del) delete current[key];
    Object.assign(current, set);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, JSON.stringify(current), "utf-8");
    await rename(tmp, path);
  });
  // The chain continues even when one write fails — a disk error must not
  // wedge every later execution in this session.
  chains.set(path, run.then(() => undefined, () => undefined));
  await run;
}
