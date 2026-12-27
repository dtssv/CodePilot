// Host side of the isolated plugin runtime: spawns the worker, speaks the RPC
// protocol, and reconstitutes every inbound deps shape against the session's
// real objects. The worker executes plugin code with zero live host references;
// everything it needs crosses as data or as a callback the host chooses to honor.

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

import { reconstituteDeps, serializeDeps, type WireDeps } from "./runtimeIpc.js";
import { embeddedWorkerPath } from "./workerEmbed.ts";
import { pluginWorkerSpawnSpec, type PluginWorkerIsolation } from "./pluginWorkerSandbox.js";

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

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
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

  constructor(
    name: string,
    modulePath: string,
    host: IsolatedRuntimeHost,
    toolModulePaths: string[] = [],
    userConfig: Record<string, string | number | boolean> = {},
    isolation: PluginWorkerIsolation = {},
  ) {
    this.name = name;
    this.modulePath = modulePath;
    this.host = host;
    this.toolModulePaths = toolModulePaths;
    this.userConfig = userConfig;
    this.isolation = isolation;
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
        if (err) reject(err);
        else resolve();
      };
      child.on("exit", () => {
        for (const p of this.pending.values()) p.reject(new Error("worker exited"));
        this.pending.clear();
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
            this.callOp("load", {
              modulePath: this.modulePath,
              toolModulePaths: this.toolModulePaths,
              userConfig: this.userConfig,
              cwd: this.isolation.cwd,
            }).then(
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

  private sendToWorker(msg: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private callOp(op: string, payload: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sendToWorker({ kind: "op", id, op, ...payload });
    });
  }

  private async onMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.kind === "result") {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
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
        const fn = real?.[msg.name as string];
        if (typeof fn !== "function") return undefined;
        return (fn as (...a: unknown[]) => unknown)(...(msg.args as unknown[]));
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
        this.host.setContextTransform?.(async (view: unknown) => this.callOp("transform", { view }));
        return undefined;
      }
      case "registerEventSink": {
        this.host.registerEventSink?.({
          write: (sessionId: unknown, line: unknown) => {
            void this.callOp("sinkEvent", { sessionId, line }).catch(() => {});
          },
        });
        return undefined;
      }
      case "uiRender": {
        if (!this.host.uiBridge) return "no UI host on this session";
        return this.host.uiBridge.render(msg.frame, (panelId, event) => {
          void this.callOp("uiEvent", { panelId, event }).catch(() => {});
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
          this.callOp("toolExec", {
            name: def.name,
            input,
            cwd: this.currentDeps?.cwd,
          }),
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
    try {
      return await this.callOp("prompt", {
        input,
        deps: serializeDeps(deps),
        hasSignal: deps.signal !== undefined,
      });
    } finally {
      this.currentDeps = null;
    }
  }

  async *stream(input: unknown, deps: Record<string, unknown>): AsyncIterable<unknown> {
    await this.ready;
    this.currentDeps = deps;
    const id = this.nextId++;
    // Queue-backed handoff: worker pushes events faster than the consumer
    // drains; ordering is FIFO by arrival.
    const queue: unknown[] = [];
    let done = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      wake?.();
    };
    this.streamListeners.set(id, (event) => {
      queue.push(event);
      notify();
    });
    const finish = new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => {
          done = true;
          notify();
          resolve();
        },
        reject: (e) => {
          failure = e;
          done = true;
          notify();
          reject(e);
        },
      });
    });
    finish.catch(() => {});
    this.sendToWorker({
      kind: "op",
      id,
      op: "stream",
      input,
      deps: serializeDeps(deps),
      hasSignal: deps.signal !== undefined,
    });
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
      this.streamListeners.delete(id);
      this.currentDeps = null;
    }
  }

  cancel(): void {
    void this.ready.then(() => this.callOp("cancel", {})).catch(() => {});
  }

  state(): unknown {
    return "idle";
  }

  /** Kill the worker and settle every outstanding RPC. Idempotent — rebind
   * and session-dispose paths can both land here in one teardown sequence. */
  dispose(): void {
    const child = this.child;
    this.child = null;
    for (const p of this.pending.values()) p.reject(new Error("runtime disposed"));
    this.pending.clear();
    this.streamListeners.clear();
    if (child && child.exitCode === null && !child.killed) {
      child.stdin?.end();
      child.kill();
    }
  }
}
