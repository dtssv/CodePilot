// Git marks object/pack files read-only on Windows; Node's rmSync refuses
// them even with `force`, so clear the attribute before retrying teardown.
import { chmodSync, type Dirent, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const REMOVE_OPTS = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 } as const;

export function rmTree(path: string): void {
  if (!existsSync(path)) return;
  try {
    rmSync(path, REMOVE_OPTS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY" && code !== "ENOTEMPTY") throw err;
    makeWritable(path);
    rmSync(path, REMOVE_OPTS);
  }
}

function makeWritable(path: string): void {
  try {
    chmodSync(path, 0o700);
  } catch {
    /* best-effort */
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) makeWritable(join(path, entry.name));
}
