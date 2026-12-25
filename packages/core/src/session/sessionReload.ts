// Mid-session resource reload: re-reads file-backed configuration and
// reconciles the live session.
//
// - skills and custom agents re-discover against the fresh config (dirs and
//   disabled lists may have changed), the skill tool's store swaps
//   atomically, and the system prompt rebuilds so the model sees the new
//   surface on the next turn;
// - MCP servers reconcile by diff: added entries start, removed entries
//   stop, changed entries restart, and entries marked `disabled` stop in
//   place.
//
// Refused while a turn is busy — swapping the tool surface mid-turn would
// invalidate tool declarations the model is actively using.

import { loadConfig } from "../config/load.js";
import { discoverPlugins, mergePluginConfig, pluginResourcePaths } from "@codepilot/plugins/plugins.js";
import { allowsCapability } from "@codepilot/plugins/gating.js";
import { PluginTrustStore } from "@codepilot/plugins/plugins-trust.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { rebindPluginRuntime } from "@codepilot/plugins/runtimeRebind.js";
import { wireSessionHooks } from "./session-assembly.js";
import { wireHookResolvers } from "./session-runtime.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { createSubagentRunner } from "../subagent/subagent.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerConfigEntry } from "@codepilot/mcp/mcp-types.js";
import { discoverCustomAgents, type CustomAgent } from "@codepilot/skills/customAgents.js";
import { discoverSkills } from "@codepilot/skills/skills.js";
import { StaticSkillStore, type SkillToolHandle } from "@codepilot/tools/skill.js";
import type { Skill } from "@codepilot/skills/skills.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { syncMediaGenTools } from "./session-builtins.js";

export interface ReloadHost {
  introspection: Pick<import("./sessionDomains.js").SessionIntrospectionDomain, "getMcpManager">;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  cwd: string;
  config: CodepilotConfig;
  /** Live hook engine — swapped for a fresh-config rebuild during reload. */
  hooks: HookEngine;
  /** Runner captured at first resolver wiring; replayed onto the rebound engine. */
  hookSubagentRunner?: ReturnType<typeof createSubagentRunner>;
  discoveredSkills: Skill[];
  customAgents: Map<string, CustomAgent>;
  skillToolHandle: SkillToolHandle | null;
  pluginSkillDirs: string[];
  pluginAgentDirs: string[];
  /** Live plugin-UI capability snapshot — re-evaluated during reload because
   * an edited manifest can grant or withdraw the permission mid-session. */
  pluginUiAllowed?: Record<string, boolean>;
  rebuildSystemPrompt(): Promise<void>;
  /** Late-boot assignment targets (same structural host-cast fields the
   * lifecycle init path writes). */
  mcp: McpManager | null;
  mcpReady: Promise<McpManager | null>;
  /** Plugin runtime rebind surface. Optional so partial hosts (tests,
   * embedding callers) skip the rebind; a real Session carries all of them. */
  runtimeName?: string | undefined;
  runtime?: import("@codepilot/agentloop/runtime.js").AgentRuntime | null;
  pluginRuntimeOwners?: Record<string, string>;
  toolRegistry?: import("@codepilot/toolkernel/types.js").ToolRegistry;
  pluginContextTransform?: unknown;
  eventSink?: import("@codepilot/session-store/sink.js").BoundedSinkQueue | undefined;
  /** Construction-time plugin trust gate; reload falls back to the
   * file-backed store only when the session never carried one. */
  pluginTrust?: {
    isTrusted(name: string, currentHash: string): boolean;
    recorded?(name: string): string | null;
  };
}

export interface ReloadReport {
  skills: number;
  agents: number;
  mcpStarted: string[];
  mcpStopped: string[];
  mcpRestarted: string[];
  /** One-liner when the plugin runtime rebound, degraded, or was kept
   * in-memory through a failed reload; empty when nothing happened. */
  runtimeNote: string;
}

/** Deterministic stringify with sorted keys — cold-path semantic comparison
 * of server entries regardless of key order in handwritten JSON. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

type ReloadAuditRow = Extract<import("@codepilot/contracts/events.js").Event, { type: "extension_audit" }>;

/** Append an extension-audit row to the live transcript the same way every
 * session event lands: in-memory list, durable JSONL, live notify. Fire-and-
 * forget persist matches the surrounding reload path — a row that fails to
 * write must not fail the reload itself. */
function emitReloadAudit(host: ReloadHost, row: ReloadAuditRow): void {
  const h = host as ReloadHost & Partial<{
    events: import("@codepilot/contracts/events.js").Event[];
    persistEvent(e: import("@codepilot/contracts/events.js").Event): Promise<void>;
    notify(e: import("@codepilot/contracts/events.js").Event): void;
  }>;
  // Audit emission is best-effort by design: a host without the transcript
  // surface (partial test harnesses) or a failed write must never break the
  // reload the row is merely describing.
  try {
    h.events?.push(row);
    if (h.persistEvent) void h.persistEvent(row).catch(() => undefined);
    h.notify?.(row);
  } catch {
    /* audit never breaks the operation it describes */
  }
}

/** Reconcile the live manager to the freshly loaded server entries. Returns
 * the per-action name lists for the report. Exported for tests. */
export async function reconcileMcpServers(
  manager: McpManager,
  freshServers: Record<string, Record<string, unknown>>,
): Promise<{ started: string[]; stopped: string[]; restarted: string[] }> {
  const started: string[] = [];
  const stopped: string[] = [];
  const restarted: string[] = [];
  const liveNames = new Set(manager.liveServerNames());
  for (const [name, raw] of Object.entries(freshServers)) {
    const entry = raw as McpServerConfigEntry & { disabled?: boolean };
    const live = manager.getServerConfig(name);
    liveNames.delete(name);
    if (entry.disabled === true) {
      if (live) {
        await manager.setServerConfig(name, null);
        stopped.push(name);
      }
      continue;
    }
    if (!live) {
      await manager.setServerConfig(name, entry);
      started.push(name);
      continue;
    }
    if (stableStringify(live) !== stableStringify(entry)) {
      await manager.setServerConfig(name, entry);
      restarted.push(name);
    }
  }
  // Live servers absent from the fresh file-backed config were removed on
  // disk — stop them.
  for (const name of liveNames) {
    await manager.setServerConfig(name, null);
    stopped.push(name);
  }
  return { started, stopped, restarted };
}

export async function sessionReload(host: ReloadHost): Promise<ReloadReport> {
  const machineryReady = (host as ReloadHost & { machineryReady?: Promise<void> }).machineryReady;
  if (machineryReady) await machineryReady;
  if (host.turns.isBusy()) {
    throw new Error("wait for the current turn to finish before reloading");
  }
  const fileConfig = await loadConfig(host.cwd);
  // Plugin contributions re-resolve on every reload. Discovery, trust gating
  // and merge mirror session construction; content-hash drift fails closed
  // (the plugin drops out until re-approved). Fault-isolated: a broken plugin
  // never aborts the reload, and the session keeps its previous plugin state.
  let fresh = fileConfig;
  let runtimeNote = "";
  try {
    let trust = host.pluginTrust;
    if (!trust) {
      const store = new PluginTrustStore();
      await store.load().catch(() => {});
      trust = store;
    }
    // Default strict — see sessionFactory.
    const strictPermissions = fileConfig.pluginStrictPermissions !== false;
    const warn = (m: string): void => {
      process.stderr.write(`[reload] plugin: ${m}\n`);
    };
    const plugins = await discoverPlugins(host.cwd, {
      onPluginRejected: (r) => {
        warn(`rejected ${r.plugin}: ${r.reason}`);
        emitReloadAudit(host, {
          type: "extension_audit",
          extension: "plugin",
          kind: "schema_validation",
          subject: r.plugin,
          outcome: "rejected",
          detail: r.reason.slice(0, 300),
        });
      },
    });
    const merged = mergePluginConfig(
      fileConfig as Record<string, unknown>,
      plugins,
      warn,
      trust,
      strictPermissions,
    ) as typeof fileConfig;
    // The merge exists to contribute hooks/MCP servers — the runtime field
    // always stays whatever the file-backed config says (mirroring session
    // construction, which never lets a merged module become the runtime).
    fresh = { ...merged, runtime: fileConfig.runtime };
    const paths = pluginResourcePaths(plugins, warn, trust);
    // Empty arrays are correct when nothing contributes: the downstream
    // spread treats them as no extra dirs either way.
    host.pluginSkillDirs = paths.skills;
    host.pluginAgentDirs = paths.agents;

    // Runtime modules re-import through the same trust/capability gates as
    // session construction; edited bytes produce a fresh module (the import
    // URL keys on content), so the re-registered factory builds the NEW
    // runtime. The session's cached instance then rebinds: a clean reload
    // invalidates it so the next prompt re-resolves and rewires tools,
    // transform and sink; a failed or untrusted edit keeps the in-memory
    // instance running (it was consented when loaded); a removed plugin
    // degrades the session to the default loop.
    // The UI capability snapshot re-evaluates with discovery: an edited
    // manifest can grant or withdraw `ui`, and the mediation gate must read
    // the current truth rather than the construction-time one.
    host.pluginUiAllowed = Object.fromEntries(
      [...plugins].map(([name, p]) => [name, allowsCapability(p.manifest, "ui", strictPermissions)]),
    );
    const loaded = await loadPluginRuntimes(plugins, runtimeRegistry, trust, strictPermissions);
    for (const [plugin, message] of loaded.errors) {
      emitReloadAudit(host, {
        type: "extension_audit",
        extension: "plugin",
        kind: "failure_containment",
        subject: plugin,
        outcome: "contained",
        detail: `runtime module failed to load — ${message}`.slice(0, 300),
      });
    }
    for (const name of plugins.keys()) {
      if (loaded.errors.has(name)) continue;
      emitReloadAudit(host, {
        type: "extension_audit",
        extension: "plugin",
        kind: "registration",
        subject: name,
        outcome: "ok",
      });
    }
    if (host.toolRegistry) {
      runtimeNote = rebindPluginRuntime(
        host as Parameters<typeof rebindPluginRuntime>[0],
        {
          present: new Set(plugins.keys()),
          errors: loaded.errors,
          configuredRuntime: fileConfig.runtime,
        },
      ).note;
    }
  } catch (err) {
    process.stderr.write(
      `[reload] plugin pipeline failed — keeping previous plugin state: ${(err as Error).message}\n`,
    );
  }
  // The file-backed config layer swaps wholesale. Live session state —
  // host.model/providerId/effort, turn overrides — is tracked on the host
  // rather than inside config, so a mid-session /model switch survives the
  // reload. What does NOT rebuild here: provider instances and hook bindings
  // captured at construction. A fresh trust grant therefore brings config,
  // instructions, skills, agents and MCP servers live immediately, while a
  // project config that only re-points providers still asks for a restart.
  host.config = fresh;

  // Endpoint-gated media tools (image_gen / video_gen) re-resolve against the
  // fresh config: construction registered them once, and without this sync a
  // reload that brings (or removes) an endpoint never reaches the registry.
  // Reload is refused while busy, so the swap never lands mid-turn.
  if (host.toolRegistry) {
    syncMediaGenTools({
      config: host.config,
      toolRegistry: host.toolRegistry,
    });
  }

  // Skills + agents re-discover under the FRESH skills config — dirs and the
  // disabled list are themselves reloadable settings.
  const skillsCfg = fresh.skills;
  if (skillsCfg?.enabled === false) {
    host.discoveredSkills = [];
  } else {
    const configuredDirs = (skillsCfg?.dirs ?? []).filter(
      (d): d is string => typeof d === "string" && d.trim().length > 0,
    );
    host.discoveredSkills = await discoverSkills(host.cwd, {
      extraDirs: [...host.pluginSkillDirs, ...configuredDirs],
      ...(skillsCfg?.disabled ? { disabledNames: skillsCfg.disabled } : {}),
    }).catch(() => host.discoveredSkills);
  }
  host.skillToolHandle?.setStore(new StaticSkillStore(host.discoveredSkills));
  host.customAgents = await discoverCustomAgents(host.cwd, {
    extraDirs: host.pluginAgentDirs,
  }).catch(() => host.customAgents);
  await host.rebuildSystemPrompt();

  // MCP reconcile. No manager at startup + servers now configured → boot the
  // whole subsystem late; otherwise diff in place.
  let mcpStarted: string[] = [];
  let mcpStopped: string[] = [];
  let mcpRestarted: string[] = [];
  const freshServers = (fresh.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  let manager = host.introspection.getMcpManager();
  if (!manager && Object.keys(freshServers).length > 0) {
    const { sessionStartMcp } = await import("./session-lifecycle.js");
    manager = await sessionStartMcp(
      host as ReloadHost & import("./sessionLifecycleTypes.js").LifecycleHost,
      { ...host.config, mcpServers: freshServers } as never,
    );
    host.mcp = manager;
    host.mcpReady = Promise.resolve(manager);
    if (manager) mcpStarted = Object.keys(freshServers).filter((n) => freshServers[n]?.disabled !== true);
  } else if (manager) {
    const result = await reconcileMcpServers(manager, freshServers);
    mcpStarted = result.started;
    mcpStopped = result.stopped;
    mcpRestarted = result.restarted;
    // Lifecycle transitions are extension-point decisions too: which MCP
    // servers the session actually runs after the reload is otherwise only
    // visible as an ephemeral report string.
    for (const n of result.started) {
      emitReloadAudit(host, { type: "extension_audit", extension: "mcp", kind: "lifecycle", subject: n, outcome: "ok", detail: "server started" });
    }
    for (const n of result.stopped) {
      emitReloadAudit(host, { type: "extension_audit", extension: "mcp", kind: "lifecycle", subject: n, outcome: "degraded", detail: "server stopped" });
    }
    for (const n of result.restarted) {
      emitReloadAudit(host, { type: "extension_audit", extension: "mcp", kind: "lifecycle", subject: n, outcome: "ok", detail: "server restarted" });
    }
  }

  // Rebind the hook engine against the fresh config: construction wiring
  // (command sandbox, trust file, warning/execution bridges) replays through
  // the same assembly function, persisted hash approvals reload, and the
  // resolvers replay with the session-stable runner. Consumers look up
  // `hooks` per call, so the swap takes effect immediately.
  wireSessionHooks(host as ReloadHost & import("./session-assembly.js").AssemblyHost);
  await host.hooks.loadTrustedHashes().catch(() => undefined);
  wireHookResolvers(host as ReloadHost & import("./session-runtime.js").RuntimeHost, host.hookSubagentRunner);

  return {
    skills: host.discoveredSkills.length,
    agents: host.customAgents.size,
    mcpStarted,
    mcpStopped,
    mcpRestarted,
    runtimeNote,
  };
}
