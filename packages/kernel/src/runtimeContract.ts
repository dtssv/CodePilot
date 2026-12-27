// Agent runtime contract: the ABI surface plugins and hosts code against.
// Leaf module — type-only definitions; implementations live in agent/.

import type { AgentDeps, AgentRunInput, AgentRunResult, ToolExecResult } from "./agentTypes.js";
import type { DoomLoopConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { ToolPermissionDomain } from "@codepilot/contracts/toolDescriptor.js";

/** Lifecycle state of a runtime instance. */
export type AgentRuntimeState = "idle" | "running" | "waiting_permission";

/**
 * A tool a plugin runtime can contribute, described in ABI-safe terms
 * (no `@codepilot/core` types). `parameters` is a JSON Schema object, NOT
 * Zod — the plugin module can't import Zod from the core copy.
 */
export interface PluginToolDef {
  /** Unique, namespaced tool name (e.g. "myplugin_fetch"). */
  name: string;
  description: string;
  /** JSON Schema for the tool input (object schema recommended). */
  parameters: Record<string, unknown>;
  /**
   * Permission tier, gating the call like a built-in tool. Defaults to
   * "execute" when omitted (the safe, prompt-by-default tier).
   */
  permission?: "read" | "write" | "execute" | "network" | undefined;
  /**
   * Optional permission-target domain declaration. The host treats an omitted
   * domain as content-scoped: plugin input is opaque third-party data unless
   * the plugin explicitly describes it. Even a declared domain only steers
   * adjudication; it cannot grant authority by itself.
   */
  permissionDomain?: ToolPermissionDomain | undefined;
  /** Run the tool. Returns plain text content (+ optional error flag). */
  execute(input: unknown, ctx: { cwd: string; signal?: AbortSignal | undefined }): Promise<{ content: string; isError?: boolean | undefined }>;
}

/**
 * A provider message as seen by a plugin context transform — the plain data
 * shape of the model's view (role + content blocks). This IS `ProviderMessage`:
 * the transform receives the loop's own message copies, so the union must
 * include every block kind the wire can carry — a hand-maintained mirror
 * already drifted once (it hid `document` blocks and reasoning ids that
 * plugins were in fact receiving), which is exactly why the two types are
 * now one.
 */
export type PluginContextMessage = ProviderMessage;

/**
 * A plugin context transform: given a COPY of the model's message view, return
 * the view to send. Runs after fold/compaction. Fail-soft on any problem.
 */
export type PluginContextTransform = (view: PluginContextMessage[]) => PluginContextMessage[] | Promise<PluginContextMessage[]>;

/**
 * Additive sink mirroring the session JSONL event log to an external source.
 * JSONL stays the source of truth; the host bounds `write` so a slow/throwing
 * sink can never block the canonical write.
 */
export interface PluginEventSink {
  /** Mirror one already-persisted JSONL line (no trailing newline). */
  write(sessionId: string, line: string): Promise<void> | void;
  /** Optional: flush any buffered writes (best-effort). */
  flush?(sessionId: string): Promise<void> | void;
  /** Optional: release resources when the session disposes. */
  close?(): Promise<void> | void;
}

/**
 * A pluggable agent runtime. Drives one prompt to completion, emitting
 * session events via `deps.onEvent` so persistence/subscribers/protocol
 * keep working unchanged.
 */
export interface AgentRuntime {
  /** Unique runtime name (e.g. "default"). */
  readonly name: string;
  /** Run a single prompt to completion. */
  prompt(input: AgentRunInput, deps: AgentDeps): Promise<AgentRunResult>;
  /**
   * Optional streaming variant. When present, hosts may consume events
   * incrementally; the default implementation yields from `deps.onEvent`.
   */
  stream?(input: AgentRunInput, deps: AgentDeps): AsyncIterable<Event>;
  /** Cancel the current run (best-effort; no-op when idle). */
  cancel(): void;
  /** Current runtime state. */
  state(): AgentRuntimeState;
  /**
   * Release every resource the instance holds — workers, timers, listeners,
   * file handles. Called exactly once when the host drops the instance
   * (runtime rebind, session dispose); the instance is never reused after.
   * Optional because the default in-process runtime holds nothing beyond the
   * active run (which `cancel` covers); plugin runtimes that spawn workers or
   * subscribe to external sources must implement it — a rebind without
   * dispose leaks a child process per reload.
   */
  dispose?(): void | Promise<void>;
}

/**
 * Host-provided primitives handed to every runtime factory. A plugin runtime
 * can't import `@codepilot/core`; this toolkit exposes everything a runtime
 * needs from the core.
 */
export interface RuntimeToolkit {
  /** ABI version, bumped when a member changes shape. Version 5 adds the
   * optional plugin-UI surface (`ui` plugin-facing, `pluginUiBridge`
   * host-facing). */
  readonly version: 5;
  /**
   * Register a tool the model can call. Executed through the same pipeline
   * as built-in tools (permission check, hooks, Zod validation, telemetry).
   * No-op on a bare toolkit; throwing registrations are swallowed (fail-soft).
   */
  registerTool(def: PluginToolDef): void;
  /**
   * Install a context transform applied to a COPY of the model's message view
   * before each provider request (after fold/compaction). Fail-soft; replaces
   * any previous transform. No-op on a bare toolkit.
   */
  setContextTransform(transform: PluginContextTransform): void;
  /**
   * Register an additive event sink mirroring the session JSONL log to an
   * external source. Replaces the previous sink. No-op on a bare toolkit.
   */
  registerEventSink(sink: PluginEventSink): void;
  /** Run the built-in agent loop — the behaviour of `DefaultRuntime`. */
  runDefault(input: AgentRunInput, deps: AgentDeps): Promise<AgentRunResult>;
  /**
   * Execute one tool call through the built-in pipeline (mode gating,
   * doom-loop, permission, hooks, validation, telemetry). Returned content is
   * NOT redacted; call {@link redactToolOutput} if persisting output yourself.
   */
  runTool(call: ToolUseBlock, deps: AgentDeps, emit: (e: Event) => Promise<void>, mode?: AgentMode): Promise<ToolExecResult>;
  /** Names of the tools the model would see in the given mode. */
  visibleTools(deps: AgentDeps, mode: AgentMode): string[];
  /** Strip credentials from text before it reaches the transcript. */
  redactToolOutput(text: string): string;
  /**
   * Plugin-facing UI surface. Undefined on the shared base toolkit: panel
   * ownership is per-plugin, so the host installs this member on the
   * per-plugin facade with the caller's identity already bound. Also absent
   * when the session has no UI host (a surface without a renderer must say so
   * honestly rather than accept frames into the void). Methods resolve with a
   * refusal reason or null on acceptance — never reject for validation or
   * trust refusals, since frame pushes are typically fire-and-forget.
   */
  ui?:
    | {
        /** Create or replace a panel wholesale. `frame` must satisfy the
         * declarative component-tree contract; `opts.onEvent` stays on the
         * plugin side of the boundary and receives that panel's interaction
         * events (the host never sees the function). */
        render(frame: unknown, opts?: { onEvent?: ((event: unknown) => void) | undefined }): Promise<string | null>;
        /** Replace the tree of an existing panel. */
        update(panelId: string, root: unknown): Promise<string | null>;
        /** Remove a panel. */
        unrender(panelId: string): Promise<void>;
      }
    | undefined;
  /**
   * Host-facing bridge for plugin-UI frames. NOT for plugin consumption —
   * plugin-facing access is the per-plugin `ui` facade member, which binds
   * the caller's identity; this bridge takes the plugin name explicitly so
   * the mediation layer can attribute ownership. Undefined when the session
   * has no UI host. The sink argument is the reverse interaction channel:
   * the host calls it with declarative events addressed to the plugin's
   * panels, and each transport (in-process facade, isolated worker stub)
   * supplies its own dispatch.
   */
  pluginUiBridge?:
    | {
        render(plugin: string, frame: unknown, sink: (panelId: string, event: unknown) => void): string | null;
        update(plugin: string, panelId: string, root: unknown): string | null;
        unrender(plugin: string, panelId: string): void;
        /** Drop every panel and event sink the plugin owns (worker death,
         * runtime teardown). */
        detach(plugin: string): void;
      }
    | undefined;
}

/**
 * Options for {@link createRuntimeToolkit}. The host (a `Session`) passes a
 * `registerTool` registrar bound to its own tool registry; when absent,
 * `toolkit.registerTool` is a safe no-op.
 */
export interface RuntimeToolkitOptions {
  /** Adapt + add a plugin tool to the session's registry. Fail-soft. */
  registerTool?: ((def: PluginToolDef) => void) | undefined;
  /** Install the session's context transform. Fail-soft. */
  setContextTransform?: ((transform: PluginContextTransform) => void) | undefined;
  /** Register the session's additive event sink. Fail-soft. */
  registerEventSink?: ((sink: PluginEventSink) => void) | undefined;
  /** Loop-detection thresholds + exclusions for the toolkit's shared detector.
   * Unset = built-in constants. */
  doomLoop?: DoomLoopConfig | undefined;
  /** Host secret-redaction implementation exposed as {@link RuntimeToolkit.redactToolOutput}.
   * Required in real composition; a bare toolkit refuses rather than pretending
   * unredacted text is safe. */
  redactToolOutput?: ((text: string) => string) | undefined;
  /** Session plugin-UI host bridge, bound to the session's frame registry.
   * Absent on hosts without a UI surface — panels then stay unavailable
   * rather than pretending to render. */
  pluginUiBridge?: RuntimeToolkit["pluginUiBridge"] | undefined;
}

/** Dependencies a factory may use when constructing a runtime instance. */
export interface RuntimeFactoryDeps {
  cwd: string;
  /** Core primitives (default loop + hook-aware tool execution). */
  toolkit: RuntimeToolkit;
}

/**
 * Options for {@link RuntimeRegistry.resolve}. The toolkit is optional and
 * defaulted by the registry.
 */
export interface RuntimeResolveOptions {
  cwd: string;
  toolkit?: RuntimeToolkit | undefined;
  /**
   * Registrar for plugin-contributed tools, bound to the caller's tool
   * registry. Used to build the default toolkit when `toolkit` is omitted.
   */
  registerTool?: ((def: PluginToolDef) => void) | undefined;
  /** Installer for the session's context transform. Used to build the
   * default toolkit when `toolkit` is omitted. */
  setContextTransform?: ((transform: PluginContextTransform) => void) | undefined;
  /** Registrar for the session's additive event sink. Used to build the
   * default toolkit when `toolkit` is omitted. */
  registerEventSink?: ((sink: PluginEventSink) => void) | undefined;
  /** Host secret-redaction implementation used to build the default toolkit
   * when `toolkit` is omitted. */
  redactToolOutput?: ((text: string) => string) | undefined;
  /** Session plugin-UI host bridge, forwarded onto the default toolkit when
   * `toolkit` is omitted. */
  pluginUiBridge?: RuntimeToolkit["pluginUiBridge"] | undefined;
}

/** A named constructor for runtimes. Registered in the RuntimeRegistry. */
export interface RuntimeFactory {
  readonly name: string;
  create(deps: RuntimeFactoryDeps): AgentRuntime;
}
