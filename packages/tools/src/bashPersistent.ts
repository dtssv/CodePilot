// Session-level persistent foreground shell. Spawning a shell per bash call is
// the dominant cold-start cost on Windows (AV/DLP scanning) and still measurable
// on Unix; a long-lived shell keeps environment setup and interpreter startup
// amortized across sequential commands while preserving the existing timeout
// adoption contract by handing the still-running shell to bashJobs.

import { createHash, randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { ResolvedSandbox, WrappedCommand } from "@codepilot/contracts/sandbox.js";
import { modelShellEnv, shellQuote, winPathToWsl, wrapCommand, type ShellEnvOptions } from "@codepilot/sandbox/sandbox.js";
import { signalInsideSandbox, spawnShellCommand, type RunResult } from "./bashProcess.js";
import { killBashProcessTree } from "./bashKillTree.js";
import { recordBashProcess, releaseBashProcess } from "./bashProcessLedger.js";

const SHELL_IDLE_TTL_MS = 5 * 60_000;
const INIT_TIMEOUT_MS = 8_000;
const MAX_PERSISTENT_SHELLS = 16;

export interface PersistentBashRequest {
  sessionId?: string | undefined;
  cwd: string;
  command: string;
  prefix?: string | undefined;
  timeout: number;
  /** Reason attached when the foreground wait elapses and the shell is
   * adopted as a background job. Defaults to "timeout". */
  detachReason?: "timeout" | "yield" | undefined;
  signal?: AbortSignal | undefined;
  shell: string;
  shellArgs: string[];
  shellEnv?: ShellEnvOptions | undefined;
  policy: ResolvedSandbox;
  wrapped: WrappedCommand;
  scratchDir?: string | undefined;
  /** Read-only calls may overlap each other in one model step; do not queue
   * them behind an in-flight command on the shared shell. */
  mayOverlap?: boolean | undefined;
  onOutput: (stream: "out" | "err", chunk: Buffer) => void;
}

interface PreparedLaunch {
  protocol: "posix" | "cmd";
  innerShell: string;
  launchWrapped: WrappedCommand;
  spawnDirect: boolean;
  spawnCwd: string;
  shellCwd: string;
  neutralCwd: string;
  baseKey: string;
}

interface ActiveCommand {
  seq: number;
  markerPrefix: string;
  silent: boolean;
  onOutput: (stream: "out" | "err", chunk: Buffer) => void;
  outTail: Buffer[];
  outBytes: number;
  errTail: Buffer[];
  errBytes: number;
  resolve: (result: RunResult) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  clearAbort?: (() => void) | undefined;
  aborted?: boolean | undefined;
}

interface PersistentShell {
  key: string;
  sessionId?: string | undefined;
  protocol: "posix" | "cmd";
  child: ChildProcess;
  pid: number | undefined;
  token: string;
  promptMarker: Buffer | null;
  seq: number;
  stdoutPending: Buffer;
  stderrPending: Buffer;
  active: ActiveCommand | null;
  closed: boolean;
  detached: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  tmpFiles: Set<string>;
  scratchDir: string;
  shellCwd: string;
  neutralCwd: string;
}

const shells = new Map<string, PersistentShell>();
const queues = new Map<string, Promise<unknown>>();
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const shell of shells.values()) {
      try {
        if (shell.pid) killBashProcessTree(shell.pid, "SIGKILL", shell.child);
        else shell.child.kill("SIGKILL");
      } catch {
        /* exiting */
      }
    }
  });
}

function appendTail(chunks: Buffer[], size: number, chunk: Buffer, cap: number): number {
  if (chunk.length === 0) return size;
  chunks.push(chunk);
  let total = size + chunk.length;
  while (total > cap && chunks.length > 1) {
    const dropped = chunks.shift()!;
    total -= dropped.length;
  }
  return total;
}

function tailString(chunks: readonly Buffer[], size: number, cap: number): string {
  if (size === 0) return "";
  const joined = Buffer.concat(chunks, size);
  const tail = joined.length > cap ? joined.subarray(joined.length - cap) : joined;
  return tail.toString("utf8");
}

function shellBase(shell: string): string {
  return basename(shell).toLowerCase();
}

function prepareLaunch(req: PersistentBashRequest): PreparedLaunch | undefined {
  if (process.env.CODEPILOT_PERSISTENT_SHELL === "0") return undefined;
  if (req.wrapped.unavailable) return undefined;
  // Explicit shell overrides and custom shell scripts may not implement a
  // framing-friendly stdin loop; only known interactive shells are persisted.
  const base = shellBase(req.shell);
  const knownPosix = base === "sh" || base === "bash" || base === "zsh" || base === "dash" || base === "ksh";
  const knownCmd = base === "cmd" || base === "cmd.exe";
  const backend = req.wrapped.backend;
  const sandboxOff = req.policy.mode === "off" && req.wrapped.backend === "none";
  let protocol: "posix" | "cmd";
  let innerShell: string;
  if (backend === "wsl-bwrap") {
    protocol = "posix";
    innerShell = "/bin/sh";
  } else if (backend === "bwrap" || backend === "seatbelt" || backend === "landlock") {
    protocol = "posix";
    innerShell = "/bin/sh";
  } else if (backend === "win32-acl" || backend === "win32-jobobject") {
    if (!knownCmd) return undefined;
    protocol = "cmd";
    innerShell = req.shell;
  } else if (sandboxOff) {
    if (knownPosix) {
      protocol = "posix";
      innerShell = req.shell;
    } else if (knownCmd && process.platform === "win32") {
      protocol = "cmd";
      innerShell = req.shell;
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }

  const launchCommand = protocol === "posix" ? `exec ${shellQuote(innerShell)}` : `"${req.shell.replace(/"/g, '""')}" /d /q /k`;
  const launchWrapped = sandboxOff ? { command: launchCommand, sandboxed: false as const, backend: "none" as const } : wrapCommand(launchCommand, req.policy);
  if (launchWrapped.unavailable) return undefined;
  if (launchWrapped.backend !== req.wrapped.backend || launchWrapped.sandboxed !== req.wrapped.sandboxed) return undefined;
  const spawnDirect = sandboxOff;
  // Keep the shell's resting cwd outside the user's workspace so an idle
  // persistent process never locks a directory that a session/test deletes.
  const neutralCwd = protocol === "cmd" ? (sandboxOff ? process.cwd() : req.policy.privateTmpDir || process.cwd()) : sandboxOff ? process.cwd() : "/";
  const spawnCwd = sandboxOff ? neutralCwd : protocol === "cmd" ? neutralCwd : req.cwd;
  const shellCwd = backend === "wsl-bwrap" ? winPathToWsl(req.cwd) : req.cwd;
  const env = modelShellEnv(process.env, req.shellEnv);
  const envHash = createHash("sha1").update(JSON.stringify(env)).digest("hex");
  const policyHash = createHash("sha1")
    .update(
      JSON.stringify({
        mode: req.policy.mode,
        writableRoots: req.policy.writableRoots,
        readableRoots: req.policy.readableRoots,
        privateTmpDir: req.policy.privateTmpDir,
        scratchDir: req.policy.scratchDir,
        protectedSubpaths: req.policy.protectedSubpaths,
        controlPaths: req.policy.controlPaths,
        network: req.policy.networkPolicy,
        tmpWrite: req.policy.tmpWrite,
        strictReadModel: req.policy.strictReadModel,
      }),
    )
    .digest("hex");
  const baseKey = createHash("sha1")
    .update(
      JSON.stringify({
        sessionId: req.sessionId ?? "",
        cwd: req.cwd,
        shell: req.shell,
        shellArgs: req.shellArgs,
        protocol,
        backend: req.wrapped.backend,
        sandboxed: req.wrapped.sandboxed,
        envHash,
        policyHash,
      }),
    )
    .digest("hex");
  return { protocol, innerShell, launchWrapped, spawnDirect, spawnCwd, shellCwd, neutralCwd, baseKey };
}

function createShell(req: PersistentBashRequest, prepared: PreparedLaunch, key: string): { shell: PersistentShell; ready: Promise<boolean> } {
  const token = randomUUID().replace(/-/g, "").slice(0, 12);
  const promptMarker = prepared.protocol === "cmd" ? Buffer.from(`__CPP_${token}__`) : null;
  const sandboxed = req.wrapped.sandboxed;
  const scratchDir = sandboxed ? req.policy.scratchDir : (req.scratchDir ?? req.policy.scratchDir ?? req.cwd);
  const spawnOpts: SpawnOptions = {
    cwd: prepared.spawnCwd,
    env: modelShellEnv(process.env, req.shellEnv),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  };
  let child: ChildProcess;
  if (prepared.spawnDirect && prepared.protocol === "cmd") {
    child = spawn(req.shell, ["/d", "/q", "/k"], spawnOpts);
  } else if (prepared.spawnDirect) {
    child = spawn(req.shell, [], spawnOpts);
  } else {
    const shell = prepared.launchWrapped.shell ?? req.shell;
    const args = prepared.launchWrapped.shellArgs ?? req.shellArgs;
    child = spawnShellCommand(prepared.launchWrapped.command, shell, args, spawnOpts);
  }
  const shell: PersistentShell = {
    key,
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    protocol: prepared.protocol,
    child,
    pid: child.pid,
    token,
    promptMarker,
    seq: 0,
    stdoutPending: Buffer.alloc(0),
    stderrPending: Buffer.alloc(0),
    active: null,
    closed: false,
    detached: false,
    idleTimer: null,
    tmpFiles: new Set(),
    scratchDir,
    shellCwd: prepared.shellCwd,
    neutralCwd: prepared.neutralCwd,
  };
  if (child.pid) recordBashProcess(child.pid);
  ensureExitHook();

  let readyResolve!: (ok: boolean) => void;
  const ready = new Promise<boolean>((resolve) => {
    readyResolve = resolve;
  });

  child.stdout?.on("data", (chunk: Buffer) => handleStdout(shell, chunk));
  child.stderr?.on("data", (chunk: Buffer) => handleStderr(shell, chunk));
  child.on("error", () => {
    finishFromChild(shell, null, null, true);
  });
  child.on("close", (code, signal) => {
    finishFromChild(shell, code, signal as NodeJS.Signals | null, false);
  });

  // Handshake: one silent command confirming the shell is interactive and the
  // framing protocol works before any user output is routed.
  const initSeq = 0;
  const initPrefix = `__CP_DONE_${token}_${initSeq}__`;
  const initScript = prepared.protocol === "cmd" ? `prompt __CPP_${token}__ & chcp 65001>nul & echo ${initPrefix}0__\r\n` : `printf '%s' '${initPrefix}0__'\n`;
  const initPromise = new Promise<RunResult>((resolve) => {
    shell.active = {
      seq: initSeq,
      markerPrefix: initPrefix,
      silent: true,
      onOutput: () => undefined,
      outTail: [],
      outBytes: 0,
      errTail: [],
      errBytes: 0,
      resolve,
      timer: setTimeout(() => {
        if (shell.active?.seq === initSeq) {
          finishActive(shell, { code: 1, signal: null, reason: "timeout" });
        }
      }, INIT_TIMEOUT_MS),
    };
  });
  try {
    child.stdin?.write(initScript);
  } catch {
    /* close handler settles */
  }
  void initPromise.then((result) => {
    const ok = result.reason === "ok" && result.code === 0;
    if (!ok) {
      killAndRemove(shell);
    }
    readyResolve(ok);
  });
  return { shell, ready };
}

function removeShell(shell: PersistentShell): void {
  if (shell.closed) return;
  shell.closed = true;
  if (shell.idleTimer) {
    clearTimeout(shell.idleTimer);
    shell.idleTimer = null;
  }
  if (shells.get(shell.key) === shell) shells.delete(shell.key);
  for (const file of shell.tmpFiles) {
    try {
      unlinkSync(file);
    } catch {
      /* best-effort */
    }
  }
  shell.tmpFiles.clear();
}

function flushActive(shell: PersistentShell, bytes: Buffer): void {
  if (bytes.length === 0) return;
  const active = shell.active;
  if (!active) return;
  if (!active.silent) {
    active.onOutput("out", bytes);
    active.outBytes = appendTail(active.outTail, active.outBytes, Buffer.from(bytes), 50 * 1024);
  }
}

function flushActiveErr(shell: PersistentShell, bytes: Buffer): void {
  if (bytes.length === 0) return;
  const active = shell.active;
  if (!active) return;
  if (!active.silent) {
    active.onOutput("err", bytes);
    active.errBytes = appendTail(active.errTail, active.errBytes, Buffer.from(bytes), 50 * 1024);
  }
}

function stripCompletePrompt(buf: Buffer, markers: readonly Buffer[]): Buffer {
  let out = buf;
  for (;;) {
    let changed = false;
    for (const marker of markers) {
      const idx = out.indexOf(marker);
      if (idx < 0) continue;
      out = Buffer.concat([out.subarray(0, idx), out.subarray(idx + marker.length)]);
      changed = true;
    }
    if (!changed) return out;
  }
}

function trailingPartialPromptLen(buf: Buffer, markers: readonly Buffer[]): number {
  let best = 0;
  for (const marker of markers) {
    const max = Math.min(marker.length, buf.length);
    for (let len = max; len > best; len--) {
      if (buf.subarray(buf.length - len).equals(marker.subarray(0, len))) {
        best = len;
        break;
      }
    }
  }
  return best;
}

function promptMarkers(shell: PersistentShell): Buffer[] {
  if (!shell.promptMarker) return [];
  return [Buffer.concat([Buffer.from("\r\n"), shell.promptMarker]), shell.promptMarker];
}

function handleStdout(shell: PersistentShell, chunk: Buffer): void {
  if (shell.closed) return;
  shell.stdoutPending = shell.stdoutPending.length > 0 ? Buffer.concat([shell.stdoutPending, chunk]) : chunk;
  processStdout(shell);
}

function processStdout(shell: PersistentShell): void {
  const markers = promptMarkers(shell);
  let guard = 0;
  while (shell.stdoutPending.length > 0 && guard++ < 10_000) {
    const active = shell.active;
    if (!active) {
      // Idle output is shell banner/prompt noise; keep only a possible partial
      // prompt marker so a chunk split cannot leak a marker into the next run.
      const partial = trailingPartialPromptLen(shell.stdoutPending, markers);
      shell.stdoutPending = partial > 0 ? Buffer.from(shell.stdoutPending.subarray(shell.stdoutPending.length - partial)) : Buffer.alloc(0);
      return;
    }
    if (markers.length > 0) shell.stdoutPending = stripCompletePrompt(shell.stdoutPending, markers);
    const partialPrompt = trailingPartialPromptLen(shell.stdoutPending, markers);
    const searchableEnd = shell.stdoutPending.length - partialPrompt;
    const searchable = shell.stdoutPending.subarray(0, searchableEnd);
    const markerIdx = searchable.indexOf(active.markerPrefix);
    if (markerIdx < 0) {
      const keep = active.markerPrefix.length + 16;
      const flushLen = Math.max(0, searchable.length - keep);
      if (flushLen > 0) {
        flushActive(shell, shell.stdoutPending.subarray(0, flushLen));
        shell.stdoutPending = shell.stdoutPending.subarray(flushLen);
      }
      return;
    }
    const afterStart = markerIdx + active.markerPrefix.length;
    let digitsEnd = afterStart;
    while (digitsEnd < shell.stdoutPending.length) {
      const b = shell.stdoutPending[digitsEnd]!;
      if (b < 48 || b > 57) break;
      digitsEnd++;
    }
    if (digitsEnd >= shell.stdoutPending.length) {
      if (markerIdx > 0) {
        flushActive(shell, shell.stdoutPending.subarray(0, markerIdx));
        shell.stdoutPending = shell.stdoutPending.subarray(markerIdx);
      }
      return;
    }
    if (shell.stdoutPending[digitsEnd] !== 95 || shell.stdoutPending[digitsEnd + 1] !== 95) {
      // A coincidental prefix collision in command output: flush past it.
      flushActive(shell, shell.stdoutPending.subarray(0, afterStart));
      shell.stdoutPending = shell.stdoutPending.subarray(afterStart);
      continue;
    }
    if (digitsEnd + 2 > shell.stdoutPending.length) return;
    if (markerIdx > 0) flushActive(shell, shell.stdoutPending.subarray(0, markerIdx));
    const codeText = shell.stdoutPending.subarray(afterStart, digitsEnd).toString("ascii");
    const code = codeText.length > 0 ? Number.parseInt(codeText, 10) : null;
    shell.stdoutPending = shell.stdoutPending.subarray(digitsEnd + 2);
    finishActive(shell, { code: Number.isFinite(code) ? code : null, signal: null, reason: "ok" });
  }
}

function handleStderr(shell: PersistentShell, chunk: Buffer): void {
  if (shell.closed) return;
  if (shell.active) {
    flushActiveErr(shell, chunk);
  }
}

function finishActive(shell: PersistentShell, result: Pick<RunResult, "code" | "signal" | "reason" | "proc">): void {
  const active = shell.active;
  if (!active) return;
  shell.active = null;
  if (active.timer) clearTimeout(active.timer);
  active.clearAbort?.();
  const stdout = active.silent ? "" : tailString(active.outTail, active.outBytes, 50 * 1024);
  const stderr = active.silent ? "" : tailString(active.errTail, active.errBytes, 50 * 1024);
  active.resolve({
    stdout,
    stderr,
    interleaved: "",
    code: result.code,
    signal: result.signal,
    reason: result.reason,
    ...(result.proc ? { proc: result.proc } : {}),
  });
  if (result.reason === "ok" && !shell.closed && shell.protocol) {
    scheduleIdleClose(shell);
  }
}

function scheduleIdleClose(shell: PersistentShell): void {
  if (shell.closed) return;
  if (shell.idleTimer) clearTimeout(shell.idleTimer);
  shell.idleTimer = setTimeout(() => {
    shell.idleTimer = null;
    if (shell.closed || shell.active) return;
    removeShell(shell);
    if (shell.pid) {
      killBashProcessTree(shell.pid, "SIGTERM", shell.child);
      const timer = setTimeout(() => {
        if (shell.pid) {
          killBashProcessTree(shell.pid, "SIGKILL", shell.child);
          releaseBashProcess(shell.pid);
          shell.pid = undefined;
        }
      }, 1_500);
      timer.unref?.();
    }
  }, SHELL_IDLE_TTL_MS);
  shell.idleTimer.unref?.();
}

function flushRemainingOutput(shell: PersistentShell): void {
  if (shell.stdoutPending.length === 0) return;
  const active = shell.active;
  if (!active) {
    shell.stdoutPending = Buffer.alloc(0);
    return;
  }
  const markers = promptMarkers(shell);
  const cleaned = markers.length > 0 ? stripCompletePrompt(shell.stdoutPending, markers) : shell.stdoutPending;
  flushActive(shell, cleaned);
  shell.stdoutPending = Buffer.alloc(0);
}

function finishFromChild(shell: PersistentShell, code: number | null, signal: NodeJS.Signals | null, errored: boolean): void {
  if (shell.closed) return;
  const active = shell.active;
  if (active) flushRemainingOutput(shell);
  removeShell(shell);
  if (shell.pid) {
    releaseBashProcess(shell.pid);
    shell.pid = undefined;
  }
  if (active) {
    if (active.timer) clearTimeout(active.timer);
    active.clearAbort?.();
    const aborted = active.aborted === true;
    finishActive(shell, {
      code: aborted ? null : errored ? 1 : code,
      signal: aborted ? (signal ?? "SIGTERM") : signal,
      reason: aborted ? "abort" : "ok",
    });
  }
}

function killAndRemove(shell: PersistentShell): void {
  const pid = shell.pid;
  removeShell(shell);
  if (pid) {
    killBashProcessTree(pid, "SIGKILL", shell.child);
    releaseBashProcess(pid);
    shell.pid = undefined;
  } else {
    try {
      shell.child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  if (shell.active) finishActive(shell, { code: null, signal: "SIGKILL", reason: "abort" });
}

function buildPosixScript(shell: PersistentShell, req: PersistentBashRequest, token: string, seq: number): { script: string; markerPrefix: string } {
  const markerPrefix = `__CP_DONE_${token}_${seq}__`;
  const eof = `__CP_EOF_${token}_${seq}__`;
  const rcVar = `__cp_rc_${token}_${seq}`;
  const prefix = req.prefix?.trim() ? `${req.prefix.replace(/\r\n/g, "\n").replace(/\n?$/, "\n")}` : "";
  const command = req.command.endsWith("\n") ? req.command : `${req.command}\n`;
  const cmdVar = `__CP_CMD_${shell.token}`;
  return {
    markerPrefix,
    script:
      `cd ${shellQuote(shell.shellCwd)} || exit 1\n` +
      prefix +
      // Keep the here-document OUTSIDE $(...): older bash parsers (3.2 on
      // macOS) scan a here-doc body inside command substitution for quotes and
      // parentheses, mangling commands that contain them.
      `{\n  ${cmdVar}=$(cat)\n} <<'${eof}'\n${command}${eof}\n` +
      `eval "$${cmdVar}" < /dev/null\n` +
      `${rcVar}=$?\n` +
      `cd ${shellQuote(shell.neutralCwd)} >/dev/null 2>&1 || true\n` +
      `printf '${markerPrefix}%s__' "$${rcVar}"\n`,
  };
}

function buildCmdScript(shell: PersistentShell, req: PersistentBashRequest): { script: string; markerPrefix: string; batchFile?: string | undefined } {
  const seq = shell.seq;
  const markerPrefix = `__CP_DONE_${shell.token}_${seq}__`;
  const batchFile = join(shell.scratchDir, `cp-cmd-${process.pid}-${shell.token}-${seq}.cmd`);
  const body = `${req.prefix?.trim() ? `${req.prefix.replace(/\r?\n/g, "\r\n")}\r\n` : ""}${req.command}\r\n`;
  writeFileSync(batchFile, `@echo off\r\n${body}`, "utf8");
  shell.tmpFiles.add(batchFile);
  const quote = (value: string): string => value.replace(/"/g, '""');
  const rcVar = `__CP_RC_${shell.token}_${shell.seq}`;
  return {
    markerPrefix,
    batchFile,
    script:
      `pushd "${quote(req.cwd)}" || exit 1\r\n` +
      `call "${quote(batchFile)}" <nul\r\n` +
      `set "${rcVar}=%errorlevel%"\r\n` +
      `popd >nul 2>&1\r\n` +
      `echo ${markerPrefix}%${rcVar}%__\r\n`,
  };
}

function executeOnShell(shell: PersistentShell, req: PersistentBashRequest, prepared: PreparedLaunch): Promise<RunResult | undefined> {
  if (shell.closed || shell.child.exitCode !== null || !shell.child.stdin || shell.child.stdin.destroyed) {
    return Promise.resolve(undefined);
  }
  if (req.signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "", interleaved: "", code: null, signal: "SIGKILL", reason: "abort" });
  }
  if (shell.idleTimer) {
    clearTimeout(shell.idleTimer);
    shell.idleTimer = null;
  }
  shell.seq += 1;
  const built: { script: string; markerPrefix: string; batchFile?: string | undefined } =
    prepared.protocol === "cmd" ? buildCmdScript(shell, req) : buildPosixScript(shell, req, shell.token, shell.seq);
  const markerPrefix = built.markerPrefix;
  return new Promise<RunResult | undefined>((resolve) => {
    let settled = false;
    const cleanupAbort = (): void => {
      if (req.signal) req.signal.removeEventListener("abort", onAbort);
    };
    const cleanupBatch = (): void => {
      if (built.batchFile) {
        shell.tmpFiles.delete(built.batchFile);
        try {
          unlinkSync(built.batchFile);
        } catch {
          /* best-effort */
        }
      }
    };
    const settle = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      if (result.reason === "ok") cleanupBatch();
      resolve(result);
    };
    const active: ActiveCommand = {
      seq: shell.seq,
      markerPrefix,
      silent: false,
      onOutput: req.onOutput,
      outTail: [],
      outBytes: 0,
      errTail: [],
      errBytes: 0,
      resolve: settle,
      timer: undefined,
      clearAbort: cleanupAbort,
    };
    shell.active = active;
    active.timer = setTimeout(() => {
      if (shell.active !== active) return;
      flushRemainingOutput(shell);
      const detach: RunResult = {
        stdout: tailString(active.outTail, active.outBytes, 50 * 1024),
        stderr: tailString(active.errTail, active.errBytes, 50 * 1024),
        interleaved: "",
        code: null,
        signal: null,
        reason: req.detachReason ?? "timeout",
        proc: shell.child,
      };
      shell.detached = true;
      if (built.batchFile) shell.tmpFiles.delete(built.batchFile);
      removeShell(shell);
      // Close stdin so the shell exits once the current command finishes; the
      // adopted job can then observe a clean completion instead of idling.
      try {
        shell.child.stdin?.end();
      } catch {
        /* already closed */
      }
      shell.child.stdout?.removeAllListeners("data");
      shell.child.stderr?.removeAllListeners("data");
      shell.child.removeAllListeners("close");
      shell.child.removeAllListeners("error");
      active.clearAbort?.();
      shell.active = null;
      active.resolve(detach);
    }, req.timeout);

    const onAbort = (): void => {
      if (shell.active !== active) return;
      active.aborted = true;
      if (active.timer) clearTimeout(active.timer);
      const pid = shell.pid;
      if (shell.idleTimer) {
        clearTimeout(shell.idleTimer);
        shell.idleTimer = null;
      }
      if (shells.get(shell.key) === shell) shells.delete(shell.key);
      const signal = req.signal;
      const term = setTimeout(() => {
        if (pid) killBashProcessTree(pid, "SIGTERM", shell.child);
        else shell.child.kill("SIGTERM");
      }, 1_000);
      term.unref?.();
      const kill = setTimeout(() => {
        if (pid) killBashProcessTree(pid, "SIGKILL", shell.child);
        else shell.child.kill("SIGKILL");
      }, 2_000);
      kill.unref?.();
      const fallback = setTimeout(() => {
        if (pid) killBashProcessTree(pid, "SIGKILL", shell.child);
        finishFromChild(shell, null, "SIGKILL", false);
      }, 2_500);
      fallback.unref?.();
      active.clearAbort = () => {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(term);
        clearTimeout(kill);
        clearTimeout(fallback);
      };
      if (pid) {
        // Cooperative traps live inside the jail; a process-group signal stops
        // at the sandbox supervisor, so signal the inner shell tree first.
        if (!signalInsideSandbox(pid, "SIGINT")) killBashProcessTree(pid, "SIGINT", shell.child);
      } else shell.child.kill("SIGINT");
    };
    if (req.signal) req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      shell.child.stdin!.write(built.script);
    } catch {
      finishActive(shell, { code: 1, signal: null, reason: "abort" });
    }
  });
}

function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const stored = run.catch(() => undefined);
  queues.set(key, stored);
  void stored.finally(() => {
    if (queues.get(key) === stored) queues.delete(key);
  });
  return run;
}

/** Run a foreground command in the session's persistent shell, or return
 * `undefined` when the request shape cannot use one (caller spawns normally). */
export function runPersistentBash(req: PersistentBashRequest): Promise<RunResult | undefined> | undefined {
  const prepared = prepareLaunch(req);
  if (!prepared) return undefined;
  const key = prepared.baseKey;
  const runOnTransientShell = async (): Promise<RunResult | undefined> => {
    const transientKey = `${key}:overlap:${randomUUID()}`;
    const created = createShell(req, prepared, transientKey);
    let detached = false;
    try {
      const ok = await created.ready;
      if (!ok) return undefined;
      const result = await executeOnShell(created.shell, req, prepared);
      detached = result?.reason === "timeout" || result?.reason === "yield";
      return result;
    } finally {
      if (!detached) killAndRemove(created.shell);
    }
  };
  if (req.mayOverlap && queues.has(key)) return runOnTransientShell();
  return enqueue(key, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let shell = shells.get(key);
      if (shell && (shell.closed || shell.child.exitCode !== null)) {
        removeShell(shell);
        shell = undefined;
      }
      if (!shell) {
        while (shells.size >= MAX_PERSISTENT_SHELLS) {
          const oldest = shells.values().next().value as PersistentShell | undefined;
          if (!oldest) break;
          killAndRemove(oldest);
        }
        const created = createShell(req, prepared, key);
        shell = created.shell;
        const ok = await created.ready;
        if (!ok) return undefined;
        shells.set(key, shell);
        void shell.child.once("close", () => {
          if (shell && shells.get(key) === shell) shells.delete(key);
        });
      }
      const result = await executeOnShell(shell, req, prepared);
      if (result) return result;
      removeShell(shell);
    }
    return undefined;
  });
}

/** Stop every persistent shell owned by a session (dispose / session stop). */
export function killPersistentShellsForSession(sessionId: string | undefined): void {
  if (!sessionId) return;
  for (const shell of [...shells.values()]) {
    if (shell.sessionId !== sessionId) continue;
    if (shell.active) shell.active.aborted = true;
    killAndRemove(shell);
  }
}

/** Stop all persistent shells (tests / engine shutdown helpers). */
export function disposePersistentShells(): void {
  for (const shell of [...shells.values()]) killAndRemove(shell);
}
