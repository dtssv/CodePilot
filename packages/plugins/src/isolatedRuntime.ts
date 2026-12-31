// Host side of the isolated plugin runtime: spawns the worker, speaks the RPC
// protocol, and reconstitutes every inbound deps shape against the session's
// real objects. The worker executes plugin code with zero live host references;
// everything it needs crosses as data or as a callback the host chooses to honor.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type PluginWorkerIsolation, pluginWorkerSpawnSpec } from "./pluginWorkerSandbox.js";
import { isAllowedDepsFn, reconstituteDeps, serializeDeps, type WireDeps } from "./runtimeIpc.js";
import { embeddedWorkerPath } from "./workerEmbed.ts";

function nodeExecutesTypeScript(): boolean {
  const ts = (process.features as { typescript?: boolean | string | undefined } | undefined)?.typescript;
  return ts === true || ts === "strip" || ts === "transform";
}

// Built trees ship runtimeWorker.js beside this file. Source checkouts keep
// the .ts. CI always has a fresh dist build; use that there, because Node 20
// cannot run the .ts worker even when it advertises type stripping.
function resolveWorkerPath(): string {
  if (embeddedWorkerPath !== null && existsSync(embeddedWorkerPath)) {
    return embeddedWorkerPath;
  }
  const dir = dirname(fileURLToPath(import.meta.url));
  const js = join(dir, "runtimeWorker.js");
  if (existsSync(js)) return js;
  const distJs = join(dir, "..", "dist", "runtimeWorker.js");
  if (existsSync(distJs) && (!nodeExecutesTypeScript() || process.env.CI)) return distJs;
  const ts = join(dir, "runtimeWorker.ts");
  if (existsSync(ts)) return ts;
  if (existsSync(distJs)) return distJs;
  return js;
}
const WORKER_PATH = resolveWorkerPath();

/** True when a worker script exists to fork. False inside compiled binaries
 * today — the loading layer uses this to degrade honestly rather than fail. */
export function isolatedRuntimeAvailable(): boolean {
  return existsSync(WORKER_PATH);
}

/** Wall-clock ceilings for isolated worker RPCs. Prompt runs may be long-lived
 * and are cancellable through their AbortSignal; transforms, UI bridges, and
 * tool execution are bounded so a wedged worker cannot stall the host loop. */
export interface IsolatedRuntimeTimeouts {
  loadMs: number;
  promptMs: number;
  transformMs: number;
  toolMs: number;
  uiMs: number;
  streamIdleMs: number;
  cancelMs: number;
}

export const ISOLATED_RUNTIME_TIMEOUTS: Readonly<IsolatedRuntimeTimeouts> = {
  loadMs: 30_000,
  promptMs: 30 * 60_000,
  transformMs: 5_000,
  toolMs: 60_000,
  uiMs: 5_000,
  streamIdleMs: 120_000,
  cancelMs: 5_000,
};

function abortError(op: string): Error {
  const err = new Error(`plugin op ${op} aborted`);
  err.name = "AbortError";
  return err;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
}

interface IsolatedRuntimeHost {
  /** Execute the built-in loop for a delegated run. */
  runDefault(input: unknown, deps: Record<string, unknown>): Promise<unknown>;
  /** Execute one tool call through the built-in pipeline. */
  runTool(call: unknown, deps: Record<string, unknown>, mode: unknown): Promise<unknown>;
  /** Register a plugin tool the worker declared; its execute RPCs back down. */
  registerTool(def: Record<string, unknown>, execute: (input: unknown) => Promise<unknown>): void;
  /** Install the session's context transform; the wrapper RPCs into the worker. */
  setContextTransform?(transform: (view: unknown) => Promise<unknown>): void;
  /** Register the session's additive event sink; the wrapper RPCs into the worker. */
  registerEventSink?(sink: { write: (sessionId: unknown, line: unknown) => void }): void;
  /** Host mediation for plugin-UI frames. The sink argument is this runtime's
   * reverse channel: the host calls it with interaction events, and the
   * implementation forwards them into the worker as `uiEvent` ops. Absent on
   * sessions without a UI surface — frame pushes then earn an honest refusal
   * instead of vanishing. */
  uiBridge?:
    | {
        render(frame: unknown, sink: (panelId: string, event: unknown) => void): string | null;
        update(panelId: string, root: unknown): string | null;
        unrender(panelId: string): void;
      }
    | undefined;
  /** Invoked when the worker process exits — the owning session drops the
   * plugin's panels, since their state owner no longer exists. */
  onWorkerExit?: (() => void) | undefined;
}

/** Environment scrubbed of credential-shaped variables for the isolated
 * plugin worker. Isolation is the operator's explicit trust boundary — a
 * worker inheriting OPENAI_API_KEY/AWS_SECRET_ACCESS_KEY makes the boundary
 * meaningless for exactly the secrets that matter. Operational variables
 * (PATH/HOME/proxy/locale) pass through; anything named like a credential is
 * dropped. The worker can still be handed explicit config over IPC — that is
 * a decision the host makes visibly, not an inheritance accident. */
export function scrubbedWorkerEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const CREDENTIAL_SHAPE = /(_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIAL|_AUTH|APIKEY|API_KEY|ACCESS_KEY|SESSION_KEY|PRIVATE_KEY|BEARER)/i;
  const EXACT = new Set(["AWS_SESSION_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (EXACT.has(name) || CREDENTIAL_SHAPE.test(name)) continue;
    out[name] = value;
  }
  return out;
}

export class IsolatedPluginRuntime {
  readonly name: string;
  private child: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private streamListeners = new Map<number, (event: unknown) => void>();
  private nextId = 1;
  /** Spawn + load completion. Public so embedding probes (validate --load)
   * can await loadability without invoking the runtime — the promise is
   * already the internal gate every operation awaits. */
  readonly ready: Promise<void>;
  /** Factory name reported by the worker after `load`. Absent when the
   * factory omitted a name; the host then requires `runtime.name`. */
  loadedFactoryName: string | undefined;
  private currentDeps: Record<string, unknown> | null = null;

  private readonly modulePath: string;
  private readonly host: IsolatedRuntimeHost;
  private readonly isolation: PluginWorkerIsolation;
  private readonly timeouts: IsolatedRuntimeTimeouts;

  constructor(
    name: string,
    modulePath: string,
    host: IsolatedRuntimeHost,
    toolModulePaths: string[] = [],
    userConfig: Record<string, string | number | boolean> = {},
    isolation: PluginWorkerIsolation = {},
    timeouts: Partial<IsolatedRuntimeTimeouts> = {},
  ) {
    this.name = name;
    this.modulePath = modulePath;
    this.host = host;
    this.toolModulePaths = toolModulePaths;
    this.userConfig = userConfig;
    this.isolation = isolation;
    this.timeouts = { ...ISOLATED_RUNTIME_TIMEOUTS, ...timeouts };
    this.ready = this.spawn();
    // Dispose-before-ready must not surface as an unhandled rejection.
    void this.ready.catch(() => {});
  }

  /** Host PID of the spawned worker supervisor (process namespace local). */
  get hostPid(): number | undefined {
    return this.child?.pid;
  }

  private readonly userConfig: Record<string, string | number | boolean>;

  private readonly toolModulePaths: string[];

  private spawn(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!existsSync(WORKER_PATH)) {
        // Compiled single-file binaries carry no separate worker script.
        // Fail loud and closed — never silently fall back to in-process
        // execution, which would void the default isolation posture.
        reject(
          new Error(
            "isolated plugin runtime unavailable in this build: the runtime worker " +
              "script is not embedded. Use a dist/npm install, or set `runtime.isolated` to false.",
          ),
        );
        return;
      }
      // Vitest launches tests with `--conditions source`. The worker must
      // resolve package exports to dist JavaScript; Node 20 cannot load the
      // TypeScript `source` target. stdio JSON (rather than fork IPC) lets
      // the OS sandbox wrap the process the same way MCP stdio servers do.
      let spec: { file: string; args: string[] };
      try {
        spec = pluginWorkerSpawnSpec(WORKER_PATH, {
          ...this.isolation,
          pluginRoot: this.isolation.pluginRoot ?? dirname(this.modulePath),
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const spawnCwd =
        [this.isolation.cwd, this.isolation.pluginRoot, process.cwd()].find((dir) => typeof dir === "string" && existsSync(dir)) ?? process.cwd();
      const child = spawn(spec.file, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: scrubbedWorkerEnv(),
        cwd: spawnCwd,
      });
      this.child = child;
      const stdout = child.stdout;
      if (!stdout) {
        reject(new Error("plugin worker stdout is not piped"));
        return;
      }
      const lines = createInterface({ input: stdout });
      lines.on("line", (line) => {
        if (!line.trim()) return;
        try {
          void this.onMessage(JSON.parse(line) as Record<string, unknown>);
        } catch {
          /* a non-JSON line is worker noise, not a protocol frame */
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        process.stderr.write(chunk);
      });
      let spawnSettled = false;
      const settleSpawn = (err?: Error) => {
        if (spawnSettled) return;
        spawnSettled = true;
        if (err) {
          try {
            child.kill();
          } catch {
            /* child may already be gone */
          }
          reject(err);
        } else resolve();
      };
      child.on("exit", () => {
        this.settleAllPending(new Error("worker exited"));
        settleSpawn(new Error("worker exited"));
        try {
          this.host.onWorkerExit?.();
        } catch {
          /* detach hooks never prolong a teardown */
        }
      });
      const onReady = (line: string) => {
        if (!line.trim()) return;
        try {
          const msg = JSON.parse(line) as { kind?: string | undefined };
          if (msg.kind === "ready") {
            lines.off("line", onReady);
            this.callOp(
              "load",
              {
                modulePath: this.modulePath,
                toolModulePaths: this.toolModulePaths,
                userConfig: this.userConfig,
                cwd: this.isolation.cwd,
              },
              { timeoutMs: this.timeouts.loadMs, cancelOnTimeout: false },
            ).then(
              (value) => {
                const rec = value as {
                  factoryName?: unknown | undefined;
                } | null;
                this.loadedFactoryName = rec && typeof rec.factoryName === "string" && rec.factoryName.length > 0 ? rec.factoryName : undefined;
                settleSpawn();
              },
              (err) => settleSpawn(err instanceof Error ? err : new Error(String(err))),
            );
          }
        } catch {
          /* wait for a JSON ready frame */
        }
      };
      lines.on("line", onReady);
      child.once("error", (err) => settleSpawn(err));
    });
  }

  private sendToWorker(msg: Record<string, unknown>): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !this.child || this.child.exitCode !== null) return false;
    try {
      stdin.write(`${JSON.stringify(msg)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private settleAllPending(err: Error): void {
    for (const [id, p] of [...this.pending]) {
      this.pending.delete(id);
      p.cleanup();
      p.reject(err);
    }
  }

  /** Fire-and-forget cancellation for an in-flight worker op. The result
   * frame arrives under a fresh id with no pending waiter and is ignored. */
  private sendCancel(): void {
    this.sendToWorker({ kind: "op", id: this.nextId++, op: "cancel" });
  }

  private callOp(
    op: string,
    payload: Record<string, unknown>,
    opts: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined; cancelOnTimeout?: boolean | undefined } = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(abortError(op));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
      };
      const fail = (err: Error, cancelWorker: boolean) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        if (cancelWorker) this.sendCancel();
        reject(err);
      };
      if (opts.signal) {
        onAbort = () => fail(abortError(op), true);
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new Error(`plugin op ${op} timed out after ${opts.timeoutMs}ms`), opts.cancelOnTimeout !== false);
        }, opts.timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, cleanup });
      if (!this.sendToWorker({ kind: "op", id, op, ...payload })) {
        this.pending.delete(id);
        cleanup();
        reject(new Error("plugin worker is not running"));
      }
    });
  }

  private async onMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.kind === "result") {
      const id = msg.id as number;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      p.cleanup();
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error as string));
      return;
    }
    if (msg.kind === "streamEvent") {
      const listener = this.streamListeners.get(msg.opId as number);
      listener?.(msg.event);
      return;
    }
    if (msg.kind !== "call") return;
    // Worker → host capability invocation. Answer on the same id.
    try {
      const value = await this.serveCall(msg);
      this.sendToWorker({ kind: "result", id: msg.id, ok: true, value });
    } catch (err) {
      this.sendToWorker({
        kind: "result",
        id: msg.id,
        ok: false,
        error: (err as Error).message,
      });
    }
  }

  private async serveCall(msg: Record<string, unknown>): Promise<unknown> {
    const real = this.currentDeps;
    switch (msg.op as string) {
      case "depsFn": {
        if (!isAllowedDepsFn(msg.name)) {
          throw new Error(`deps callback is not exposed to plugin workers: ${String(msg.name)}`);
        }
        const fn = real?.[msg.name];
        if (typeof fn !== "function") return undefined;
        const args = Array.isArray(msg.args) ? msg.args : [];
        return (fn as (...a: unknown[]) => unknown)(...args);
      }
      case "runDefault": {
        if (!real) throw new Error("no active run");
        const deps = reconstituteDeps(real, msg.deps as WireDeps);
        return this.host.runDefault(msg.input, deps);
      }
      case "runTool": {
        if (!real) throw new Error("no active run");
        const deps = reconstituteDeps(real, msg.deps as WireDeps);
        return this.host.runTool(msg.call, deps, msg.mode);
      }
      case "setContextTransform": {
        this.host.setContextTransform?.(async (view: unknown) => this.callOp("transform", { view }, { timeoutMs: this.timeouts.transformMs }));
        return undefined;
      }
      case "registerEventSink": {
        this.host.registerEventSink?.({
          write: (sessionId: unknown, line: unknown) => {
            void this.callOp("sinkEvent", { sessionId, line }, { timeoutMs: this.timeouts.uiMs }).catch(() => {});
          },
        });
        return undefined;
      }
      case "uiRender": {
        if (!this.host.uiBridge) return "no UI host on this session";
        return this.host.uiBridge.render(msg.frame, (panelId, event) => {
          void this.callOp("uiEvent", { panelId, event }, { timeoutMs: this.timeouts.uiMs }).catch(() => {});
        });
      }
      case "uiUpdate": {
        if (!this.host.uiBridge) return "no UI host on this session";
        return this.host.uiBridge.update(msg.panelId as string, msg.root);
      }
      case "uiUnrender": {
        this.host.uiBridge?.unrender(msg.panelId as string);
        return undefined;
      }
      case "registerTool": {
        const def = msg.def as Record<string, unknown>;
        this.host.registerTool(def, async (input) =>
          this.callOp(
            "toolExec",
            {
              name: def.name,
              input,
              cwd: this.currentDeps?.cwd,
            },
            { timeoutMs: this.timeouts.toolMs },
          ),
        );
        return undefined;
      }
      default:
        throw new Error(`unknown capability ${msg.op as string}`);
    }
  }

  async prompt(input: unknown, deps: Record<string, unknown>): Promise<unknown> {
    await this.ready;
    this.currentDeps = deps;
    const signal = (deps as { signal?: AbortSignal | undefined }).signal;
    try {
      return await this.callOp(
        "prompt",
        {
          input,
          deps: serializeDeps(deps),
          hasSignal: deps.signal !== undefined,
        },
        { timeoutMs: this.timeouts.promptMs, signal },
      );
    } finally {
      this.currentDeps = null;
    }
  }

  async *stream(input: unknown, deps: Record<string, unknown>): AsyncIterable<unknown> {
    await this.ready;
    const signal = (deps as { signal?: AbortSignal | undefined }).signal;
    if (signal?.aborted) throw abortError("stream");
    this.currentDeps = deps;
    const id = this.nextId++;
    // Queue-backed handoff: worker pushes events faster than the consumer
    // drains; ordering is FIFO by arrival.
    const queue: unknown[] = [];
    let done = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const notify = () => {
      wake?.();
    };
    const clearIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const armIdle = () => {
      clearIdle();
      const idleMs = this.timeouts.streamIdleMs;
      if (Number.isFinite(idleMs) && idleMs > 0) {
        idleTimer = setTimeout(() => {
          this.sendCancel();
          fail(new Error(`plugin stream idle timeout after ${idleMs}ms`));
        }, idleMs);
        idleTimer.unref?.();
      }
    };
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      clearIdle();
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (done) return;
      const p = this.pending.get(id);
      if (p) {
        this.pending.delete(id);
        p.cleanup();
        p.reject(err);
      } else {
        failure = err;
        done = true;
        cleanup();
        notify();
      }
    };
    const finish = new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => {
          done = true;
          cleanup();
          notify();
          resolve();
        },
        reject: (e) => {
          failure = e;
          done = true;
          cleanup();
          notify();
          reject(e);
        },
        cleanup,
      });
    });
    finish.catch(() => {});
    this.streamListeners.set(id, (event) => {
      queue.push(event);
      armIdle();
      notify();
    });
    armIdle();
    if (signal) {
      onAbort = () => {
        this.sendCancel();
        fail(abortError("stream"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (
      !this.sendToWorker({
        kind: "op",
        id,
        op: "stream",
        input,
        deps: serializeDeps(deps),
        hasSignal: deps.signal !== undefined,
      })
    ) {
      this.pending.delete(id);
      cleanup();
      this.streamListeners.delete(id);
      this.currentDeps = null;
      throw new Error("plugin worker is not running");
    }
    try {
      for (;;) {
        while (queue.length > 0) yield queue.shift();
        if (done) {
          if (failure) throw failure;
          return;
        }
        await new Promise<void>((r) => {
          wake = r;
        });
        wake = null;
      }
    } finally {
      cleanup();
      this.streamListeners.delete(id);
      if (this.pending.delete(id)) {
        // Consumer stopped before the worker finished; stop the remote stream.
        this.sendCancel();
      }
      this.currentDeps = null;
    }
  }

  cancel(): void {
    void this.ready.then(() => this.callOp("cancel", {}, { timeoutMs: this.timeouts.cancelMs, cancelOnTimeout: false })).catch(() => {});
  }

  state(): unknown {
    return "idle";
  }

  /** Kill the worker and settle every outstanding RPC. Idempotent — rebind
   * and session-dispose paths can both land here in one teardown sequence. */
  dispose(): void {
    const child = this.child;
    this.child = null;
    this.settleAllPending(new Error("runtime disposed"));
    this.streamListeners.clear();
    if (child && child.exitCode === null && !child.killed) {
      child.stdin?.end();
      child.kill();
    }
  }
}
