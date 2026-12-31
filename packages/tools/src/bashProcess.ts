// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is the purpose
// bash process machinery: spawn shell commands with timeout, stream
// interleaving, byte-exact UTF-8 truncation, and binary-output elision.
// Pure subprocess layer — no tool schema, permissions, or artifact logic.

import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { modelShellEnv, type ShellEnvOptions } from "@codepilot/sandbox/sandbox.js";
import { killBashProcessTree } from "./bashKillTree.js";
import { recordBashProcess, releaseBashProcess } from "./bashProcessLedger.js";

/**
 * CSI / OSC / single-char ESC sequences. Must be stripped *before* the binary
 * heuristic — `\u001b` sits in C0 and colored Gradle/Maven/npm lines otherwise
 * look >10% "junk" and get replaced with `[binary data omitted]`.
 */
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007|\u001b[@-Z\\-_]/g;
const BINARY_JUNK_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/g;

/** Collapse runs of mostly-unprintable lines (binary bytes decoded as UTF-8)
 * into one marker: they carry no information but cost tokens every turn.
 * ANSI color/style is ignored for the junk ratio so build tool logs stay. */
// Host-side wsl.exe notices (e.g. the localhost-proxy/NAT warning) are not
// command output and repeat on every invocation; drop only that diagnostic line.
const WSL_HOST_NOTICE_RE = /^\s*wsl:\s.*\blocalhost\b/i;

export function elideBinaryLines(text: string): string {
  ANSI_RE.lastIndex = 0;
  BINARY_JUNK_RE.lastIndex = 0;
  const hasEsc = text.includes("\u001b");
  const hasBinary = !hasEsc && BINARY_JUNK_RE.test(text);
  BINARY_JUNK_RE.lastIndex = 0;
  const hasWslNotice = /^\s*wsl:/m.test(text);
  if (!hasEsc && !hasBinary && !hasWslNotice) return text;
  const out: string[] = [];
  let run = 0;
  const flush = (): void => {
    if (run > 0) out.push(`[binary data omitted: ${run.toLocaleString()} bytes]`);
    run = 0;
  };
  for (const line of text.split("\n")) {
    const cleaned = line.replace(ANSI_RE, "");
    ANSI_RE.lastIndex = 0;
    if (WSL_HOST_NOTICE_RE.test(cleaned)) continue;
    const bad = cleaned.match(BINARY_JUNK_RE)?.length ?? 0;
    BINARY_JUNK_RE.lastIndex = 0;
    if (cleaned.length > 0 && bad / cleaned.length > 0.1) {
      run += line.length + 1;
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join("\n");
}

export function defaultShell(): string {
  if (process.platform === "win32") return process.env.COMSPEC ?? "cmd.exe";
  const fromEnv = process.env.SHELL?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return "/bin/sh";
}

export function defaultShellArgs(): string[] {
  return process.platform === "win32" ? ["/d", "/s", "/c"] : ["-c"];
}

function isWindowsCmdShell(shell: string, shellArgs: readonly string[]): boolean {
  return (
    process.platform === "win32" &&
    /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell) &&
    shellArgs.length === 3 &&
    shellArgs[0] === "/d" &&
    shellArgs[1] === "/s" &&
    shellArgs[2] === "/c"
  );
}

/**
 * Spawn `command` through `shell`. On Windows, passing cmd.exe as an explicit
 * argv array makes libuv backslash-escape embedded quotes, which cmd.exe does
 * not parse (commands containing quotes silently do nothing). Using Node's
 * shell mode for the default cmd.exe shape preserves the command line intact.
 */
export function spawnShellCommand(command: string, shell: string, shellArgs: readonly string[], options: SpawnOptions): ChildProcess {
  if (isWindowsCmdShell(shell, shellArgs)) {
    return spawn(command, { ...options, shell });
  }
  return spawn(shell, [...shellArgs, command], options);
}

export interface RunOpts {
  cwd: string;
  timeout: number;
  signal?: AbortSignal | undefined;
  shell: string;
  shellArgs: string[];
  shellEnv?: ShellEnvOptions | undefined;
  /**
   * Wall-clock timeout behaviour. `kill` (default): SIGTERM the process group.
   * `detach`: leave the process running and return it as `proc` so the caller
   * can adopt it into the background job registry.
   */
  onTimeout?: "kill" | "detach" | undefined;
  /** Reason reported when `onTimeout: "detach"` fires. */
  detachReason?: "timeout" | "yield" | undefined;
  /** Fired synchronously as stdout/stderr chunks arrive — the live-preview
   * hook. Consumers must be cheap (throttle downstream); the process is never
   * blocked on this callback. */
  onOutput?: ((stream: "out" | "err", chunk: Buffer) => void) | undefined;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  /** stdout/stderr merged in arrival order (stream switches annotated). */
  interleaved?: string | undefined;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Why the wait ended. "ok": process exited. "timeout": wall clock. "yield": foreground wait elapsed while the command keeps running. "abort": AbortSignal. */
  reason: "ok" | "timeout" | "yield" | "abort";
  /** Present when `onTimeout: "detach"` fired — process is still running. */
  proc?: ChildProcess | undefined;
}

/** Byte caps must never manufacture mojibake: a cut that lands inside a
 * multi-byte UTF-8 character moves to the character boundary — leading
 * continuation bytes are orphans of bytes already dropped. */
function alignUtf8CutStart(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return start === 0 ? buf : buf.subarray(start);
}

/** Merge stdout/stderr chunks in arrival order; annotate stream switches. */
function joinInterleaved(chunks: { stream: "out" | "err"; data: Buffer }[]): string {
  if (chunks.length === 0) return "";
  // One decoder per stream: a multi-byte character split across chunk
  // boundaries reassembles because each stream's bytes are logically
  // contiguous even when stderr interleaves between them.
  const decoders = {
    out: new StringDecoder("utf-8"),
    err: new StringDecoder("utf-8"),
  };
  let out = "";
  let last: "out" | "err" | null = null;
  for (const c of chunks) {
    if (c.stream === "err" && last !== "err") {
      out += out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      out += "[stderr]\n";
    } else if (c.stream === "out" && last === "err") {
      out += out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      out += "[stdout]\n";
    }
    out += decoders[c.stream].write(c.data);
    last = c.stream;
  }
  out += decoders.out.end() + decoders.err.end();
  return out;
}

/** Keep the last `cap` bytes of a stream in memory. */
export function createByteTail(cap: number): {
  push(b: Buffer): void;
  toBuffer(): Buffer;
} {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(b: Buffer) {
      chunks.push(b);
      size += b.length;
      while (size > cap && chunks.length > 1) {
        const drop = chunks.shift()!;
        size -= drop.length;
      }
      if (size > cap && chunks.length === 1) {
        const only = chunks[0]!;
        chunks[0] = alignUtf8CutStart(only.subarray(only.length - cap));
        size = chunks[0]!.length;
      }
    },
    toBuffer() {
      // Whole-chunk drops and write boundaries alike can leave the head of
      // the kept bytes inside a multi-byte character; align once at the end.
      const joined = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, size);
      return alignUtf8CutStart(joined);
    },
  };
}

type InterleavedChunk = { stream: "out" | "err"; data: Buffer };

/** Keep the first and last bytes of an interleaved stream within one fixed budget. */
function createInterleavedHeadTail(cap: number): {
  push(stream: "out" | "err", b: Buffer): void;
  text(): string;
} {
  const headCap = Math.floor(cap / 2);
  const tailCap = cap - headCap;
  const head: InterleavedChunk[] = [];
  const tail: InterleavedChunk[] = [];
  let headBytes = 0;
  let tailBytes = 0;
  let totalBytes = 0;

  const boundary = (text: string, next: string): string => {
    if (text.length === 0) return next;
    if (next.length === 0) return text;
    return text + (text.endsWith("\n") || next.startsWith("\n") ? "" : "\n") + next;
  };

  return {
    push(stream, b) {
      totalBytes += b.length;
      let offset = 0;
      const headRoom = headCap - headBytes;
      if (headRoom > 0) {
        const take = Math.min(headRoom, b.length);
        if (take > 0) {
          head.push({ stream, data: Buffer.from(b.subarray(0, take)) });
          headBytes += take;
          offset = take;
        }
      }
      if (offset >= b.length || tailCap <= 0) return;
      const chunk = Buffer.from(b.subarray(offset));
      tail.push({ stream, data: chunk });
      tailBytes += chunk.length;
      while (tailBytes > tailCap && tail.length > 0) {
        const excess = tailBytes - tailCap;
        const first = tail[0]!;
        if (first.data.length <= excess) {
          tail.shift();
          tailBytes -= first.data.length;
        } else {
          first.data = alignUtf8CutStart(first.data.subarray(excess));
          tailBytes -= excess;
        }
      }
    },
    text() {
      const omitted = totalBytes - headBytes - tailBytes;
      if (omitted <= 0) return joinInterleaved([...head, ...tail]);
      // The omission junctions are real discontinuities: a multi-byte
      // character cut there decodes as a replacement char that belongs to
      // the omitted span, not to the visible output.
      const headText = joinInterleaved(head).replace(/\uFFFD+$/, "");
      const text = boundary(headText, `[... ${omitted} bytes omitted ...]`);
      if (tail.length === 0) return text;
      const tailText = joinInterleaved(tail).replace(/^\uFFFD+/, "");
      const streamLabel = tail[0]!.stream === "out" ? "[stdout]\n" : "";
      return boundary(text, streamLabel + tailText);
    },
  };
}

export function signalNumber(sig: NodeJS.Signals): number | null {
  const map: Partial<Record<NodeJS.Signals, number>> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGABRT: 6,
    SIGKILL: 9,
    SIGTERM: 15,
  };
  return map[sig] ?? null;
}

const SANDBOX_SUPERVISORS = new Set(["bwrap", "sandbox-exec"]);

function commandName(comm: string): string {
  const base = comm.split(/[/\\]/).pop() ?? comm;
  return base;
}

/** Host-visible children of a pid. The sandboxed shell is a child of bwrap
 * even when `--new-session` put it in another session. */
function childPids(pid: number): number[] {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
      if (!raw) return [];
      return raw
        .split(/\s+/)
        .map(Number)
        .filter((n) => n > 0);
    } catch {
      return [];
    }
  }
  return [];
}

function commandOf(pid: number): string {
  if (process.platform === "linux") {
    try {
      return commandName(readFileSync(`/proc/${pid}/comm`, "utf8").trim());
    } catch {
      return "";
    }
  }
  return "";
}

function darwinProcessTree(): Map<number, { comm: string; children: number[] }> {
  const table = new Map<number, { comm: string; children: number[] }>();
  const ensure = (pid: number): { comm: string; children: number[] } => {
    let row = table.get(pid);
    if (!row) {
      row = { comm: "", children: [] };
      table.set(pid, row);
    }
    return row;
  };
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], {
      encoding: "utf8",
    });
    for (const line of out.split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      ensure(pid).comm = commandName(match[3] ?? "");
      ensure(ppid).children.push(pid);
    }
  } catch {
    /* ps unavailable — caller falls back to the process group */
  }
  return table;
}

/**
 * Deliver a cooperative signal to the user's shell inside bwrap / sandbox-exec.
 * A process-group signal stops at `--new-session`, and killing the supervisor
 * SIGKILLs that shell via `--die-with-parent` before its trap can run.
 * Returns false when no supervisor is in the tree so the caller signals the
 * group, which is the unsandboxed shell that owns the trap.
 */
export function signalInsideSandbox(rootPid: number, sig: NodeJS.Signals): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  const darwin = process.platform === "darwin" ? darwinProcessTree() : null;
  const kids = (pid: number): number[] => darwin?.get(pid)?.children ?? childPids(pid);
  const comm = (pid: number): string => darwin?.get(pid)?.comm ?? commandOf(pid);
  let sawSupervisor = false;
  const targets: number[] = [];
  const walk = (pid: number, under: boolean): void => {
    const supervisor = SANDBOX_SUPERVISORS.has(comm(pid));
    if (supervisor) sawSupervisor = true;
    const next = under || supervisor;
    if (next && !supervisor) targets.push(pid);
    for (const child of kids(pid)) walk(child, next);
  };
  walk(rootPid, false);
  if (!sawSupervisor || targets.length === 0) return false;
  for (const pid of targets) {
    try {
      process.kill(pid, sig);
    } catch {
      /* already exited */
    }
  }
  return true;
}

export function runCommand(cmd: string, opts: RunOpts): Promise<RunResult> {
  return new Promise((resolve) => {
    // Own process group so we can signal the shell and its grandchildren.
    // stdin ignored: interactive input → run_in_background + write_stdin (PTY).
    // Leaving a pipe open with no writer hangs readers (cat/ssh/npm init) until timeout.
    const child = spawnShellCommand(cmd, opts.shell, opts.shellArgs, {
      cwd: opts.cwd,
      env: modelShellEnv(process.env, opts.shellEnv),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Windows `detached` (CREATE_NEW_PROCESS_GROUP) drops wsl.exe's pipes,
      // so a jailed command exits with empty stdout and stderr. Process-group
      // kill is Unix-only; Windows already falls back to child.kill.
      detached: process.platform !== "win32",
    });
    recordBashProcess(child.pid);
    let killed = false;
    let settled = false;
    let termCause: "timeout" | "abort" | null = null;
    const pgid = child.pid;
    const onTimeout = opts.onTimeout ?? "kill";

    // Bounded in-memory tails; output volume does not stop the process.
    const OUT_CAP = Math.floor((50 * 1024) / 3);
    const ERR_CAP = Math.floor(50 * 1024 * (2 / 3));
    const outTail = createByteTail(OUT_CAP);
    const errTail = createByteTail(ERR_CAP);
    const INTERLEAVE_CAP = 50 * 1024;
    const interleaved = createInterleavedHeadTail(INTERLEAVE_CAP);

    const killGroup = (sig: NodeJS.Signals): void => {
      killBashProcessTree(pgid, sig, child);
    };

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout>;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      releaseBashProcess(child.pid);
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: outTail.toBuffer().toString("utf-8"),
        stderr: errTail.toBuffer().toString("utf-8"),
        interleaved: interleaved.text(),
        code,
        signal,
        reason: termCause ?? "ok",
      });
    };

    /**
     * Escalating stop so long builds can flush/cleanup before hard kill:
     * SIGINT (cooperative traps) → SIGTERM → SIGKILL. Timeouts that detach
     * never reach here; kill-on-timeout / user abort share this ladder.
     */
    const terminate = (cause: "timeout" | "abort"): void => {
      killed = true;
      if (termCause === null) termCause = cause;
      if (graceTimer) return;
      if (!(pgid && signalInsideSandbox(pgid, "SIGINT"))) killGroup("SIGINT");
      graceTimer = setTimeout(() => {
        killGroup("SIGTERM");
        graceTimer = setTimeout(() => {
          killGroup("SIGKILL");
          setTimeout(() => finish(null, "SIGTERM"), 500);
        }, 2000);
      }, 1500);
    };

    /** Hand the still-running child to the caller without killing it. */
    const detachForTimeout = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      resolve({
        stdout: outTail.toBuffer().toString("utf-8"),
        stderr: errTail.toBuffer().toString("utf-8"),
        interleaved: interleaved.text(),
        code: null,
        signal: null,
        reason: opts.detachReason ?? "timeout",
        proc: child,
      });
    };

    timer = setTimeout(() => {
      if (onTimeout === "detach") detachForTimeout();
      else terminate("timeout");
    }, opts.timeout);

    const onAbort = (): void => {
      terminate("abort");
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (b: Buffer) => {
      outTail.push(b);
      interleaved.push("out", b);
      opts.onOutput?.("out", b);
    });
    child.stderr?.on("data", (b: Buffer) => {
      errTail.push(b);
      interleaved.push("err", b);
      opts.onOutput?.("err", b);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      releaseBashProcess(child.pid);
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: outTail.toBuffer().toString("utf-8"),
        stderr: err.message,
        interleaved: interleaved.text(),
        code: 1,
        signal: null,
        reason: termCause ?? "ok",
      });
    });
    child.on("close", (code, signal) => {
      finish(killed && code === null ? null : code, signal as NodeJS.Signals | null);
    });
  });
}
