// Parent-side harness for detached subagent execution: writes the spec,
// spawns the child process, and adapts the result back into the shapes the
// background registry already understands — the control plane (list/wait/
// steer/interrupt/completion) is untouched because AbortController, the done
// promise and the mailbox lane are transport-agnostic by design.
// @module subagent/detachedSpawn

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { DetachedSubagentSpec } from "./detachedSpec.js";
import { DetachedSubagentResultSchema } from "./detachedSpec.js";

export interface DetachedSpawned {
  pid: number;
  specPath: string;
  resultPath: string;
  mailboxPath: string;
  /** Aborts the child: SIGTERM the process group (the child is spawned as
   * its own group leader), escalating to SIGKILL — same ladder as the
   * in-process kill path. */
  kill(): void;
  /** Resolves with the result-file contract on clean completion, or a
   * synthesized failure when the child dies without writing one. */
  done: Promise<{ conclusion: string; steps: number; ok: boolean; outcome: string }>;
  /** Append a steer message to the child's mailbox file. */
  steer(text: string): Promise<void>;
}

/** Resolve how to re-exec THIS runtime as a codepilot CLI — the same
 * three-tier logic the daemon autostart uses: unified binary re-execs itself,
 * source/npm runs the protocol cli under node, argv[1] is the last resort. */
export function resolveSelfLaunch(): { command: string; args: string[] } {
  const unified = (globalThis as { __CODEPILOT_UNIFIED__?: boolean }).__CODEPILOT_UNIFIED__ === true;
  const isBunCompiled = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  if (unified && isBunCompiled) return { command: process.execPath, args: [] };
  try {
    const childEntry = fileURLToPath(new URL("./detachedChild.js", import.meta.url));
    if (existsSync(childEntry)) return { command: process.execPath, args: [childEntry] };
  } catch {
    // Non-file module loaders fall back to the process entry below.
  }
  const entry = process.argv[1];
  return entry ? { command: process.execPath, args: [entry] } : { command: process.execPath, args: [] };
}

/** Attest that the process at `pid` is genuinely this detached child — not
 * a recycled pid now owned by an innocent process. The command line must
 * carry both the `__subagent` entry marker and the exact spec path; collision
 * requires another codepilot child of the same spec, which spec-dir pairing
 * already rules out. Fail-closed everywhere: when ps itself is unavailable
 * the answer is no — a missed kill is recoverable, a wrong one is not. */
export function verifyDetachedChildProcess(pid: number, specPath: string): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("ps", ["-o", "args=", "-p", String(pid)], { timeout: 5_000 }, (err, stdout) => {
      if (err) return resolve(false);
      const args = stdout.trim();
      resolve(args.includes("__subagent") && args.includes(specPath));
    });
  });
}

export async function spawnDetachedSubagent(input: {
  spec: DetachedSubagentSpec;
  stateDir: string;
  /** Test seam: override the self-launch resolution (vitest's argv is not a
   * codepilot entry). Production callers omit this. */
  launch?: { command: string; args: string[] };
}): Promise<DetachedSpawned> {
  const { spec } = input;
  const dir = join(input.stateDir, "detached", spec.sessionId);
  await mkdir(dir, { recursive: true });
  const specPath = join(dir, "spec.json");
  const resultPath = join(dir, "result.json");
  const mailboxPath = join(dir, "mailbox.jsonl");
  const fullSpec: DetachedSubagentSpec = { ...spec, mailboxPath };
  await writeFile(specPath, JSON.stringify(fullSpec));
  await writeFile(mailboxPath, "");

  const self = input.launch ?? resolveSelfLaunch();
  const child = spawn(self.command, [...self.args, "__subagent", specPath, resultPath], {
    stdio: "ignore",
    // Own process group: kill signals the whole tree, matching the
    // in-process abort's reach over nested tool-spawned processes.
    detached: true,
    env: process.env,
  });
  child.unref();
  const pid = child.pid ?? -1;
  await writeFile(join(dir, "spawn.json"), JSON.stringify({ pid, startedAt: Date.now() })).catch(() => undefined);

  return watchDetached({ pid, dir, onChildExit: (cb) => child.on("exit", cb) });
}

/** Build the control bridges over an already-running detached child. Shared
 * by the spawn path (fresh child object available) and restart adoption
 * (nothing but the pid and the spec dir). */
export function watchDetached(args: {
  pid: number;
  dir: string;
  onChildExit?: (cb: () => void) => void;
}): DetachedSpawned {
  const { pid, dir } = args;
  const specPath = join(dir, "spec.json");
  const resultPath = join(dir, "result.json");
  const mailboxPath = join(dir, "mailbox.jsonl");

  const done = new Promise<{ conclusion: string; steps: number; ok: boolean; outcome: string }>((resolve) => {
    const finish = (r: { conclusion: string; steps: number; ok: boolean; outcome: string }) => {
      clearInterval(poll);
      resolve(r);
    };
    const readResult = async (): Promise<boolean> => {
      if (!existsSync(resultPath)) return false;
      try {
        const parsed = DetachedSubagentResultSchema.parse(JSON.parse(await readFile(resultPath, "utf8")));
        finish({
          conclusion: parsed.conclusion || parsed.error || "",
          steps: 0,
          ok: parsed.outcome === "completed",
          outcome: parsed.outcome,
        });
        return true;
      } catch {
        return false; // partially written — retry on next tick
      }
    };
    const poll = setInterval(() => void readResult(), 400);
    poll.unref();
    args.onChildExit?.(() => {
      // Give a racing result-write one beat to land before declaring crash.
      setTimeout(() => {
        void readResult().then((found) => {
          if (!found) {
            finish({
              conclusion: "detached subagent process exited without a result (crash or kill)",
              steps: 0,
              ok: false,
              outcome: "failed",
            });
          }
        });
      }, 600);
    });
  });

  return {
    pid,
    specPath,
    resultPath,
    mailboxPath,
    kill() {
      void (async () => {
        // Attestation before any signal: between child exit and a late
        // interrupt (or across a daemon restart) the pid may have been
        // recycled to an innocent process. Signalling a verified-missing or
        // foreign process group is a worse failure than a missed interrupt —
        // the child is already terminal in every scenario where this matters.
        if (!(await verifyDetachedChildProcess(pid, specPath))) return;
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try { process.kill(pid, "SIGTERM"); } catch { /* already dead */ }
        }
        setTimeout(() => {
          try { process.kill(-pid, "SIGKILL"); } catch { /* reaped */ }
        }, 5_000).unref();
      })();
    },
    done,
    async steer(text: string) {
      // Append-only JSONL; the child consumes by atomic rename, so a
      // concurrent append never loses a line (it lands in the fresh file).
      await appendFile(mailboxPath, JSON.stringify({ text, at: Date.now() }) + "\n").catch(() => undefined);
    },
  };
}
