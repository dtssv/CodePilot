// Process identity for daemon replacement. A pid alone is not enough: the
// operating system reuses pids, and a port can be held by an unrelated
// listener. Callers kill a daemon only when pid, start stamp, and executable
// all match the discovery record.

import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";

export type ProcessIdentity = {
  pid: number;
  /** Opaque start stamp from the OS. Compared for equality, never parsed. */
  started: string;
  executable: string;
};

function run(cmd: string, args: string[], timeout = 2000): string {
  return execFileSync(cmd, args, { encoding: "utf8", timeout }).trim();
}

/** Live identity of `pid`, or null when the process is gone or unreadable. */
export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const started = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[21] ?? "";
      const executable = readlinkSync(`/proc/${pid}/exe`);
      if (!started || !executable) return null;
      return { pid, started, executable };
    }
    if (process.platform === "win32") {
      const out = run(
        "powershell",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o') + '|' + (Get-Process -Id ${pid}).Path`],
        10_000,
      );
      const [started, executable] = out.split("|");
      if (!started || !executable) return null;
      return { pid, started, executable };
    }
    const started = run("ps", ["-p", String(pid), "-o", "lstart="]);
    const executable = run("ps", ["-p", String(pid), "-o", "comm="]);
    if (!started || !executable) return null;
    return { pid, started, executable };
  } catch {
    return null;
  }
}

export function identityMatches(
  recorded: {
    pid: number;
    procStart?: string | undefined;
    executable?: string | undefined;
  },
  live: ProcessIdentity | null,
): boolean {
  if (!live || live.pid !== recorded.pid) return false;
  if (recorded.procStart && recorded.procStart !== live.started) return false;
  if (recorded.executable && !live.executable.includes(recorded.executable) && !recorded.executable.includes(live.executable)) {
    return false;
  }
  // A legacy record without a start stamp or executable can still be checked
  // against a live pid, but only when the command line is a CodePilot serve
  // process. An unrelated listener never matches.
  if (!recorded.procStart && !recorded.executable) {
    return /codepilot|serve/i.test(live.executable);
  }
  return true;
}

/** SIGTERM the recorded daemon only when the live process is that daemon. */
export function stopRecordedDaemon(recorded: { pid: number; procStart?: string | undefined; executable?: string | undefined }): void {
  const live = readProcessIdentity(recorded.pid);
  if (!live) return;
  if (!identityMatches(recorded, live)) {
    throw new Error(`refusing to stop pid ${recorded.pid}: process identity does not match the recorded daemon`);
  }
  process.kill(recorded.pid, "SIGTERM");
}
