// User-initiated shell execution (`!`/`!!` prompt prefix). The command runs
// in the session cwd through the user's shell WITHOUT the sandbox and without
// the bash tool's injected environment — the user typed it themselves, so it
// must behave like typing in their own terminal. Output streams live to
// subscribers through ephemeral notify-only chunks; the finished execution is
// persisted as a `user_bash` event: passive context (never starts a turn),
// excluded from the model entirely when the `!!` form was used.
//
// Ordering invariant: a `user_bash` converts to user-role text, and tool
// pairing forbids user text between an assistant tool_use and its result.
// Completion mid-turn therefore never writes the log directly — the durable
// event is deferred and flushed when the turn ends; the live row the user
// sees is driven entirely by the ephemeral stream.

import { type ChildProcess, spawn } from "node:child_process";
import { terminateTree } from "@codepilot/sandbox/terminateTree.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";

interface UserBashSessionHost {
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  cwd: string;
  config: CodepilotConfig;
  events: readonly Event[];
  appendEvent(e: Event): void;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  subscribe?(listener: (e: Event) => void): () => void;
}

/** Output capture cap: keep the newest bytes, matching the tool's spill-free
 * tail semantics — the newest output is what a user checks after a command. */
const OUTPUT_CAP_BYTES = 48 * 1024;

function defaultShell(): string {
  if (process.platform === "win32") return process.env.COMSPEC ?? "cmd.exe";
  const fromEnv = process.env.SHELL?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return "/bin/sh";
}

interface UserBashResult {
  output: string;
  exitCode: number | null;
  cancelled: boolean;
  truncated: boolean;
}

interface RunningExecution {
  child: ChildProcess;
  cancelled: boolean;
}

// Keyed by session object identity (the same object behind every host cast),
// so deferral and abort state never widen the session class surface.
const runningByHost = new WeakMap<UserBashSessionHost, Map<string, RunningExecution>>();
const deferredByHost = new WeakMap<UserBashSessionHost, Event[]>();

function runningFor(host: UserBashSessionHost): Map<string, RunningExecution> {
  let m = runningByHost.get(host);
  if (!m) {
    m = new Map();
    runningByHost.set(host, m);
  }
  return m;
}

/** Execute `command` to completion, capturing merged stdout/stderr as text
 * while streaming each chunk to `onChunk`. No timeout: user commands are
 * deliberately long-running sometimes; cancellation comes from abortUserBash,
 * not a clock. */
export async function execUserBash(
  command: string,
  cwd: string,
  opts?: {
    onChunk?: ((delta: string) => void) | undefined;
    register?: ((child: ChildProcess) => void) | undefined;
    shell?: string | undefined;
    commandPrefix?: string | undefined;
    isCancelled?: (() => boolean) | undefined;
  },
): Promise<UserBashResult> {
  const shell = opts?.shell?.trim() || defaultShell();
  const effectiveCommand = opts?.commandPrefix?.trim() ? `${opts.commandPrefix}\n${command}` : command;
  const args = process.platform === "win32" ? ["/d", "/s", "/c", effectiveCommand] : ["-c", effectiveCommand];
  const useCmdShell = process.platform === "win32" && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell);
  return await new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let truncated = false;
    const spawnOptions = {
      cwd,
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      env: process.env,
    };
    const child = useCmdShell ? spawn(effectiveCommand, { ...spawnOptions, shell }) : spawn(shell, args, spawnOptions);
    opts?.register?.(child);
    const cap = (chunk: Buffer): void => {
      opts?.onChunk?.(chunk.toString("utf8"));
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > OUTPUT_CAP_BYTES) {
        buf = buf.subarray(buf.length - OUTPUT_CAP_BYTES);
        truncated = true;
      }
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    child.on("error", (err) => {
      resolve({
        output: `failed to start shell: ${err.message}`,
        exitCode: null,
        cancelled: false,
        truncated,
      });
    });
    child.on("close", (code, signal) => {
      resolve({
        output: buf.toString("utf8"),
        exitCode: code,
        // Windows TerminateProcess reports an exit code with no signal; the
        // abort flag keeps cancellation observable on every platform.
        cancelled: signal !== null || opts?.isCancelled?.() === true,
        truncated,
      });
    });
  });
}

let execCounter = 0;

/** Execute and record a user shell command. Output streams live through
 * ephemeral `user_bash_output` notifies; the durable event lands immediately
 * when the session is idle, or is deferred to turn end when busy — the model
 * never sees user text inside an open tool_call/tool_result pair either way. */
export async function sessionRunUserBash(
  host: UserBashSessionHost,
  command: string,
  opts?: { excludeFromContext?: boolean | undefined },
): Promise<Extract<Event, { type: "user_bash" }>> {
  execCounter += 1;
  const id = `ub_${Date.now().toString(36)}_${execCounter}`;
  const running = runningFor(host);
  const entry: RunningExecution = { child: undefined as unknown as ChildProcess, cancelled: false };
  const result = await execUserBash(command, host.cwd, {
    onChunk: (delta) => {
      host.notify({ type: "user_bash_output", id, command, delta } as Event);
    },
    register: (child) => {
      entry.child = child;
      running.set(id, entry);
    },
    isCancelled: () => entry.cancelled,
    shell: host.config.shellPath,
    commandPrefix: host.config.shellCommandPrefix,
  });
  running.delete(id);
  const ev: Event = {
    type: "user_bash",
    id,
    command,
    output: result.output,
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    truncated: result.truncated,
    ...(opts?.excludeFromContext ? { excludeFromContext: true } : {}),
    ts: Date.now(),
  } as Event;
  if (host.turns.isBusy()) {
    const queue = deferredByHost.get(host) ?? [];
    queue.push(ev);
    deferredByHost.set(host, queue);
    armUserBashFlush(host);
  } else {
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
  return ev as Extract<Event, { type: "user_bash" }>;
}

// One flush subscription per session, armed lazily on the first deferral.
const flushArmed = new WeakSet<UserBashSessionHost>();

/** Deferral flushes itself: the first deferred event hooks the session's own
 * event stream, and the idle status closing the busy turn triggers the flush.
 * The capability owns its lifecycle — no wiring in the prompt machinery. */
function armUserBashFlush(host: UserBashSessionHost): void {
  if (flushArmed.has(host) || typeof host.subscribe !== "function") return;
  flushArmed.add(host);
  const unsubscribe = host.subscribe((e) => {
    if (e.type !== "status" || e.status !== "idle") return;
    unsubscribe();
    flushArmed.delete(host);
    flushUserBashDeferral(host);
  });
}

/** Flush deferred durable events at turn end. Order in the log is then always
 * after the turn's final assistant message — never inside a tool pair. */
export function flushUserBashDeferral(host: UserBashSessionHost): void {
  const queue = deferredByHost.get(host);
  if (!queue || queue.length === 0) return;
  deferredByHost.delete(host);
  for (const ev of queue) {
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
}

/** Kill every user shell command running for this session. The close handler
 * resolves each execution with `cancelled: true`, so the transcript still
 * records the partial output honestly. */
export function abortUserBash(host: UserBashSessionHost): number {
  const running = runningByHost.get(host);
  if (!running || running.size === 0) return 0;
  let count = 0;
  for (const execution of running.values()) {
    const { child } = execution;
    try {
      execution.cancelled = true;
      // Windows cmd.exe keeps the command's children alive after a direct
      // child.kill; terminate the whole tree so pipes close and the pending
      // execution settles promptly.
      if (process.platform === "win32" && child.pid) terminateTree(child.pid, "SIGTERM");
      else child.kill("SIGTERM");
      count += 1;
    } catch {
      // already gone — the close handler settles the execution either way
    }
  }
  return count;
}
