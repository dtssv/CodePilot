
/** Narrow structural shape of the core runtime registry as plugins consume it:
 * ownership bookkeeping + registration. The core `RuntimeRegistry` class
 * satisfies this structurally; plugins never construct or resolve through it. */
export type { PluginTrustGate } from "@codepilot/contracts/pluginTrust.js";
import type { PluginTrustGate } from "@codepilot/contracts/pluginTrust.js";
export interface PluginRuntimeRegistry {
  has(name: string): boolean;
  register(factory: import("@codepilot/agentkernel/runtimeContract.js").RuntimeFactory): void;
}

import type { ProviderName } from "@codepilot/contracts/provider.js";
import type { PluginTrustStore } from "./plugins-trust.js";

/** The subset of PluginTrustStore mergePluginConfig needs. Defined here (not
 * imported as the class) to keep the dependency one-directional. */

/**
 * SECURITY MODEL: the permission list is a consent and audit surface, not a
 * confinement mechanism. A runtime loaded in-host has full host privileges;
 * the default isolated runtime moves execution into a worker process but is
 * still not an OS sandbox. Treat plugin installation itself as the trust
 * decision.
 *
 * Capabilities a plugin may declare under `permissions`.
 * `hooks`/`mcp`/`runtime`/`tools` gate the matching resource;
 * `ui` gates pushing declarative panels to host clients (enforced at the
 * host mediation layer on every frame, since frames arrive dynamically at
 * runtime and have no static manifest surface);
 * `network`/`fileWrite`/`bash` are advisory side-effect tags.
 */
export type PluginPermission =
  | "hooks"
  | "mcp"
  | "runtime"
  | "tools"
  | "promptSections"
  | "ui"
  | "network"
  | "fileWrite"
  | "bash";

/** All recognised plugin permissions. */
/** The host's plugin API version. Integer monotonic: bump when the plugin
 * contract changes incompatibly. Version 1 is the first versioned contract —
 * the typed/validated manifest plus capability enforcement. */
export const PLUGIN_API_VERSION = 1;

export const PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  "hooks",
  "mcp",
  "runtime",
  "tools",
  "promptSections",
  "ui",
  "network",
  "fileWrite",
  "bash",
];

/**
 * A provider template a plugin may contribute (`plugin.json` `providerTemplates`).
 * Plain-data (baseURL + models + protocol), no provider code.
 */
export interface PluginProviderTemplate {
 /** Stable id; namespaced to the plugin on merge to avoid clashes. */
  id: string;
  displayName: string;
 /** Which built-in protocol adapter to use. Must be a supported provider
  * name; a template naming an unknown provider is skipped on collect. */
  provider: ProviderName;
  baseURL?: string;
  models?: string[];
  smallModel?: string;
  description?: string;
  requiresBaseURL?: boolean;
}

/** Plugin manifest (`plugin.json`). */
export interface PluginManifest {
 /** Canonical plugin name (lowercase, hyphens). */
  name: string;
 /** Human-readable display name. */
  displayName?: string;
 /** One-line description. */
  description: string;
 /** Version string (semver). */
  version: string;
 /** Author or maintainer. */
  author?: string;
 /** Homepage or repo URL. */
  homepage?: string;
 /** Minimum CodePilot version required. */
  minCodepilotVersion?: string;
  /** Plugin API version the plugin was written against (positive integer).
   * Discovery rejects plugins requiring a newer API than the host implements
   * ({@link PLUGIN_API_VERSION}). Absent means legacy/unversioned — allowed,
   * mirroring the permission migration semantics. */
  apiVersion?: number;
 /** Hooks to register (merged into session hooks config). Strictly validated
  * at load: unknown hook event names reject the whole plugin (fail-closed). */
  hooks?: import("@codepilot/contracts/hooks.js").HooksConfig;
 /** MCP servers to register (merged into session mcpServers config). Strictly
  * schema-validated at load. */
  mcpServers?: Record<string, import("@codepilot/contracts/config.js").McpServerConfig>;
 /**
  * Provider templates for the picker (baseURL + models + protocol; no secrets,
  * no code). Merged via {@link collectPluginProviderTemplates}; ids namespaced
  * `<plugin>/<id>`. Never runs plugin provider code.
  * Leniently validated at load: entries are `unknown` because malformed
  * templates do NOT reject the plugin (no execution surface) — per-item
  * validation and skipping is owned by collectPluginProviderTemplates. */
  providerTemplates?: unknown[];
 /**
  * Capabilities the plugin needs. Opt-in: when present, an undeclared
  * `hooks`/`mcpServers`/`runtime` is refused at merge (fail-closed).
  * `network`/`fileWrite`/`bash`/`tools` are advisory.
  */
  permissions?: PluginPermission[];
 /** Whether the plugin is enabled (default true). */
  enabled?: boolean;
 /**
  * Declarative contributions. `tools`: module paths (relative to the plugin
  * root) exporting ToolDef shapes. `promptSections`: sections merged into the
  * static system-prompt tier — static `text` verbatim or a `dynamicModule`
  * evaluated at assembly time; order must stay in the user zone (>= 1000).
  */
  contributes?: {
    tools?: string[];
    promptSections?: Array<{
      name: string;
      order: number;
      text?: string;
      dynamicModule?: string;
      requires?: string[];
    }>;
  };
 /**
  * Custom agent runtime: a JS module exporting a `RuntimeFactory` (default
  * export, or named `factory`/`runtimeFactory`). String = relative module path;
  * object form adds `name`/`default`/`isolated`. Execution is in-host unless
  * `isolated:true` — worker isolation is opt-in and additionally requires
  * `name`, because the factory's declared name is unknowable without executing
  * the module. The trust store gates sensitive content either way.
  */
  runtime?: string | { module: string; name?: string; default?: boolean; isolated?: boolean };
 /** User-facing configuration the plugin declares: key → field schema.
  * Resolved values (user setting or declared default) are readable by the
  * plugin runtime through its toolkit; users edit them in the settings UI.
  * Part of the trust-hashed surface: the schema shapes what the plugin can
  * ask the user for. */
  userConfig?: Record<string, {
    type: "string" | "number" | "boolean";
    title?: string;
    description?: string;
    default?: string | number | boolean;
    options?: string[];
  }>;
}

/** A discovered plugin with its manifest and filesystem path. */
export interface Plugin {
  manifest: PluginManifest;
 /** Absolute path to the plugin directory. */
  path: string;
 /** Which source the plugin came from. */
  source: "project" | "user";
 /** Subdirectory paths for each resource type (may not exist on disk). */
  paths: {
    skills: string;
    agents: string;
    commands: string;
  };
}

/** A marketplace index entry. */
export interface MarketplaceEntry {
  name: string;
  description: string;
 /** Git URL or local path to install from. */
  source: string;
  version?: string;
  author?: string;
  tags?: string[];
}

export interface DiscoverPluginsOptions {
 /** Pre-resolved project trust — when absent, discovery self-resolves. */
  trusted?: boolean;
 /** Override the project-local plugins directory. */
  projectDir?: string;
 /** Override the user-global plugins directory. */
  userDir?: string;
 /** When true, plugins omitting `manifest.permissions` are denied gated
  * capabilities (hooks / mcp / runtime) instead of falling back to legacy
  * allow. Plugins that DO declare `permissions` are always enforced. */
  strictPermissions?: boolean;
 /** Called once per plugin directory whose manifest fails strict validation.
   * Discovery stays fail-closed (the plugin never loads); this is the
   * operator-visibility channel so a rejected plugin is never silently missing. */
  onPluginRejected?: (info: { plugin: string; dir: string; reason: string }) => void;
}

/** A plugin's declared vs. actually-used capabilities. */
export interface PluginPermissionReport {
  name: string;
 /** Permissions the manifest declares (empty when the field is absent). */
  declared: PluginPermission[];
 /** True when the manifest opts into enforcement (has a `permissions` field). */
  enforced: boolean;
 /** Gated capabilities the plugin ships (hooks / mcp / runtime). */
  used: PluginPermission[];
 /** Gated capabilities used but NOT declared — refused when `enforced`. */
  violations: PluginPermission[];
}

/**
 * What a plugin will contribute and its side effects, derived from the manifest
 * (+ best-effort static scan of the runtime module). Static and execution-free;
 * built before activation for consent. Tool detection is best-effort.
 */
export interface PluginCapabilityReport {
  name: string;
  displayName?: string;
  description: string;
  version: string;
  author?: string;
  /** Number of each directory-type resource the plugin ships. */
  resources: { skills: number; agents: number; commands: number };
  /** Lifecycle hook event names the manifest registers (e.g. "PreToolUse"). */
  hooks: string[];
  /** MCP server keys the manifest registers. */
  mcpServers: string[];
  /** True when the manifest declares a custom agent runtime. */
  hasRuntime: boolean;
  /** Names of model-callable tools the plugin registers, best-effort from a
   * static scan of the runtime module. Empty when none were found (which does
   * NOT prove there are none — see `toolsPartial`). */
  tools: string[];
  /** True when tool detection may be incomplete: the plugin declares the
   * `tools` permission (so it intends to register tools) but the static scan
   * could not enumerate them, or found fewer than the declaration implies.
   * A host should say "registers custom tools (names may be incomplete)". */
  toolsPartial: boolean;
  /** Advisory side-effect tags declared in `permissions`
   * (`network` / `fileWrite` / `bash`). Surfaced for consent. */
  sideEffects: PluginPermission[];
  /** True when the plugin carries NO side effects: skills-only (optionally
   * agents/commands), no hooks / mcp / runtime / tools, and no advisory
   * network/fileWrite/bash tags. A reassuring positive signal for the user. */
  sideEffectFree: boolean;
  /** One-line human summary for a confirmation prompt. */
  summary: string;
}

export interface InstallOptions {
 /** Override the install directory (default: ~/.codepilot/plugins/<name>). */
  installDir?: string;
 /** Force re-install if the plugin already exists. */
  force?: boolean;
 /** Trust store to record the plugin's sensitive-content fingerprint into at
  * install-consent time. Defaults to the shared `~/.codepilot/plugins/.trust.json`
  * store; override for tests. */
  trustStore?: PluginTrustStore;
  /**
   * Explicit user/host consent to install and record a trust fingerprint.
   * Required (`true`); callers must confirm after {@link inspectPluginSource}.
   */
  consent?: boolean;
}

export interface PluginRuntimeLoadResult {
 /** Factory names successfully registered, keyed by plugin name. */
  registered: Map<string, string>;
 /** Per-plugin load failures (plugin name → error message). */
  errors: Map<string, string>;
}

export interface PluginRuntimeInit extends PluginRuntimeLoadResult {
 /** Plugins discovered during this init (reusable for resource paths). */
  plugins: Map<string, Plugin>;
 /** Runtime name a plugin declared as the session default, if any. */
  defaultRuntime?: string;
}

export interface InitPluginRuntimesOptions extends DiscoverPluginsOptions {
 /** Registry to register into. Required: the composition layer supplies the
  * process-wide registry so this leaf never imports the agent runtime upward. */
  registry: PluginRuntimeRegistry;
 /** Runtime name already chosen by config/session options. Used to detect
 * conflicts with a plugin that declares itself the default. */
  existingRuntime?: string;
  /** Content-trust gate for runtime modules. Default: the shared
   * `~/.codepilot/plugins/.trust.json` store. */
  trust?: PluginTrustGate;
}