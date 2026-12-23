// Agent runtime abstraction. The agent loop is one `AgentRuntime` implementation
// resolved through a registry. `DefaultRuntime` wraps `runAgent`; plugins may
// register custom runtimes. Factories get a {@link RuntimeToolkit} so custom
// runtimes run tools through the same pipeline (permissions, hooks, validation).

import { defaultAgentFactory, runAgent } from "./agent.js";
import type { Agent, AgentDeps, AgentFactory, AgentRunInput, AgentRunResult } from "./agent.js";
import { runOneTool, type ToolExecResult } from "./agent-tools.js";
import { DoomLoopDetector } from "@codepilot/agentkernel/doomLoop.js";
import { filterToolNames } from "@codepilot/toolkernel/modes.js";
import { createLogger } from "@codepilot/telemetry/logger.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { DoomLoopConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";

const log = createLogger("runtime");

export type {
  AgentRuntimeState,
  PluginToolDef,
  PluginContextMessage,
  PluginContextTransform,
  PluginEventSink,
  AgentRuntime,
  RuntimeToolkit,
  RuntimeToolkitOptions,
  RuntimeFactoryDeps,
  RuntimeResolveOptions,
  RuntimeFactory,
} from "@codepilot/agentkernel/runtimeContract.js";
import type {
  AgentRuntime,
  RuntimeToolkit,
  PluginToolDef,
  AgentRuntimeState,
  PluginContextTransform,
  PluginEventSink,
  PluginContextMessage,
  RuntimeToolkitOptions,
  RuntimeFactoryDeps,
  RuntimeResolveOptions,
  RuntimeFactory,
} from "@codepilot/agentkernel/runtimeContract.js";

/** Build a {@link RuntimeToolkit} bound to the core implementation. */
export function createRuntimeToolkit(opts: RuntimeToolkitOptions = {}): RuntimeToolkit {
  // Toolkit is long-lived (one per runtime), so it owns a single
  // DoomLoopDetector persisting across `runTool` calls. A per-call detector
  // never trips; sharing one gives toolkit callers the doom-loop refusal /
  // idempotent-dedup the default loop (agent.ts) provides.
  const doomLoop = new DoomLoopDetector(undefined, opts.doomLoop);
  return {
    version: 5,
    pluginUiBridge: opts.pluginUiBridge,
    registerTool: (def) => {
      if (!opts.registerTool) return; // bare toolkit (e.g. test) → no-op
      try {
        opts.registerTool(def);
      } catch (err) {
        // Fail-soft: a bad registration must never break the session.
        process.stderr.write(
          `[runtime] plugin tool "${def?.name ?? "?"}" registration failed: ${
            (err as Error).message
          }\n`,
        );
      }
    },
    setContextTransform: (transform) => {
      if (!opts.setContextTransform) return; // bare toolkit → no-op
      try {
        opts.setContextTransform(transform);
      } catch (err) {
        // Fail-soft: a bad install must never break the session.
        process.stderr.write(
          `[runtime] context transform install failed: ${(err as Error).message}\n`,
        );
      }
    },
    registerEventSink: (sink) => {
      if (!opts.registerEventSink) return; // bare toolkit → no-op
      try {
        opts.registerEventSink(sink);
      } catch (err) {
        // Fail-soft: a bad registration must never break the session.
        process.stderr.write(
          `[runtime] event sink registration failed: ${(err as Error).message}\n`,
        );
      }
    },
    runDefault: (input, deps) => runAgent(input, deps),
    runTool: (call, deps, emit, mode = "agent") =>
      runOneTool(call, deps, emit, mode, doomLoop),
    visibleTools: (deps, mode) => filterToolNames(deps.tools.all(), mode),
    redactToolOutput: (text) => {
      if (!opts.redactToolOutput) {
        throw new Error(
          "RuntimeToolkit.redactToolOutput is unavailable: the host must inject the trust redaction implementation",
        );
      }
      return opts.redactToolOutput(text);
    },
  };
}

/**
 * The built-in runtime: wraps `runAgent` from agent.ts. `cancel` is a no-op —
 * cancellation flows through `deps.signal`, which the default loop honours.
 */
export class DefaultRuntime implements AgentRuntime {
  readonly name = "default";
  private currentState: AgentRuntimeState = "idle";
  private readonly agent: Agent;

  constructor(agent: Agent = defaultAgentFactory()) {
    this.agent = agent;
  }

  async prompt(input: AgentRunInput, deps: AgentDeps): Promise<AgentRunResult> {
    if (this.currentState === "running") {
      throw new Error("DefaultRuntime: prompt() called while a run is active");
    }
    this.currentState = "running";
    try {
      return await this.agent.run(input, deps);
    } finally {
      this.currentState = "idle";
    }
  }

  async *stream(input: AgentRunInput, deps: AgentDeps): AsyncIterable<Event> {
    const queue: Event[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    let failure: unknown = null;
    const wrappedDeps: AgentDeps = {
      ...deps,
      onEvent: async (e) => {
        queue.push(e);
        wake?.();
        await deps.onEvent?.(e);
      },
    };
    const run = this.prompt(input, wrappedDeps).then(
      () => { done = true; wake?.(); },
      (err) => { failure = err; done = true; wake?.(); },
    );
    try {
      for (;;) {
        while (queue.length > 0) yield queue.shift()!;
        if (done) break;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = null;
      }
      if (failure) throw failure;
    } finally {
      await run.catch(() => undefined);
    }
  }

  cancel(): void {
 // Cancellation is driven by deps.signal; nothing to do here.
  }

  state(): AgentRuntimeState {
    return this.currentState;
  }
}

/** Registry of named runtime factories. */
/** Kernel-internal resolve options: the built-in loop factory is never part of
 * the plugin-facing contract — only the core composition may pass it. */
interface KernelResolveOptions extends RuntimeResolveOptions {
  agentFactory?: AgentFactory;
}

export class RuntimeRegistry {
  private factories = new Map<string, RuntimeFactory>();

  register(factory: RuntimeFactory): void {
    this.factories.set(factory.name, factory);
  }

  unregister(name: string): boolean {
    if (name === DEFAULT_RUNTIME_NAME) return false; // default is irremovable
    return this.factories.delete(name);
  }

  has(name: string): boolean {
    return this.factories.has(name);
  }

  get(name: string): RuntimeFactory | undefined {
    return this.factories.get(name);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

 /**
 * Resolve a runtime by name, falling back to default when `name` is
 * undefined. Unknown names still throw. A registered factory whose
 * `create()` throws falls back to the default loop (fail-soft) so a
 * broken plugin cannot brick every prompt on the session.
 */
  resolve(name: string | undefined, opts: KernelResolveOptions): AgentRuntime {
    const effective = name ?? DEFAULT_RUNTIME_NAME;
    return this.createFromFactory(effective, opts, /*allowDefaultFallback*/ true);
  }

  private createFromFactory(
    effective: string,
    opts: KernelResolveOptions,
    allowDefaultFallback: boolean,
  ): AgentRuntime {
    if (effective === DEFAULT_RUNTIME_NAME) {
      return new DefaultRuntime((opts.agentFactory ?? defaultAgentFactory)());
    }
    const factory = this.factories.get(effective);
    if (!factory) {
      throw new Error(`Unknown agent runtime: "${effective}" (registered: ${this.list().join(", ")})`);
    }
    const toolkit =
      opts.toolkit ??
      createRuntimeToolkit({
        registerTool: opts.registerTool,
        setContextTransform: opts.setContextTransform,
        registerEventSink: opts.registerEventSink,
        redactToolOutput: opts.redactToolOutput,
        pluginUiBridge: opts.pluginUiBridge,
      });
    try {
      return factory.create({ cwd: opts.cwd, toolkit });
    } catch (err) {
      if (!allowDefaultFallback || effective === DEFAULT_RUNTIME_NAME) throw err;
      log.warn(
        `runtime "${effective}" create() failed — ${(err as Error).message}; falling back to "${DEFAULT_RUNTIME_NAME}"`,
      );
      return this.createFromFactory(DEFAULT_RUNTIME_NAME, opts, false);
    }
  }
}

export const DEFAULT_RUNTIME_NAME = "default";

/** Process-wide registry. The default factory is pre-registered. */
export const runtimeRegistry = new RuntimeRegistry();

runtimeRegistry.register({
  name: DEFAULT_RUNTIME_NAME,
  create: () => new DefaultRuntime(),
});
