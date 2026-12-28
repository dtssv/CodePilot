import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Remove a throwaway tree. Git creates loose object files read-only on
 * Windows (a plain recursive rm fails EPERM), and recently-written files can
 * be briefly locked; clear attributes and retry before giving up. */
export function removeTempTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    return;
  } catch {
    /* fall through to clearing read-only attributes */
  }
  const clear = (p: string): void => {
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      try {
        chmodSync(p, 0o700);
      } catch {
        /* ignore */
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(p);
      } catch {
        /* ignore */
      }
      for (const e of entries) clear(join(p, e));
    } else {
      try {
        chmodSync(p, 0o600);
      } catch {
        /* ignore */
      }
    }
  };
  clear(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
