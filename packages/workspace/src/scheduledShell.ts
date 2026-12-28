import { spawn } from "node:child_process";
import { terminateTree } from "@codepilot/sandbox/terminateTree.js";

import {
  modelShellEnv,
  refreshGitProtectedSubpaths,
  resolveSandbox,
  wrapCommand,
  type ResolvedSandbox,
  type SandboxBackend,
} from "@codepilot/sandbox/sandbox.js";
import { shellTaskDefinitionApproved, type ScheduledTask } from "@codepilot/workspace/scheduledTasks.js";

export interface ScheduledShellRunResult {
  ok: boolean;
  error?: string | undefined;
  output?: string | undefined;
  sandboxed?: boolean | undefined;
  sandboxBackend?: SandboxBackend | undefined;
}

export interface ScheduledShellRunOptions {
  timeoutMs?: number | undefined;
  sandbox?: ResolvedSandbox | undefined;
  backend?: SandboxBackend | undefined;
}

function minimalSchedulerBaseEnv(): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE", "SYSTEMROOT", "COMSPEC", "PATHEXT"];
  const out: NodeJS.ProcessEnv = {};
  for (const name of names) {
    if (process.env[name] !== undefined) out[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("LC_") && value !== undefined) out[name] = value;
  }
  return out;
}

export function schedulerShellEnv(): Record<string, string> {
  return modelShellEnv(minimalSchedulerBaseEnv(), { excludeSecrets: true });
}

/** Execute an approved shell automation under the same OS-sandbox machinery
 * as the bash tool, with a minimal non-secret environment. Approval is a MAC
 * over command+cwd, so editing the persisted task definition invalidates it
 * instead of silently running the new command. */
export async function runScheduledShellCommand(task: ScheduledTask, opts: ScheduledShellRunOptions = {}): Promise<ScheduledShellRunResult> {
  if (!task.shellCommand) return { ok: false, error: "task has no shellCommand" };
  if (!(await shellTaskDefinitionApproved(task))) {
    return {
      ok: false,
      error: "shell task definition is not approved (missing approval or command/cwd changed); recreate or edit it through an approved schedule flow",
    };
  }

  const basePolicy = refreshGitProtectedSubpaths(opts.sandbox ?? resolveSandbox(undefined, task.cwd));
  const wrapped = wrapCommand(task.shellCommand, basePolicy, {
    ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
  });
  const win = process.platform === "win32";
  const shell = wrapped.shell ?? (win ? (process.env.COMSPEC ?? "cmd.exe") : (process.env.SHELL ?? "/bin/sh"));
  const shellArgs = wrapped.shellArgs ?? (win ? ["/c"] : ["-c"]);
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;

  return await new Promise<ScheduledShellRunResult>((resolveRun) => {
    const useCmdShell = win && wrapped.shell === undefined && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell) && (shellArgs.length === 1 || shellArgs.length === 3);
    const spawnOptions = {
      cwd: task.cwd,
      env: schedulerShellEnv(),
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Own process group so the timeout signals the shell wrapper and its
      // grandchildren together — the direct child is often a sandbox shim
      // whose death alone leaves the real command orphaned and holding the
      // output pipes open. On Windows the flag drops wsl.exe pipes.
      detached: process.platform !== "win32",
    };
    const child = useCmdShell ? spawn(wrapped.command, { ...spawnOptions, shell }) : spawn(shell, [...shellArgs, wrapped.command], spawnOptions);
    let out = "";
    const append = (chunk: Buffer): void => {
      out += chunk.toString("utf-8");
      if (out.length > 64_000) out = out.slice(-64_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const killer = setTimeout(() => {
      try {
        if (child.pid && process.platform !== "win32") terminateTree(child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(killer);
      resolveRun({
        ok: false,
        error: err.message,
        output: out.trim() || undefined,
        sandboxed: wrapped.sandboxed,
        sandboxBackend: wrapped.backend,
      });
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      const tail = out.trim();
      resolveRun({
        ok: code === 0,
        ...(code !== 0 ? { error: `exited with code ${code ?? "?"}` } : {}),
        ...(tail ? { output: tail.slice(-2000) } : {}),
        sandboxed: wrapped.sandboxed,
        sandboxBackend: wrapped.backend,
      });
    });
  });
}
