import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { terminateTree } from "@codepilot/sandbox/terminateTree.js";

const REMOVE_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function clearReadOnly(path: string): void {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    try {
      chmodSync(path, 0o700);
    } catch {
      /* ignore */
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(path);
    } catch {
      /* ignore */
    }
    for (const e of entries) clearReadOnly(join(path, e));
  } else {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* ignore */
    }
  }
}

/** Remove a throwaway tree. Windows can briefly reject lstat/rm while a child
 * still holds a file handle or git left a read-only object behind; clear the
 * read-only attributes and retry the transient lock errors. */
export function removeTempTree(path: string, attempts = 10): void {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      rmSync(path, REMOVE_OPTS);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY" && code !== "ENOTEMPTY") throw err;
      clearReadOnly(path);
      sleepSync(100);
    }
  }
  throw lastError;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Kill a child tree (attesting group/tree where supported) and wait for the
 * process to disappear so its open files and cwd cannot race temp cleanup. */
export async function killAndWait(pid: number, signal: NodeJS.Signals = "SIGKILL", timeoutMs = 15_000): Promise<void> {
  if (!isProcessAlive(pid)) return;
  try {
    terminateTree(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`process ${pid} did not exit within ${timeoutMs}ms`);
}
