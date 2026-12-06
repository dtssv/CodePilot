// Runtime, permission, and undo-stack assembly for a Session.

import { existsSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import type { AgentFactory } from "../agent/agent.js";
import { type AgentRuntime, type PluginContextTransform, type PluginEventSink, type PluginToolDef, runtimeRegistry } from "../agent/runtime.js";
import { HookEngine } from "../hooks/hooks.js";
import {
  createPromptPermissionClassifier,
  type PermissionClassifier,
} from "../permissions/permissionClassifier.js";
import { PermissionEngine } from "../permissions/permissionEngine.js";
import { resolveSandbox } from "../sandbox/policy.js";
import { detectSandboxBackend } from "../sandbox/sandbox.js";
import type { ResolvedSandbox } from "../sandbox/types.js";
import { ArtifactStore } from "../tools/artifacts.js";
import { ToolRegistry } from "../tools/types.js";
import type { CodepilotConfig, Event } from "../types.js";
import { projectStatePath } from "../paths/projectState.js";
import { applyHighRiskModelGate } from "./session-config.js";
import { registerPluginTool as registerPluginToolImpl } from "../plugins/sessionBind.js";
import { buildSmallProvider } from "./session-utils.js";

export interface UndoEntry {
  baselineId: string;
  afterId: string;
  label?: string;
  baseTree?: string;
  afterTree?: string;
}

export interface AssemblyHost {
  providerOverride?: import("../providers/types.js").ChatProvider;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  toolRegistry: ToolRegistry;
  artifacts: ArtifactStore;
  permissions: PermissionEngine;
  sandbox: ResolvedSandbox;
  hooks: HookEngine;
  deliveryRoots: string[];
  events: Event[];
  autoAcceptModeSuggestions: boolean;
  _sandboxUnavailable: boolean;
  fileObservations: import("../workspace/fsObservation.js").FileObservationStore;
  compactedDroppedPaths: Set<string>;
  unlockPendingPermissions(): void;
  persistEvent(ev: Event): Promise<void>;
  notify(ev: Event): void;
  persisted: Event[];
  runtime: AgentRuntime | undefined;
  runtimeName: string | undefined;
  agentFactory: AgentFactory;
  permissionClassifier: PermissionClassifier | undefined;
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];
  pluginRuntimeOwners?: Record<string, string>;
  setPluginContextTransform(transform: never): void;
  registerPluginEventSink(sink: never): void;
}

/** Build the tool registrar for ONE runtime resolution. The owning plugin is
 * captured when the factory is resolved, not re-read when the tool registration
 * later executes: a plugin may stash its toolkit and register from asynchronous
 * runtime code, and identity must still mean the factory that received that
 * toolkit — never whichever runtime happens to be active then. */
function pluginToolRegistrar(host: AssemblyHost, pluginName: string | undefined): (def: PluginToolDef) => void {
  return (def) => {
    registerPluginToolImpl(
      host as unknown as Parameters<typeof registerPluginToolImpl>[0],
      def,
      pluginName ? { pluginName } : {},
    );
  };
}

function runtimeResolveSurface(host: AssemblyHost, runtimeName: string | undefined) {
  const owner = host.pluginRuntimeOwners?.[runtimeName ?? "default"];
  return {
    cwd: host.cwd,
    agentFactory: host.agentFactory,
    registerTool: pluginToolRegistrar(host, owner),
    setContextTransform: (transform: PluginContextTransform) => host.setPluginContextTransform(transform as never),
    registerEventSink: (sink: PluginEventSink) => host.registerPluginEventSink(sink as never),
  };
}

export function getRuntime(host: AssemblyHost): AgentRuntime {
  if (host.runtime) return host.runtime;
  try {
    host.runtime = runtimeRegistry.resolve(host.runtimeName, runtimeResolveSurface(host, host.runtimeName));
  } catch (err) {
    // resolve() already falls back for create() failures; an unknown name
    // still throws — pin the session to the default loop so later prompts
    // do not keep failing on the same bad runtimeName.
    if (host.runtimeName && host.runtimeName !== "default") {
      host.runtimeName = undefined;
      host.runtime = runtimeRegistry.resolve(undefined, runtimeResolveSurface(host, undefined));
    } else {
      throw err;
    }
  }
  return host.runtime;
}

export function getPermissionClassifier(host: AssemblyHost): PermissionClassifier {
  if (host.permissionClassifier) return host.permissionClassifier;
  host.permissionClassifier = createPromptPermissionClassifier(
    async (policy, payload, signal) => {
      const provider = host.providerOverride ?? buildSmallProvider(host.config);
      const model = host.config.smallModel ?? provider.smallModel ?? host.model;
      const body =
        `${policy}\n\n` +
        `Respond with a single JSON object only.\n\n` +
        `Call:\n${JSON.stringify(payload).slice(0, 8_000)}`;
      let out = "";
      for await (const ev of provider.stream({
        model,
        messages: [{ role: "user", content: [{ type: "text", text: body }] }],
        maxTokens: 512,
        signal,
        auxiliary: true,
      })) {
        if (ev.kind === "text_delta") out += ev.text;
        if (ev.kind === "error") throw new Error(ev.message);
      }
      return out.trim();
    },
  );
  return host.permissionClassifier;
}

/**
 * Rebuild the undo/redo stacks from persisted `undo_boundary` events so
 * `/undo` works after a reload. Replays each action in order (push appends an
 * undo entry and clears redo; undo moves the top undo entry to redo; redo moves
 * it back). An entry whose snapshot directories no longer exist on disk is
 * dropped — its file state can't be restored, so offering it would fail.
 */
export function rebuildUndoStacks(host: AssemblyHost): void {
  const snapshotsDir = projectStatePath(host.cwd, "snapshots");
  const snapshotExists = (id: string): boolean =>
    existsSync(pathResolve(snapshotsDir, id, "manifest.json"));
  const undo: Array<UndoEntry> = [];
  const redo: Array<UndoEntry> = [];
  for (const e of host.persisted) {
    if (e.type !== "undo_boundary") continue;
    const entry: UndoEntry = {
      baselineId: e.baselineId,
      afterId: e.afterId,
      label: e.label,
      ...(e.baseTree && e.afterTree ? { baseTree: e.baseTree, afterTree: e.afterTree } : {}),
    };
    if (e.action === "push") {
      undo.push(entry);
      redo.length = 0;
    } else if (e.action === "undo") {
      if (undo.length > 0) undo.pop();
      redo.push(entry);
    } else {
      // redo
      if (redo.length > 0) redo.pop();
      undo.push(entry);
    }
  }
  // Drop entries whose snapshots are gone (both ids must be restorable).
  host.undoStack = undo.filter((e) => snapshotExists(e.baselineId) && snapshotExists(e.afterId));
  host.redoStack = redo.filter((e) => snapshotExists(e.baselineId) && snapshotExists(e.afterId));
}

/** Constructor phase: the tool registry + content-addressed artifact store.
 * Extracted verbatim from the constructor; ordering against the permission
 * and hook phases is preserved by the constructor's call sequence. */
export function constructSessionTooling(host: AssemblyHost): void {
  host.toolRegistry = new ToolRegistry();
  host.artifacts = new ArtifactStore(projectStatePath(host.cwd, "artifacts"));
}

/** Constructor phase: permission engine construction, sandbox resolution, and
 * the wiring between them. Verbatim move — including the ordering guarantee
 * that the engine exists before the sandbox policy is attached, and the
 * high-risk model gate runs last over the fully wired engine. */
export function wireSessionPermissions(host: AssemblyHost): void {
  host.permissions = new PermissionEngine({
    permissionMode: host.config.permissionMode,
    autoApprove: host.config.autoApprove,
    permissions: host.config.permissions,
    permissionAuto: host.config.permissionAuto,
    memory: host.config.memory,
    // Network-tier approval: permissions.network, or the explicit
    // sandbox.network "full" compatibility switch; webSearch decides which
    // provider host a web_search call contacts.
    sandbox: host.config.sandbox,
    webSearch: host.config.webSearch,
  });
  host.permissions.setAutoAcceptModeSuggestions(host.autoAcceptModeSuggestions);
  host.sandbox = resolveSandbox(host.config.sandbox, host.cwd);
  // Determine whether an OS sandbox backend actually enforces the policy.
  // When the mode is active but no backend exists, bash is NOT truly jailed
  // (it runs unsandboxed or is refused) — so the permission engine must not
  // treat it as sandbox-confined.
  const osEnforced =
    host.sandbox.mode !== "off" && detectSandboxBackend() !== "none";
  if (host.sandbox.mode !== "off" && detectSandboxBackend() === "none" && host.sandbox.fallback === "deny") {
    host._sandboxUnavailable = true;
  }
  // Auto-allow sandbox-confined actions (writable-root writes, ordinary bash)
  // since the OS jail already contains them; wire policy so out-of-root writes
  // can prompt to expand writablePaths. Bash auto-allow needs OS enforcement
  // (osEnforced flag in PermissionEngine).
  host.permissions.setSandbox(host.sandbox, host.cwd);
  host.permissions.setUnreadWriteProbe((p) => {
    const abs = pathResolve(host.cwd, p);
    if (!existsSync(abs)) return false;
    if (host.compactedDroppedPaths.has(abs)) return true;
    return !host.fileObservations.has(abs);
  });
  // Seed the engine's view of the in-boundary working set: delivery roots and
  // any configured extra working directories (the boundary policy itself is
  // read from config in the engine constructor).
  host.permissions.setDeliveryRoots(host.deliveryRoots);
  for (const d of host.config.permissions?.additionalWorkingDirectories ?? []) {
    host.permissions.addWorkingDirectory(d);
  }
  // Pending-batch unlock: when an always grant (or CRUD hot-load) adds a
  // session rule, re-preflight the other in-flight permission prompts.
  host.permissions.setOnRuleAdded(() => host.unlockPendingPermissions());
  // High-risk model gate: a risky active model ignores persisted allow rules.
  applyHighRiskModelGate(host as never);
}

/** Constructor phase: hook engine construction + the event bridges that push
 * hook warnings/executions into the session event stream. */
export function wireSessionHooks(host: AssemblyHost): void {
  host.hooks = new HookEngine(host.config.hooks, host.cwd);
  // Run command hooks under the same OS sandbox as `bash` by default;
  // set `hookSandbox: false` to explicitly opt out.
  if (host.config.hookSandbox !== false) {
    host.hooks.setCommandSandbox(host.sandbox);
  }
  // Wire hook trust (hash-based review for command hooks, ).
  host.hooks.setTrustFile(projectStatePath(host.cwd, "hook_trust.json"));
  host.hooks.onWarning = (message) => {
    const ev: Event = { type: "error", message, recoverable: true };
    host.events.push(ev);
    void host.persistEvent(ev);
    host.notify(ev);
  };
  host.hooks.onExecution = (execution) => {
    host.events.push(execution);
    void host.persistEvent(execution).catch(() => undefined);
    host.notify(execution);
  };
}
