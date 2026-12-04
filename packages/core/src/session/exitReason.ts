// Exit-reason persistence: when the process dies because
// its terminal went away — or crashes — the reason is written to disk so the
// next start can SAY why instead of leaving the user wondering whether their
// session was saved. One small JSON file, atomic write, consumed once and
// deleted on read.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ExitReason {
  /** Machine category: terminal-death | crash | signal | clean. */
  kind: "terminal-death" | "crash" | "signal" | "clean";
  /** Human one-liner, e.g. "write EPIPE on stdout". */
  detail: string;
  /** ISO timestamp of the exit. */
  at: string;
  /** Exit code the process used (129 for terminal death — 128+SIGHUP). */
  code?: number;
}

function exitReasonPath(): string {
  return join(homedir(), ".codepilot", "last-exit.json");
}

/** Persist why the process is exiting. Synchronous and total-failure-silent:
 * this runs during teardown — a failure here must never mask the real exit. */
export function writeExitReason(reason: ExitReason): void {
  try {
    const path = exitReasonPath();
    mkdirSync(join(homedir(), ".codepilot"), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(reason), "utf-8");
    renameSync(tmp, path);
  } catch {
    /* teardown must never throw */
  }
}

/** Read-and-consume the last exit reason: returns undefined when absent or
 * unreadable, deletes the file either way so it surfaces exactly once. */
export function consumeExitReason(): ExitReason | undefined {
  const path = exitReasonPath();
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as ExitReason;
    try {
      unlinkSync(path);
    } catch {
      /* consume best-effort */
    }
    if (typeof parsed?.kind === "string" && typeof parsed?.detail === "string") return parsed;
    return undefined;
  } catch {
    try {
      unlinkSync(path);
    } catch {
      /* consume best-effort */
    }
    return undefined;
  }
}

/** Remove any speculative crash record on a CLEAN shutdown: processGuards
 * writes a crash reason when it swallows an exception, but the process often
 * survives and exits normally — without this, the next start would wrongly
 * report a crash that never killed anything. */
export function clearExitReason(): void {
  try {
    unlinkSync(exitReasonPath());
  } catch {
    /* absent is fine */
  }
}

/** True when an error looks like the terminal's output pipe dying — the
 * Windows-console / detached-terminal death signature. Other
 * EPIPEs (a write to an exited CHILD process) are a different failure class
 * and must not take this path. */
export function isTerminalPipeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EPIPE" || code === "EIO";
}
