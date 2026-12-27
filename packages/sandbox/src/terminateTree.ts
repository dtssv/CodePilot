// Process-tree termination: the single seam where the platform decides how
// a spawned command's whole tree dies. posix signals the process group
// (negative pid — children in the group die with the leader); win32 routes
// through taskkill's tree flag. Keeping every kill behind this seam means
// the Windows port touches one file instead of hunting negative-pid call
// sites across the repo.

import { execFileSync } from "node:child_process";

/** Signal the process group led by `pid` (posix). Throws are the caller's
 * choice — most sites best-effort ignore ESRCH because the group may have
 * already exited. */
export function terminateTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    // taskkill /T walks the tree — a direct-pid kill would orphan grandchildren.
    // Windows has no signal lattice: /F is the only enforced semantic, and the
    // SIGTERM/SIGKILL escalation the caller performs collapses onto it. Job
    // Object termination (helper-spawned trees die with their launcher) covers
    // the sandboxed path; this route serves everything spawned outside it.
    void signal;
    execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 10_000,
    });
    return;
  }
  process.kill(-pid, signal);
}
