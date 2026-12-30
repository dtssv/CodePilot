// Model / provider / mode / endpoint configuration surface.

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { assertVirtualModelConfig } from "@codepilot/providers/virtualModels.js";
import type { OutputStyle } from "@codepilot/system-prompt";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { setPlanFileStatus } from "@codepilot/subagent/plans.js";
import { resolveModelAlias, useProvider } from "@codepilot/config/config.js";
import { applyProviderAndModel } from "@codepilot/providers/providerCatalog.js";
import type { ReasoningEffort } from "@codepilot/providers/reasoningEffort.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string | undefined;
  volatileSuffix?: string | undefined;
} | null;

interface ConfigHostPart1 {
  disposed: boolean;
  cwd: string;
  mode: AgentMode;
  prePlanMode: AgentMode | null;
  lastPlanSlug: string | null;
  config: CodepilotConfig;
  model: string;
  activeProviderId: string | undefined;
  outputStyle: OutputStyle;
  hostSurface: "cli" | "tui" | "vscode" | "idea";
  turnOverrideModel: string | null;
  turnOverrideAllowedTools: readonly string[] | null;
  turnOverrideRuleCount: number;
  systemPromptCache: SystemPromptCache;
  toolRegistry: ToolRegistry;
  events: readonly Event[];
  usageState: import("./usageState.js").UsageState;
  compactionState: import("./compactionState.js").CompactionState;
  permissionEngine: PermissionEngine;
  /** Live hook engine — consulted by the ModelSwitch decision gate. Optional
   * so partial hosts (tests, embedders) skip the gate. */
  hooks?:
    | {
        hasHooks(event: "ModelSwitch"): boolean;
        runModelSwitch(payload: { from: string; to: string; provider?: string | undefined }): Promise<{
          action: "allow" | "block";
          reason?: string | undefined;
          warnings: string[];
        }>;
      }
    | undefined;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
}

interface ConfigHostPart2 {
  setMode(value: AgentMode): void;
  setPrePlanMode(value: AgentMode | null): void;
  setConfig(value: CodepilotConfig): void;
  setModel(value: string): void;
  setActiveProviderId(value: string | undefined): void;
  setTurnOverrideModel(value: string | null): void;
  setTurnOverrideAllowedTools(value: readonly string[] | null): void;
  setTurnOverrideRuleCount(value: number): void;
  setToolRegistry(value: ToolRegistry): void;
  setOutputStyle(value: OutputStyle): void;
  setHostSurface(value: "cli" | "tui" | "vscode" | "idea"): void;
  appendEvent(event: Event): void;
}

type ConfigHost = ConfigHostPart1 & ConfigHostPart2;

/**
 * Re-evaluate the high-risk-model gate against the active model and tell the
 * permission engine whether to ignore persisted allow rules. Idempotent; call
 * whenever the model changes so a switch to (or away from) a high-risk model
 * tightens (or relaxes) matching immediately.
 */
export function applyHighRiskModelGate(host: ConfigHost): void {
  const list = host.config.highRiskModels ?? [];
  const model = (host.model ?? "").toLowerCase();
  const highRisk = !!model && list.some((m) => model.includes(m.toLowerCase()));
  host.permissionEngine.setIgnorePersistedAllows(highRisk, {
    dropSessionAllows: host.config.highRiskDropSessionAllows,
  });
}

/**
 * Change the collaboration mode (agent / plan / chat). When the user
 * user enters `plan` mode, the previous mode is stashed in `prePlanMode`
 * so it can be restored on approval. When the agent calls `plan_done` and
 * the user approves, the session switches to `agent` mode (not back to
 * plan entry) — restore the pre-plan permission *tier*
 * but always lands in an executable mode. We mark the plan file
 * "approved" so the artifact reflects the outcome.
 */
export async function setAgentMode(host: ConfigHost, mode: AgentMode): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  if (host.mode === mode) return;
  // Stash the pre-plan mode so we can report it (and so the approval
  // handler knows we came from plan mode).
  if (mode === "plan" && host.mode !== "plan") {
    host.setPrePlanMode(host.mode);
  }
  // If we're leaving plan mode (the plan_done approval path), mark the
  // plan file approved regardless of whether we land in agent or restore
  // chat — the user accepted the plan either way.
  if (host.mode === "plan" && mode !== "plan" && host.lastPlanSlug) {
    await setPlanFileStatus(host.cwd, host.lastPlanSlug, "approved", {
      plansDirectory: host.config.plansDirectory,
    }).catch(() => undefined);
  }
  host.setMode(mode);
  await host.rebuildSystemPrompt();
  const ev: Event = { type: "mode", mode };
  host.appendEvent(ev);
  await host.persistEvent(ev);
  host.notify(ev);
}

/** Returns the current collaboration mode (default "agent"). */
export function getAgentMode(host: ConfigHost): AgentMode {
  return host.mode;
}

/** Returns the current output style (default "concise"). */
export function getOutputStyle(host: ConfigHost): OutputStyle {
  return host.outputStyle;
}

/** Returns the active model (factoring in any turn-scoped override). */
export function getModel(host: ConfigHost): string {
  return host.turnOverrideModel ?? host.model;
}

/** Active named provider preset id (undefined when using flat config only). */
export function getProviderId(host: ConfigHost): string | undefined {
  return host.activeProviderId;
}

/** Snapshot of the runtime config (provider / baseURL / keys / models). */
export function getConfig(host: ConfigHost): CodepilotConfig {
  return { ...host.config, model: host.model };
}

/** Read-only view of the system prompt the session currently sends (built
 * on init and after each prompt). Null until first built. Useful for hosts
 * that surface the active prompt and for tests. */
export function getSystemPrompt(host: ConfigHost): {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
} | null {
  return host.systemPromptCache;
}

/**
 * Merge named provider presets into the live session config (e.g. after the
 * user saves providers in Settings while a session is already open).
 */
export function mergeProviders(host: ConfigHost, providers: Record<string, import("@codepilot/config/config.js").ProviderPreset>): void {
  const cur = (host.config as import("@codepilot/config/config.js").ResolvedCodepilotConfig).providers ?? {};
  host.setConfig({
    ...host.config,
    providers: { ...cur, ...providers },
  } as CodepilotConfig);
}

/**
 * Persistently switch the session model (optionally across providers).
 * When `providerId` is set, applies that preset first via `useProvider`.
 * Emits a `{ type: "model" }` event for UI clients.
 */
export async function setModel(host: ConfigHost, model: string, providerId?: string): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  if (!model) return;
  if (providerId) {
    await setEndpoint(host, { model, providerId });
    return;
  }
  // A virtual selection must resolve before it reaches the wire — validate
  // here so a typo fails the switch instead of the next provider request.
  assertVirtualModelConfig({ model, virtualModels: host.config.virtualModels });
  const resolved = resolveModelAlias({ ...host.config, model }) ?? model;
  if (resolved === host.model && !providerId) return;
  // ModelSwitch decision gate: user-configured policy hooks may refuse the
  // switch (org model allow-lists, cost control). Fires once per real switch
  // attempt — after validation so typos never reach hooks, before any
  // mutation so a block leaves the session untouched — and covers the
  // provider-switch path too, since either way the wire target changes.
  if (host.hooks?.hasHooks("ModelSwitch")) {
    const gate = await host.hooks.runModelSwitch({
      from: host.model,
      to: resolved,
      provider: providerId ?? host.activeProviderId,
    });
    if (gate.action === "block") {
      throw new Error(`model switch to "${resolved}" refused by ModelSwitch hook: ${gate.reason ?? "blocked"}`);
    }
  }
  // Apply per-model capabilities (contextWindow, maxOutputTokens) from the
  // provider's `modelCapabilities`, not just the model name — otherwise a
  // model-only switch keeps a stale window. `applyProviderAndModel` is a
  // no-op when no caps are configured.
  const applied = applyProviderAndModel(host.config, host.activeProviderId, resolved);
  host.setModel(applied.model);
  host.setConfig(applied.config);
  if (applied.providerId) host.setActiveProviderId(applied.providerId);
  host.compactionState.setNativeWindow(null);
  // A different model re-bills the whole prompt under its own tokeniser, so
  // the previous measurement no longer anchors the estimate.
  host.usageState.resetMeasurement();
  applyHighRiskModelGate(host);
  await host.rebuildSystemPrompt();
  await emitModelEvent(host);
}

/**
 * Set reasoning / extended-thinking effort for subsequent turns.
 * Pass `undefined` (or call with no effort) to turn thinking off.
 * Clears any explicit `thinkingBudget` so effort mapping takes effect.
 */
export function setReasoningEffort(host: ConfigHost, effort: ReasoningEffort | undefined): void {
  if (host.disposed) throw new Error("session disposed");
  host.setConfig({
    ...host.config,
    reasoningEffort: effort,
    thinkingBudget: undefined,
  });
}

export function getReasoningEffort(host: ConfigHost): ReasoningEffort | undefined {
  return host.config.reasoningEffort;
}

/**
 * Switch to a named provider preset from `config.providers`. Optionally
 * override the model (defaults to the preset's `model`).
 */
export async function setProvider(host: ConfigHost, providerId: string, model?: string): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  const applied = useProvider(host.config, providerId);
  const nextModel = model ?? applied.model ?? host.model;
  await setEndpoint(host, { model: nextModel, providerId });
}

/**
 * Switch provider + model in one step (cross-vendor picker).
 */
export async function setEndpoint(
  host: ConfigHost,
  opts: {
    model: string;
    providerId?: string | undefined;
  },
): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  const { config, providerId, model } = applyProviderAndModel(host.config, opts.providerId, opts.model);
  host.setConfig(config);
  host.setModel(model);
  host.setActiveProviderId(providerId);
  host.compactionState.setNativeWindow(null);
  // The endpoint/model changed → the prior provider measurement no longer
  // anchors the estimate.
  host.usageState.resetMeasurement();
  applyHighRiskModelGate(host);
  await host.rebuildSystemPrompt();
  await emitModelEvent(host);
}

async function emitModelEvent(host: ConfigHost): Promise<void> {
  const ev: Event = {
    type: "model",
    model: host.model,
    providerId: host.activeProviderId,
  };
  host.appendEvent(ev);
  await host.persistEvent(ev);
  host.notify(ev);
}

/**
 * Set turn-scoped overrides. The
 * `model` override (use `"inherit"` to keep the session model) and the
 * `allowedTools` permission grant apply to the NEXT `prompt` only and
 * are cleared in that prompt's finally block — so the session resumes
 * its normal model + permission posture on the user's next message.
 *
 * Calling this while a prompt is running is a no-op (the overrides would
 * be cleared by the in-flight prompt's finally before they take effect);
 * hosts should call it immediately before `prompt`.
 *
 * `allowedTools` entries are tool names (e.g. `["bash", "read_file"]`).
 * Each becomes an "allow" session rule for the next turn.
 */
export function setTurnOverrides(
  host: ConfigHost,
  opts: {
    model?: string | undefined;
    allowedTools?: string[] | undefined;
  } = {},
): void {
  if (host.disposed) throw new Error("session disposed");
  // Clear any stale overrides first so we don't double-push rules.
  clearTurnOverrides(host);
  if (opts.model && opts.model !== "inherit") {
    host.setTurnOverrideModel(opts.model);
  }
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    host.setTurnOverrideAllowedTools(opts.allowedTools.slice());
    host.setTurnOverrideRuleCount(opts.allowedTools.length);
    for (const toolName of opts.allowedTools) {
      host.permissionEngine.addSessionRule(toolName, "allow");
    }
  }
}

/** Clear any active turn-scoped overrides (model + permission grants). */
export function clearTurnOverrides(host: ConfigHost): void {
  host.setTurnOverrideModel(null);
  if (host.turnOverrideAllowedTools) {
    // Pop exactly the N "allow" rules we pushed (LIFO), leaving any
    // "always"-decision rules intact.
    host.permissionEngine.removeLastSessionRules("allow", host.turnOverrideRuleCount);
    host.setTurnOverrideAllowedTools(null);
    host.setTurnOverrideRuleCount(0);
  }
}

/** Returns the currently-active turn-scoped overrides (for UI display). */
export function getTurnOverrides(host: ConfigHost): {
  model: string | null;
  allowedTools: string[] | null;
} {
  return {
    model: host.turnOverrideModel,
    allowedTools: host.turnOverrideAllowedTools ? [...host.turnOverrideAllowedTools] : null,
  };
}

/**
 * Restrict the session's tool registry to only the named tools. Tools
 * not in the list are removed from the registry, so the model never
 * sees them and the agent loop cannot invoke them. This is a persistent
 * session-level filter (unlike turn-scoped overrides).
 *
 * Used by headless/print mode (`--allowed-tools`) to restrict the agent
 * to a subset of tools for CI/scripting safety.
 */
/** Names of the tools currently available to the model (after any
 * `filterToolRegistry`). Introspection for clients and tests. */
export function getToolNames(host: ConfigHost): string[] {
  return host.toolRegistry.all().map((t) => t.name);
}

export function filterToolRegistry(host: ConfigHost, allowedTools: string[]): void {
  const allowed = new Set(allowedTools);
  const allTools = host.toolRegistry.all();
  host.setToolRegistry(new ToolRegistry());
  for (const t of allTools) {
    if (allowed.has(t.name)) {
      host.toolRegistry.register(t);
    }
  }
  // Rebuild the system prompt so the advertised tool list matches.
  void host.rebuildSystemPrompt();
}

/**
 * Switch the output style. Rebuilds the system prompt so the new style's
 * guidance reaches the model on the next turn. Does NOT emit an event —
 * output style is a presentation knob, not a behavioral mode.
 */
export async function setOutputStyle(host: ConfigHost, style: OutputStyle): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  if (host.outputStyle === style) return;
  host.setOutputStyle(style);
  // Output-style guidance rides the volatile Collaboration Modes block.
  await host.rebuildSystemPrompt({ scope: "volatile" });
}

/** Returns the host surface (default "cli"). */
export function getHostSurface(host: ConfigHost): "cli" | "tui" | "vscode" | "idea" {
  return host.hostSurface;
}

/**
 * Update the host surface. Call this when the session is attached to a
 * different frontend (e.g. a CLI session moved into the VSCode panel).
 * Rebuilds the prompt so platform-aware advice updates.
 */
export async function setHostSurface(host: ConfigHost, surface: "cli" | "tui" | "vscode" | "idea"): Promise<void> {
  if (host.disposed) throw new Error("session disposed");
  if (host.hostSurface === surface) return;
  host.setHostSurface(surface);
  await host.rebuildSystemPrompt();
}
