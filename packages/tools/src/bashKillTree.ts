// Whole-tree stop for a bash child. Unix signals the process group; Windows
// walks the live parent tree. A direct-pid kill leaves grandchildren such as
// a Java server running after the shell is gone.

import type { ChildProcess } from "node:child_process";
import { terminateTree } from "@codepilot/sandbox/terminateTree.js";

/** Stop `pid` and its descendants. Falls back to `proc.kill` when the tree
 * signal cannot be delivered (already exited, or no pid). */
export function killBashProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  proc?: ChildProcess,
): void {
  if (pid && pid > 0) {
    try {
      terminateTree(pid, signal);
      return;
    } catch {
      /* group or tree already gone — fall through to the direct child */
    }
  }
  try {
    proc?.kill(signal);
  } catch {
    /* already gone */
  }
}
