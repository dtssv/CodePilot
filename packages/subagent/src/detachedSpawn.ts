// Parent-side harness for detached subagent execution: writes the spec,
// spawns the child process, and adapts the result back into the shapes the
// background registry already understands — the control plane (list/wait/
// steer/interrupt/completion) is untouched because AbortController, the done
// promise and the mailbox lane are transport-agnostic by design.
// @module subagent/detachedSpawn

import { encryptSecret } from "@codepilot/trust/secretCrypto.js";
import { terminateTree } from "@codepilot/sandbox/terminateTree.js";
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { claimDetachedOwnership, verifyDetachedOwnership } from "./detachedOwner.js";
import type { DetachedSubagentSpec } from "./detachedSpec.js";
import { DetachedSubagentResultSchema } from "./detachedSpec.js";

interface DetachedSpawned {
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
  done: Promise<{
    conclusion: string;
    steps: number;
    ok: boolean;
    outcome: string;
    usage?: { input: number; output: number; costUSD?: number | undefined } | undefined;
  }>;
  /** Append a steer message to the child's mailbox file. */
  steer(text: string): Promise<void>;
}

/** Result-file usage uses token-suffixed wire keys; internal channels carry
 * the short shape every other usage consumer in the tree speaks. */
export function detachedUsageFromWire(u: { inputTokens: number; outputTokens: number; costUSD?: number | undefined }): {
  input: number;
  output: number;
  costUSD?: number | undefined;
} {
  return {
    input: u.inputTokens,
    output: u.outputTokens,
    ...(u.costUSD !== undefined ? { costUSD: u.costUSD } : {}),
  };
}

/** Child-entry port: the detached-child trampoline lives in the composition
 * layer that owns the session wiring, so the host registers its absolute path
 * once per process. */
let wiredChildEntry: { path: string; source: boolean } | undefined;
export function wireDetachedChildEntry(path: string, opts?: { source?: boolean | undefined }): void {
  wiredChildEntry = { path, source: opts?.source === true };
}

function sourceLaunch(entry: string): { command: string; args: string[] } | null {
  try {
    const require = createRequire(import.meta.url);
    const tsxPackage = require.resolve("tsx/package.json");
    const tsxRoot = tsxPackage.slice(0, -"package.json".length);
    // Load via tsx's Node flags directly instead of its CLI wrapper: the
    // wrapper spawns a second Node process, which on Windows can allocate a
    // fresh console and be terminated by console control events
    // (STATUS_CONTROL_C_EXIT) while a detached sub-agent is working.
    const preflight = join(tsxRoot, "dist", "preflight.cjs");
    const loader = pathToFileURL(join(tsxRoot, "dist", "loader.mjs")).href;
    const loaderFlag = process.allowedNodeEnvironmentFlags.has("--import") ? "--import" : "--loader";
    return {
      command: process.execPath,
      args: ["--require", preflight, loaderFlag, loader, "--conditions=source", entry],
    };
  } catch {
    return null;
  }
}

/** Resolve how to re-exec THIS runtime as a codepilot CLI — the same
 * three-tier logic the daemon autostart uses: unified binary re-execs itself,
 * source/npm runs the wired child entry under node, argv[1] is the last resort. */
function resolveSelfLaunch(): { command: string; args: string[] } {
  const unified = (globalThis as { __CODEPILOT_UNIFIED__?: boolean | undefined }).__CODEPILOT_UNIFIED__ === true;
  const isBunCompiled = typeof (globalThis as { Bun?: unknown | undefined }).Bun !== "undefined";
  if (unified && isBunCompiled) return { command: process.execPath, args: [] };
  if (wiredChildEntry && existsSync(wiredChildEntry.path)) {
    if (wiredChildEntry.source) {
      const launch = sourceLaunch(wiredChildEntry.path);
      if (launch) return launch;
    } else {
      return { command: process.execPath, args: [wiredChildEntry.path] };
    }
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
  const readCommandLine = (): Promise<string | null> => {
    if (process.platform === "win32") {
      // POSIX `ps` is absent or reports MSYS PIDs on Windows; query the real
      // process table through CIM/WMI instead.
      const powershell = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const query = `try { (Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine } catch { }`;
      return new Promise((resolve) => {
        execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", query], { timeout: 8_000, windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null);
          const line = String(stdout).trim();
          resolve(line.length > 0 ? line : null);
        });
      });
    }
    return new Promise((resolve) => {
      execFile("ps", ["-o", "args=", "-p", String(pid)], { timeout: 5_000 }, (err, stdout) => {
        if (err) return resolve(null);
        const line = String(stdout).trim();
        resolve(line.length > 0 ? line : null);
      });
    });
  };
  return readCommandLine().then((args) => args !== null && args.includes("__subagent") && args.includes(specPath));
}

export async function spawnDetachedSubagent(input: {
  spec: DetachedSubagentSpec;
  stateDir: string;
  /** Test seam: override the self-launch resolution (vitest's argv is not a
   * codepilot entry). Production callers omit this. */
  launch?: { command: string; args: string[] } | undefined;
}): Promise<DetachedSpawned> {
  const { spec } = input;
  const dir = join(input.stateDir, "detached", spec.sessionId);
  await mkdir(dir, { recursive: true });
  const specPath = join(dir, "spec.json");
  const resultPath = join(dir, "result.json");
  const mailboxPath = join(dir, "mailbox.jsonl");
  const fullSpec: DetachedSubagentSpec = { ...spec, mailboxPath };
  if (fullSpec.endpoint?.apiKey) {
    fullSpec.endpoint.apiKey = await encryptSecret(fullSpec.endpoint.apiKey);
  }
  await writeFile(specPath, JSON.stringify(fullSpec));
  await writeFile(mailboxPath, "");

  const self = input.launch ?? resolveSelfLaunch();
  // stderr lands next to the spec: a detached child's boot failure is
  // otherwise invisible (no parent console, no terminal event).
  const stderrFd = openSync(join(dir, "child-stderr.log"), "a");
  const child = spawn(self.command, [...self.args, "__subagent", specPath, resultPath], {
    stdio: ["ignore", "ignore", stderrFd],
    // Own process group: kill signals the whole tree, matching the
    // in-process abort's reach over nested tool-spawned processes.
    detached: true,
    // A detached sub-agent is headless; never let Windows allocate a console
    // whose close event would kill it with STATUS_CONTROL_C_EXIT.
    windowsHide: true,
    env: process.env,
  });
  closeSync(stderrFd);
  child.unref();
  const pid = child.pid ?? -1;
  await writeFile(join(dir, "spawn.json"), JSON.stringify({ pid, startedAt: Date.now() }));

  // The spawning process is the initial owner: the claim blocks any foreign
  // daemon's adoption while we live, and our leaseId fences every steer.
  // A fresh spec dir has no contender — a failed claim is defensive-only and
  // must not abort the spawn (the child is already running either way).
  const leaseId = await claimDetachedOwnership(dir).catch(() => null);

  return watchDetached({
    pid,
    dir,
    onChildExit: (cb) => child.on("exit", () => cb()),
    ...(leaseId ? { fence: { leaseId } } : {}),
  });
}

/** Build the control bridges over an already-running detached child. Shared
 * by the spawn path (fresh child object available) and restart adoption
 * (nothing but the pid and the spec dir). */
export function watchDetached(args: {
  pid: number;
  dir: string;
  onChildExit?: ((cb: () => void) => void) | undefined;
  /** Owner fencing: when present, every steer re-verifies the lease before
   * touching the mailbox — an expired or replaced owner must never write
   * into a control lane it no longer owns. */
  fence?: { leaseId: string } | undefined;
}): DetachedSpawned {
  const { pid, dir } = args;
  const specPath = join(dir, "spec.json");
  const resultPath = join(dir, "result.json");
  const mailboxPath = join(dir, "mailbox.jsonl");

  const done = new Promise<{
    conclusion: string;
    steps: number;
    ok: boolean;
    outcome: string;
    usage?: { input: number; output: number; costUSD?: number | undefined } | undefined;
  }>((resolve) => {
    const finish = (r: {
      conclusion: string;
      steps: number;
      ok: boolean;
      outcome: string;
      usage?: { input: number; output: number; costUSD?: number | undefined } | undefined;
    }) => {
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
          ...(parsed.usage ? { usage: detachedUsageFromWire(parsed.usage) } : {}),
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
          terminateTree(pid, "SIGTERM");
        } catch {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            /* already dead */
          }
        }
        setTimeout(() => {
          try {
            terminateTree(pid, "SIGKILL");
          } catch {
            /* reaped */
          }
        }, 5_000).unref();
      })();
    },
    done,
    async steer(text: string) {
      // Fencing before any control write: losing ownership (expired lease,
      // foreign takeover) means this process must go silent — a steer from a
      // non-owner could duplicate or contradict the real owner's lane.
      if (args.fence && !(await verifyDetachedOwnership(dir, args.fence.leaseId))) return;
      // Append-only JSONL; the child consumes by atomic rename, so a
      // concurrent append never loses a line (it lands in the fresh file).
      await appendFile(mailboxPath, `${JSON.stringify({ text, at: Date.now() })}\n`).catch(() => undefined);
    },
  };
}
