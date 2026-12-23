// Runtime, permission, and undo-stack assembly for a Session.

import { existsSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import type { AgentFactory } from "@codepilot/agentloop/agent.js";
import { type AgentRuntime, type PluginContextTransform, type PluginEventSink, type PluginToolDef, runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { PluginUiHost } from "@codepilot/plugins/uiHost.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import {
  createPromptPermissionClassifier,
  ESCALATION_CLASSIFIER_POLICY,
  type PermissionClassifier,
} from "@codepilot/permissions/permissionClassifier.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { setDisplayEnrichmentDeps } from "@codepilot/permissions/enrichForDisplay.js";
import { pathsFromApplyPatch } from "@codepilot/tools/apply_patch_parse.js";
import { applyEditsOnOriginal } from "@codepilot/tools/edit_file.js";
import { attachJobCommandForDisplay } from "@codepilot/tools/bashJobs.js";
import { stripUtf8Bom } from "@codepilot/tools/utf8Bom.js";
import { previewTextDiff } from "@codepilot/tools/previewDiff.js";
import { resolveSandbox } from "@codepilot/sandbox/policy.js";
import { detectSandboxBackend } from "@codepilot/sandbox/sandbox.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { applyHighRiskModelGate } from "./session-config.js";
import { registerPluginTool as registerPluginToolImpl } from "@codepilot/plugins/sessionBind.js";
import { createRegistrationSet } from "@codepilot/contracts/registration.js";
import { prepareCall } from "./session-utils.js";
import { undeclaredFailClosedHooks } from "@codepilot/hooks/failClosedAudit.js";
import { redactSecrets, type RedactionPattern } from "@codepilot/trust/redact.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

export interface UndoEntry {
  baselineId: string;
  afterId: string;
  label?: string;
  baseTree?: string;
  afterTree?: string;
}

export interface AssemblyHost {
  providerOverride?: import("@codepilot/contracts/chatProvider.js").ChatProvider;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  toolRegistry: ToolRegistry;
  artifacts: ArtifactStore;
  permissionEngine: PermissionEngine;
  redactPatterns: readonly RedactionPattern[];
  sandboxResolution: ResolvedSandbox;
  hooks: HookEngine;
  deliveryRoots: string[];
  events: Event[];
  autoAcceptModeSuggestions: boolean;
  fileObservations: import("@codepilot/workspace/fsObservation.js").FileObservationStore;
  compactedDroppedPaths: Set<string>;
  permissionRuleScopes?: import("@codepilot/contracts/session.js").SessionOptions["permissionRuleScopes"];
  unlockPendingPermissions(): void;
  persistEvent(ev: Event): Promise<void>;
  notify(ev: Event): void;
  persisted: Event[];
  runtime: AgentRuntime | null;
  runtimeName: string | undefined;
  agentFactory: AgentFactory;
  permissionClassifier: PermissionClassifier | undefined;
  escalationClassifier: PermissionClassifier | undefined;
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];
  pluginRuntimeOwners?: Record<string, string>;
  /** Live era's registration set — replaced per resolution, revoked on unwire. */
  pluginToolRegistrations?: import("@codepilot/contracts/registration.js").RegistrationSet;
  setPluginContextTransform(transform: never): void;
  registerPluginEventSink(sink: never): void;
  pluginUiAllowed?: Record<string, boolean>;
  pluginUiHost?: import("@codepilot/plugins/uiHost.js").PluginUiHost;
}

/** The session's plugin-UI mediation host, constructed on first use. Frame
 * lifecycle facts fan out through `notify` only — transient by design, never
 * persisted: a reload re-derives panels from the plugin rather than replaying
 * pixels. Refusals are the opposite: they are security audit facts, so they
 * persist as extension_audit rows through the durable channel. */
export function getPluginUiHost(
  host: AssemblyHost,
): import("@codepilot/plugins/uiHost.js").PluginUiHost {
  if (host.pluginUiHost) return host.pluginUiHost;
  const uiHost = new PluginUiHost({
    allowsUi: (plugin) => host.pluginUiAllowed?.[plugin] === true,
    emit: (ev) => host.notify(ev as never),
    audit: (row) => {
      const ev = { type: "extension_audit", extension: "plugin", ...row } as never;
      host.events.push(ev as never);
      void host.persistEvent(ev as never).catch(() => undefined);
      host.notify(ev as never);
    },
  });
  host.pluginUiHost = uiHost;
  return uiHost;
}

/** Build the tool registrar for ONE runtime resolution. The owning plugin is
 * captured when the factory is resolved, not re-read when the tool registration
 * later executes: a plugin may stash its toolkit and register from asynchronous
 * runtime code, and identity must still mean the factory that received that
 * toolkit — never whichever runtime happens to be active then.
 *
 * Era scoping: the registrar admits every registration's handle into the
 * resolution's RegistrationSet, so teardown disposes exactly what this era
 * wired — including late asynchronous registrations. Once the set is revoked
 * (the era ended), the same stashed toolkit refuses with a warning: a tool
 * owned by no live runtime must never enter the registry. */
function pluginToolRegistrar(
  host: AssemblyHost,
  pluginName: string | undefined,
  registrations: import("@codepilot/contracts/registration.js").RegistrationSet,
): (def: PluginToolDef) => void {
  return (def) => {
    if (registrations.revoked) {
      const name = typeof def?.name === "string" ? def.name : "?";
      process.stderr.write(
        `[session] plugin tool "${name}" ignored — its runtime era was torn down (stale toolkit)\n`,
      );
      return;
    }
    const handle = registerPluginToolImpl(
      host as AssemblyHost & import("@codepilot/plugins/sessionBind.js").PluginHost,
      def,
      pluginName ? { pluginName } : {},
    );
    // A refused registration (invalid/duplicate) yields no handle — nothing
    // to track. registerPluginToolImpl already warned in that case.
    if (handle) registrations.add(handle);
  };
}

function runtimeResolveSurface(host: AssemblyHost, runtimeName: string | undefined) {
  const owner = host.pluginRuntimeOwners?.[runtimeName ?? "default"];
  // One set per resolution: the era boundary. Rebind/revoke of the previous
  // era never touches admissions made under this one.
  const registrations = createRegistrationSet();
  host.pluginToolRegistrations = registrations;
  return {
    cwd: host.cwd,
    agentFactory: host.agentFactory,
    registerTool: pluginToolRegistrar(host, owner, registrations),
    setContextTransform: (transform: PluginContextTransform) => host.setPluginContextTransform(transform as never),
    registerEventSink: (sink: PluginEventSink) => host.registerPluginEventSink(sink as never),
    redactToolOutput: (text: string) => redactSecrets(text, host.redactPatterns),
    pluginUiBridge: {
      render: (plugin: string, frame: unknown, sink: (panelId: string, event: unknown) => void) =>
        getPluginUiHost(host).render(plugin, frame, sink),
      update: (plugin: string, panelId: string, root: unknown) =>
        getPluginUiHost(host).update(plugin, panelId, root),
      unrender: (plugin: string, panelId: string) => getPluginUiHost(host).unrender(plugin, panelId),
      detach: (plugin: string) => getPluginUiHost(host).detach(plugin),
    },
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
      const provider = host.providerOverride ?? prepareCall(host.config, "small").adapter;
      // Review model tiering: high-blast-radius tools (configured by name)
      // escalate to the session's main model — a weak reviewer's miss on a
      // destructive bash/write adjudication costs more than the tokens.
      const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
      const useMain =
        host.config.permissionAuto?.reviewModel === "main" ||
        (toolName !== undefined &&
          (host.config.permissionAuto?.mainModelTools ?? []).includes(toolName));
      const model = useMain
        ? host.model
        : host.config.smallModel ?? provider.smallModel ?? host.model;
      const body =
        `${policy}\n\n` +
        `Respond with a single JSON object only.\n\n` +
        // The transcript evidence is budgeted at build time (~6k tokens); the
        // slice is only a backstop against a misconfigured evidence builder —
        // sizing it under the budget would silently amputate the evidence the
        // verdict is supposed to be based on.
        `Call:\n${JSON.stringify(payload).slice(0, 48_000)}`;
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

/** Escalation-policy twin of the permission classifier: same small-model
 * wiring, but prompted to adjudicate jail-widening retries (the failure-driven
 * sandbox escalation loop in bash). Memoized on the host like its sibling. */
export function getEscalationClassifier(host: AssemblyHost): PermissionClassifier {
  if (host.escalationClassifier) return host.escalationClassifier;
  host.escalationClassifier = createPromptPermissionClassifier(
    async (policy, payload, signal) => {
      const provider = host.providerOverride ?? prepareCall(host.config, "small").adapter;
      const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
      const useMain =
        host.config.permissionAuto?.reviewModel === "main" ||
        (toolName !== undefined &&
          (host.config.permissionAuto?.mainModelTools ?? []).includes(toolName));
      const model = useMain
        ? host.model
        : host.config.smallModel ?? provider.smallModel ?? host.model;
      const body =
        `${policy}\n\n` +
        `Respond with a single JSON object only.\n\n` +
        `Call:\n${JSON.stringify(payload).slice(0, 48_000)}`;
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
    ESCALATION_CLASSIFIER_POLICY,
  );
  return host.escalationClassifier;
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
  const applyBoundary = (
    action: "push" | "undo" | "redo",
    entry: UndoEntry,
  ): void => {
    if (action === "push") {
      undo.push(entry);
      redo.length = 0;
    } else if (action === "undo") {
      if (undo.length > 0) undo.pop();
      redo.push(entry);
    } else {
      if (redo.length > 0) redo.pop();
      undo.push(entry);
    }
  };
  const entryFrom = (e: {
    baselineId: string;
    afterId: string;
    label: string;
    baseTree?: string;
    afterTree?: string;
  }): UndoEntry => ({
    baselineId: e.baselineId,
    afterId: e.afterId,
    label: e.label,
    ...(e.baseTree && e.afterTree ? { baseTree: e.baseTree, afterTree: e.afterTree } : {}),
  });
  for (const e of host.persisted) {
    if (e.type === "undo_boundary") {
      applyBoundary(e.action, entryFrom(e));
    } else if (e.type === "rewind" && e.undoTrail) {
      for (const item of e.undoTrail) applyBoundary(item.action, entryFrom(item));
    }
  }
  // Drop entries whose snapshots are gone (both ids must be restorable).
  host.undoStack = undo.filter((e) => snapshotExists(e.baselineId) && snapshotExists(e.afterId));
  host.redoStack = redo.filter((e) => snapshotExists(e.baselineId) && snapshotExists(e.afterId));
}

/** Constructor phase: the tool registry + content-addressed artifact store.
 * Ordering against the permission and hook phases is set by the
 * constructor's call sequence. */
export function constructSessionTooling(host: AssemblyHost): void {
  host.toolRegistry = new ToolRegistry();
  host.artifacts = new ArtifactStore(projectStatePath(host.cwd, "artifacts"));
}

/** Constructor phase: permission engine construction, sandbox resolution, and
 * the wiring between them. Verbatim move — including the ordering guarantee
 * that the engine exists before the sandbox policy is attached, and the
 * high-risk model gate runs last over the fully wired engine. */
export function wireSessionPermissions(host: AssemblyHost): void {
  // Tool-owned display enrichment for approval cards: injected here at the
  // composition root so permissions never imports tool modules (direction is
  // strictly tools -> permissions).
  setDisplayEnrichmentDeps({
    pathsFromApplyPatch,
    applyEditsOnOriginal,
    attachJobCommandForDisplay,
    stripUtf8Bom,
    previewTextDiff,
  });
  host.permissionEngine = new PermissionEngine({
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
  }, {
    ruleScopes: host.permissionRuleScopes?.map((l) => ({
      scope: l.scope,
      rules: {
        allow: [...(l.rules.allow ?? [])],
        ask: [...(l.rules.ask ?? [])],
        deny: [...(l.rules.deny ?? [])],
      },
    })),
  });
  host.permissionEngine.setAutoAcceptModeSuggestions(host.autoAcceptModeSuggestions);
  host.sandboxResolution = resolveSandbox(host.config.sandbox, host.cwd);
  // Determine whether an OS sandbox backend actually enforces the policy.
  // When the mode is active but no backend exists, bash is NOT truly jailed
  // (it runs unsandboxed or is refused) — so the permission engine must not
  // treat it as sandbox-confined.
  const osEnforced =
    host.sandboxResolution.mode !== "off" && detectSandboxBackend() !== "none";
  // Auto-allow sandbox-confined actions (writable-root writes, ordinary bash)
  // since the OS jail already contains them; wire policy so out-of-root writes
  // can prompt to expand writablePaths. Bash auto-allow needs OS enforcement
  // (osEnforced flag in PermissionEngine).
  host.permissionEngine.setSandbox(host.sandboxResolution, host.cwd);
  host.permissionEngine.setUnreadWriteProbe((p) => {
    const abs = pathResolve(host.cwd, p);
    if (!existsSync(abs)) return false;
    if (host.compactedDroppedPaths.has(abs)) return "evicted";
    return !host.fileObservations.has(abs) ? "unobserved" : false;
  });
  // Seed the engine's view of the in-boundary working set: delivery roots and
  // any configured extra working directories (the boundary policy itself is
  // read from config in the engine constructor).
  host.permissionEngine.setDeliveryRoots(host.deliveryRoots);
  for (const d of host.config.permissions?.additionalWorkingDirectories ?? []) {
    host.permissionEngine.addWorkingDirectory(d);
  }
  // Pending-batch unlock: when an always grant (or CRUD hot-load) adds a
  // session rule, re-preflight the other in-flight permission prompts.
  host.permissionEngine.setOnRuleAdded(() => host.unlockPendingPermissions());
  // High-risk model gate: a risky active model ignores persisted allow rules.
  applyHighRiskModelGate(host as never);
}

/** Constructor phase: hook engine construction + the event bridges that push
 * hook warnings/executions into the session event stream. */
export function wireSessionHooks(host: AssemblyHost): void {
  host.hooks = new HookEngine(host.config.hooks, host.cwd);
  {
    // Migration notice: decision-gate hooks without explicit `failClosed`
    // declarations now FAIL CLOSED unless failPolicy covers the event.
    const undeclared = undeclaredFailClosedHooks(host.config.hooks);
    if (undeclared.length > 0) {
      const names = undeclared.map((u) => `${u.event}${u.matcher ? `(${u.matcher})` : ""}`).join(", ");
      process.stderr.write(
        `[hooks] ${undeclared.length} decision-gate hook(s) have no explicit failClosed declaration and now fail CLOSED (blocking on error): ${names} — ` +
          `declare failClosed: false or hooks.failPolicy { <event>: "open" } to restore lenient behavior\n`,
      );
    }
  }
  // Run command hooks under the same OS sandbox as `bash` by default;
  // set `hookSandbox: false` to explicitly opt out.
  if (host.config.hookSandbox !== false) {
    host.hooks.setCommandSandbox(host.sandboxResolution);
  }
  // Wire hook trust (hash-based review for command hooks, ).
  host.hooks.setTrustFile(projectStatePath(host.cwd, "hook_trust.json"));
  host.hooks.onWarning = (message) => {
    const ev: Event = withRecoveryHint({ type: "error", message, recoverable: true });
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
