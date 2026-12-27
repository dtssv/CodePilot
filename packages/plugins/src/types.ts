/** Narrow structural shape of the core runtime registry as plugins consume it:
 * ownership bookkeeping + registration. The core `RuntimeRegistry` class
 * satisfies this structurally; plugins never construct or resolve through it. */
export type { PluginTrustGate } from "@codepilot/contracts/pluginTrust.js";

import type { PluginTrustGate } from "@codepilot/contracts/pluginTrust.js";
export interface PluginRuntimeRegistry {
  has(name: string): boolean;
  register(factory: import("@codepilot/kernel/runtimeContract.js").RuntimeFactory): void;
}

import type { ProviderName } from "@codepilot/contracts/provider.js";
import type { PluginTrustStore } from "./pluginsTrust.js";

/** The subset of PluginTrustStore mergePluginConfig needs. Defined here (not
 * imported as the class) to keep the dependency one-directional. */

/**
 * SECURITY MODEL: plugin runtimes execute in a sandboxed worker process by
 * default. File writes and network follow the declared `fileWrite` and
 * `network` permissions. `isolated: false` opts back into in-host execution —
 * only for user plugins, and only when the manifest also explicitly declares
 * the `inProcessRuntime` permission. Project plugins may never opt out.
 *
 * Capabilities a plugin may declare under `permissions`.
 * `hooks`/`mcp`/`runtime`/`tools` gate the matching resource;
 * `inProcessRuntime` gates an explicit runtime.isolated:false opt-out;
 * `ui` gates pushing declarative panels to host clients (enforced at the
 * host mediation layer on every frame, since frames arrive dynamically at
 * runtime and have no static manifest surface);
 * `network`/`fileWrite`/`bash` are advisory side-effect tags.
 */
export type PluginPermission = "hooks" | "mcp" | "runtime" | "inProcessRuntime" | "tools" | "promptSections" | "ui" | "network" | "fileWrite" | "bash";

/** All recognised plugin permissions. */
/** The host's plugin API version. Integer monotonic: bump when the plugin
 * contract changes incompatibly. Version 1 is the first versioned contract —
 * the typed/validated manifest plus capability enforcement. */
export const PLUGIN_API_VERSION = 1;

export const PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  "hooks",
  "mcp",
  "runtime",
  "inProcessRuntime",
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
  baseURL?: string | undefined;
  models?: string[] | undefined;
  smallModel?: string | undefined;
  description?: string | undefined;
  requiresBaseURL?: boolean | undefined;
}

/** Plugin manifest (`plugin.json`). */
export interface PluginManifest {
  /** Canonical plugin name (lowercase, hyphens). */
  name: string;
  /** Human-readable display name. */
  displayName?: string | undefined;
  /** One-line description. */
  description: string;
  /** Version string (semver). */
  version: string;
  /** Author or maintainer. */
  author?: string | undefined;
  /** Homepage or repo URL. */
  homepage?: string | undefined;
  /** Minimum CodePilot version required. */
  minCodepilotVersion?: string | undefined;
  /** Plugin API version the plugin was written against (positive integer).
   * Discovery rejects plugins requiring a newer API than the host implements
   * ({@link PLUGIN_API_VERSION}). Absent means legacy/unversioned — allowed,
   * mirroring the permission migration semantics. */
  apiVersion?: number | undefined;
  /** Hooks to register (merged into session hooks config). Strictly validated
   * at load: unknown hook event names reject the whole plugin (fail-closed). */
  hooks?: import("@codepilot/contracts/hooks.js").HooksConfig | undefined;
  /** MCP servers to register (merged into session mcpServers config). Strictly
   * schema-validated at load. */
  mcpServers?: Record<string, import("@codepilot/contracts/config.js").McpServerConfig> | undefined;
  /**
   * Provider templates for the picker (baseURL + models + protocol; no secrets,
   * no code). Merged via {@link collectPluginProviderTemplates}; ids namespaced
   * `<plugin>/<id>`. Never runs plugin provider code.
   * Leniently validated at load: entries are `unknown` because malformed
   * templates do NOT reject the plugin (no execution surface) — per-item
   * validation and skipping is owned by collectPluginProviderTemplates. */
  providerTemplates?: unknown[] | undefined;
  /**
   * Capabilities the plugin needs. Opt-in: when present, an undeclared
   * `hooks`/`mcpServers`/`runtime` is refused at merge (fail-closed).
   * `network`/`fileWrite`/`bash`/`tools` are advisory.
   */
  permissions?: PluginPermission[] | undefined;
  /** Whether the plugin is enabled (default true). */
  enabled?: boolean | undefined;
  /**
   * Declarative contributions. `tools`: module paths (relative to the plugin
   * root) exporting ToolDef shapes. `promptSections`: sections merged into the
   * static system-prompt tier — static `text` verbatim or a `dynamicModule`
   * evaluated at assembly time; order must stay in the user zone (>= 1000).
   */
  contributes?:
    | {
        tools?: string[] | undefined;
        promptSections?:
          | Array<{
              name: string;
              order: number;
              text?: string | undefined;
              dynamicModule?: string | undefined;
              requires?: string[] | undefined;
            }>
          | undefined;
      }
    | undefined;
  /**
   * Custom agent runtime: a JS module exporting a `RuntimeFactory` (default
   * export, or named `factory`/`runtimeFactory`). String = relative module path;
   * object form adds `name`/`default`/`isolated`. Execution is isolated in a
   * sandboxed worker by default; `isolated: false` requires the explicit
   * `inProcessRuntime` permission and is refused for project plugins. The
   * registered name is `runtime.name` when set, otherwise the factory name
   * reported by the worker. The trust store gates sensitive content either way.
   */
  runtime?:
    | string
    | {
        module: string;
        name?: string | undefined;
        default?: boolean | undefined;
        isolated?: boolean | undefined;
      }
    | undefined;
  /** User-facing configuration the plugin declares: key → field schema.
   * Resolved values (user setting or declared default) are readable by the
   * plugin runtime through its toolkit; users edit them in the settings UI.
   * Part of the trust-hashed surface: the schema shapes what the plugin can
   * ask the user for. */
  userConfig?:
    | Record<
        string,
        {
          type: "string" | "number" | "boolean";
          title?: string | undefined;
          description?: string | undefined;
          default?: string | number | boolean | undefined;
          options?: string[] | undefined;
        }
      >
    | undefined;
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
  version?: string | undefined;
  author?: string | undefined;
  tags?: string[] | undefined;
}

export interface DiscoverPluginsOptions {
  /** Pre-resolved project trust — when absent, discovery self-resolves. */
  trusted?: boolean | undefined;
  /** Override the project-local plugins directory. */
  projectDir?: string | undefined;
  /** Override the user-global plugins directory. */
  userDir?: string | undefined;
  /** When true, plugins omitting `manifest.permissions` are denied gated
   * capabilities (hooks / mcp / runtime) instead of falling back to legacy
   * allow. Plugins that DO declare `permissions` are always enforced. */
  strictPermissions?: boolean | undefined;
  /** Called once per plugin directory whose manifest fails strict validation.
   * Discovery stays fail-closed (the plugin never loads); this is the
   * operator-visibility channel so a rejected plugin is never silently missing. */
  onPluginRejected?: ((info: { plugin: string; dir: string; reason: string }) => void) | undefined;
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
/** How a plugin runtime executes: sandboxed worker, explicit in-process
 * opt-out, or no runtime at all. */
export type PluginRuntimeIsolation = "isolated" | "in-process" | "none";

export interface PluginCapabilityReport {
  name: string;
  displayName?: string | undefined;
  description: string;
  version: string;
  author?: string | undefined;
  /** Content fingerprint of the plugin tree (same hash install binds to). */
  contentHash: string;
  /** Number of each directory-type resource the plugin ships. */
  resources: { skills: number; agents: number; commands: number };
  /** Lifecycle hook event names the manifest registers (e.g. "PreToolUse"). */
  hooks: string[];
  /** MCP server keys the manifest registers. */
  mcpServers: string[];
  /** True when the manifest declares a custom agent runtime. */
  hasRuntime: boolean;
  /** Runtime execution posture: isolated worker (default), explicit in-host
   * in-process opt-out, or absent ("none"). */
  runtimeIsolation: PluginRuntimeIsolation;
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
  installDir?: string | undefined;
  /** Force re-install if the plugin already exists. */
  force?: boolean | undefined;
  /** Trust store to record the plugin's sensitive-content fingerprint into at
   * install-consent time. Defaults to the shared `~/.codepilot/plugins/.trust.json`
   * store; override for tests. */
  trustStore?: PluginTrustStore | undefined;
  /**
   * Explicit user/host consent to install and record a trust fingerprint.
   * Required (`true`); callers must confirm after {@link inspectPluginSource}.
   */
  consent?: boolean | undefined;
  /** Content hash the user approved. Install refuses to switch if the staged
   * tree does not match this hash. */
  expectedHash?: string | undefined;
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
  defaultRuntime?: string | undefined;
}

export interface InitPluginRuntimesOptions extends DiscoverPluginsOptions {
  /** Registry to register into. Required: the composition layer supplies the
   * process-wide registry so this leaf never imports the agent runtime upward. */
  registry: PluginRuntimeRegistry;
  /** Runtime name already chosen by config/session options. Used to detect
   * conflicts with a plugin that declares itself the default. */
  existingRuntime?: string | undefined;
  /** Content-trust gate for runtime modules. Default: the shared
   * `~/.codepilot/plugins/.trust.json` store. */
  trust?: PluginTrustGate | undefined;
}
