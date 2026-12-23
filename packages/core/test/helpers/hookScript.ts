// Hook test scripts run through the production shell chain: `cmd.exe /d /s /c`
// on Windows, `/bin/sh -c` on POSIX. Neither dialect executes a bare script
// path — cmd has no `.sh` association — and an absolute path embedded in the
// command string hits the cmd/MSVCRT double-quote mangling whenever the temp
// root contains a space (a username with a space is enough). The portable
// form references the script by bare filename through `sh`: hook engines run
// with their cwd inside the test's own scratch directory, so no absolute path
// ever enters the command string, and `sh` resolves on PATH on every host
// that can run this repo's tests at all.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface HookScript {
  /** The hook command string — also the trust subject for `approveHook`. */
  command: string;
  /** Absolute path of the written script, for assertions that need it. */
  path: string;
}

/** Write `body` as `<dir>/<name>` and return the portable hook command for
 * it. The hook engine under test must run with `dir` as its cwd — the command
 * is intentionally cwd-relative so no platform path syntax leaks into the
 * shell chain. */
export function writeHookScript(dir: string, name: string, body: string): HookScript {
  const path = join(dir, name);
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
  return { command: `sh ${name}`, path };
}
