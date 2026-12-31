import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { ProviderName } from "@codepilot/contracts/provider.js";
import { loadClaudeCompatHooks } from "@codepilot/hooks/claudeCompatHooks.js";
import {
  getLocalConfigPath,
  getManagedConfigPath,
  getRepoConfigPath,
  getUserConfigPath,
  MANAGED_LOCK_KEYS,
  samePath,
} from "@codepilot/platform/configPaths.js";
import { writeSensitiveFile } from "@codepilot/platform/sensitiveWrite.js";
import { refreshProviderCredentials } from "@codepilot/providers/providerPorts.js";
import { type ProjectTrust, type ProjectTrustPolicy, projectTrust as resolveTrust } from "@codepilot/trust/projectTrust.js";
import { decryptSecretFields, encryptSecretFields, isEncryptedSecret } from "@codepilot/trust/secretCrypto.js";
import { annotateHookProvenance, enforceManagedHooks, enforceManagedPermissions, type HookProvenanceValue, mergeOne } from "./internal.js";
import { applyConfigPatch, resolveProfile, validateConfigTolerant } from "./merge.js";
import { type IgnoredSetting, projectLayer } from "./projectLayer.js";
import type { GatewayConfig, LoggingConfig, ModelsConfig, ProvidersConfig, SkillsConfig, TelemetryConfig, UsageConfig } from "./schema.js";

export {
  resolveModelAlias,
  useProvider,
} from "@codepilot/providers/activeProvider.js";

const ENV_INTERPOLATION = /\$\{([A-Z_][A-Z0-9_]*)(?::-(.*?))?\}/g;

/** A fully-validated config produced by `loadConfigWithSources`. */
export type ResolvedCodepilotConfig = CodepilotConfig & {
  models?: ModelsConfig | undefined;
  providers?: ProvidersConfig | undefined;
  skills?: SkillsConfig | undefined;
  logging?: LoggingConfig | undefined;
  telemetry?: TelemetryConfig | undefined;
  usage?: UsageConfig | undefined;
  gateway?: GatewayConfig | undefined;
  /** Named partial configs, activated via `activeProfile`. */
  profiles?: Record<string, ResolvedCodepilotConfig> | undefined;
  /** The profile to merge on top of the base config. */
  activeProfile?: string | undefined;
};

/** One layer of the merge, kept around for `loadConfigWithSources`. */
export interface ConfigLayer {
  /** Stable id of the layer for debugging. */
  name: "defaults" | "managed" | "user" | "user-mcp" | "repo" | "mcp-json" | "local" | "env" | "caller" | "profile" | "patch";
  /** Path / env key, when the layer was sourced from a file or env var. */
  source?: string | undefined;
  /** The raw value (after interpolation, before merge with the next layer). */
  value: ResolvedCodepilotConfig;
}

interface LoadConfigResult {
  /** The fully-merged, validated, interpolated config. */
  config: ResolvedCodepilotConfig;
  /** Per-layer information, in merge order (lowest priority first). */
  sources: ConfigLayer[];
  /** Trust in effect for this load; absent when `readFiles` is false. */
  projectTrust?: ProjectTrust | undefined;
  /** Project settings that did not take effect, by file. */
  ignoredProjectSettings: { source: string; settings: IgnoredSetting[] }[];
}

// ---------------------------------------------------------------------------
// Built-in defaults
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: ResolvedCodepilotConfig = {
  permissionMode: "auto",
  agentMode: "agent",
  // `network` deliberately unset: the default ("proxy" with an empty
  // allowlist; "full" on Landlock) lives in sandbox/policy.ts
  // normalizeNetworkPolicy, and "unset" is how an explicit user "full" (the
  // compatibility switch) is told apart from the default.
  sandbox: { mode: "workspace-write", fallback: "deny" },
  hookSandbox: true,
  logging: { level: "info", console: true },
  telemetry: { enabled: false },
  usage: { enabled: false },
};

// ---------------------------------------------------------------------------
// Layered source file paths
// ---------------------------------------------------------------------------

/** Replace every `${ENV}` / `${ENV:-default}` reference with its process.env
 * value (or the default). Numbers/booleans/null are left alone; object keys are
 * not interpolated (shell-style). */
export function interpolateEnv(input: unknown): unknown {
  return walk(input, new Set<string>());
}

function walk(value: unknown, seen: Set<string>): unknown {
  if (typeof value === "string") return expandString(value, seen);
  if (Array.isArray(value)) return value.map((v) => walk(v, seen));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = walk(v, seen);
    }
    return out;
  }
  return value;
}

function expandString(input: string, seen: Set<string>): string {
  return input.replace(ENV_INTERPOLATION, (match, name: string, def?: string) => {
    const envVal = process.env[name];
    if (envVal !== undefined && envVal !== "") return envVal;
    if (def !== undefined) return def;
    // No value and no default — leave the placeholder visible so the user
    // can see what's missing rather than getting a silent empty string.
    if (seen.has(name)) return match; // break cycles
    return "";
  });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Read env vars that should be applied on top of file-based layers. */
function readEnvOverrides(): Partial<CodepilotConfig> {
  const out: Partial<CodepilotConfig> = {};
  const provider = process.env.CODEPILOT_PROVIDER;
  if (provider && (provider === "anthropic" || provider === "openai" || provider === "copilot" || provider === "gemini" || provider === "azure")) {
    out.provider = provider as ProviderName;
  }
  const model = process.env.CODEPILOT_MODEL;
  if (model && model.length > 0) out.model = model;
  const apiKey = process.env.CODEPILOT_API_KEY;
  if (apiKey && apiKey.length > 0) out.apiKey = apiKey;
  const baseURL = process.env.CODEPILOT_BASE_URL;
  if (baseURL && baseURL.length > 0) out.baseURL = baseURL;
  const azureApiVersion = process.env.CODEPILOT_AZURE_API_VERSION;
  if (azureApiVersion && azureApiVersion.length > 0) out.azureApiVersion = azureApiVersion;
  const perm = process.env.CODEPILOT_PERMISSION_MODE;
  if (perm && (perm === "ask" || perm === "auto-edit" || perm === "yolo" || perm === "auto" || perm === "dont-ask")) {
    out.permissionMode = perm;
  }
  const profile = process.env.CODEPILOT_PROFILE;
  if (profile && profile.length > 0) {
    (out as ResolvedCodepilotConfig).activeProfile = profile;
  }
  // CODEPILOT_LOG_LEVEL is read by the logger, not stored on CodepilotConfig.
  return out;
}

// ---------------------------------------------------------------------------
// Public API: layered load
// ---------------------------------------------------------------------------

/** Read `~/.codepilot/config.json` and `<cwd>/.codepilot/config.json`, merge
 * them (repo wins), apply env overrides, and validate. Missing files skipped. */
export async function loadConfig(cwd: string): Promise<CodepilotConfig> {
  const result = await loadConfigWithSources(cwd);
  return result.config;
}

/** Load the file-backed config layers in priority order: built-in defaults,
 * managed config, user config and MCP installs, then project files. */
async function loadConfigFileLayers(args: {
  readFiles: boolean;
  hasProject: boolean;
  cwd: string | undefined;
  userPath: string;
  homeDir: string | undefined;
  projectTrusted: boolean;
}): Promise<{
  sources: ConfigLayer[];
  ignoredProjectSettings: LoadConfigResult["ignoredProjectSettings"];
  managedLayer: Record<string, unknown> | undefined;
}> {
  const { readFiles, hasProject, cwd, userPath, homeDir, projectTrusted } = args;
  const sources: ConfigLayer[] = [];

  // 1) defaults — always present, lowest priority.
  sources.push({ name: "defaults", value: { ...DEFAULT_CONFIG } });

  // 1b) enterprise/MDM managed config — sits between defaults and user.
  // IT administrators use this to enforce policies users cannot override.
  const managedPath = getManagedConfigPath();
  let managedLayer: Record<string, unknown> | undefined;
  if (readFiles && existsSync(managedPath)) {
    const parsed = await readAndParse(managedPath);
    if (parsed !== undefined) {
      managedLayer = annotateHookProvenance(interpolateEnv(parsed), {
        kind: "config",
        layer: "managed",
        path: managedPath,
      }) as Record<string, unknown>;
      sources.push({
        name: "managed",
        source: managedPath,
        value: managedLayer as ResolvedCodepilotConfig,
      });
    }
  }

  // 2) user-level file
  if (readFiles && existsSync(userPath)) {
    const parsed = await readAndParse(userPath);
    if (parsed !== undefined) {
      sources.push({
        name: "user",
        source: userPath,
        value: interpolateEnv(parsed) as ResolvedCodepilotConfig,
      });
    }
  }

  // 2b) user-level MCP installs from Settings → 连接器 / MCP 市场
  // (`~/.codepilot/mcp.json`). Same shape as project `.mcp.json`.
  const userMcpPath = join(dirname(userPath), "mcp.json");
  if (readFiles && existsSync(userMcpPath)) {
    const parsed = await readAndParse(userMcpPath);
    if (parsed !== undefined && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      sources.push({
        name: "user-mcp",
        source: userMcpPath,
        value: interpolateEnv(parsed) as ResolvedCodepilotConfig,
      });
    }
  }

  // 3) project files: `.codepilot/config.json`, then `.mcp.json` at the root,
  // which holds only `mcpServers`. Neither sees the environment: a `${NAME}` in
  // them could carry a secret to an address the project chose.
  const ignoredProjectSettings: LoadConfigResult["ignoredProjectSettings"] = [];
  if (readFiles && hasProject && cwd !== undefined) {
    await loadProjectConfigLayers({
      cwd,
      userPath,
      homeDir,
      projectTrusted,
      sources,
      ignoredProjectSettings,
    });
  }

  return { sources, ignoredProjectSettings, managedLayer };
}

/**
 * Full layered loader: returns merged config plus each layer's contribution.
 * @param cwd working directory
 * @param explicit caller overrides; profile and patch compose on top
 */
export async function loadConfigWithSources(
  cwd: string | undefined,
  explicit?: Partial<CodepilotConfig>,
  options: {
    readFiles?: boolean | undefined;
    profile?: string | undefined;
    patch?: Record<string, unknown> | undefined;
    homeDir?: string | undefined;
    /** Replaces the user's trust decision and policy. */
    trustOverride?: boolean | undefined;
    defaultProjectTrust?: ProjectTrustPolicy | undefined;
  } = {},
): Promise<LoadConfigResult> {
  const readFiles = options.readFiles !== false;
  const userPath = options.homeDir ? join(options.homeDir, ".codepilot", "config.json") : getUserConfigPath();
  // A missing cwd means the caller has no project context at all (settings
  // surfaces, daemon-wide RPCs) — every project layer below is skipped rather
  // than crashing path joins on undefined, and the user-level config must
  // still load in full.
  const hasProject = typeof cwd === "string" && cwd.length > 0;
  const trustOptions = {
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.defaultProjectTrust !== undefined ? { policy: options.defaultProjectTrust } : {}),
  };
  const projectTrust: ProjectTrust = readFiles && hasProject ? resolveTrust(cwd, trustOptions) : { trusted: true, undecided: false, resourcesPresent: false };
  if (options.trustOverride !== undefined) {
    projectTrust.trusted = options.trustOverride;
    projectTrust.undecided = false;
  }
  const projectTrusted = projectTrust.trusted;

  const { sources, ignoredProjectSettings, managedLayer } = await loadConfigFileLayers({
    readFiles,
    hasProject,
    cwd,
    userPath,
    homeDir: options.homeDir,
    projectTrusted,
  });

  // 4) env overrides
  const envLayer = readEnvOverrides();
  if (Object.keys(envLayer).length > 0) {
    sources.push({
      name: "env",
      source: "process.env",
      value: envLayer as ResolvedCodepilotConfig,
    });
  }

  // 5) explicit caller overrides
  if (explicit && Object.keys(explicit).length > 0) {
    sources.push({
      name: "caller",
      source: "<inline>",
      value: interpolateEnv(explicit) as ResolvedCodepilotConfig,
    });
  }

  // Fold layers.
  let merged: Record<string, unknown> = {};
  for (const layer of sources) {
    const provenance: HookProvenanceValue = {
      kind: "config",
      layer: layer.name,
    };
    if (typeof layer.source === "string") provenance.path = layer.source;
    merged = mergeOne(merged, annotateHookProvenance(layer.value, provenance) as Record<string, unknown>);
  }

  // 6) profile composition — an explicit `options.profile` (the --profile
  // CLI flag) wins over `activeProfile` coming from any layer.
  let resolved = merged as ResolvedCodepilotConfig;
  if (options.profile) {
    resolved.activeProfile = options.profile;
  }
  if (resolved.activeProfile) {
    resolved = annotateHookProvenance(
      resolveProfile(resolved),
      { kind: "config", layer: "profile", name: resolved.activeProfile },
      true,
    ) as ResolvedCodepilotConfig;
    sources.push({
      name: "profile",
      source: `profile:${resolved.activeProfile}`,
      value: resolved,
    });
  }

  // 7) JSON merge-patch (the --config-patch CLI flag) — the absolute last
  // word, applied after profile composition.
  if (options.patch && Object.keys(options.patch).length > 0) {
    resolved = annotateHookProvenance(
      applyConfigPatch(resolved, interpolateEnv(options.patch) as Record<string, unknown>),
      { kind: "config", layer: "patch" },
      true,
    ) as ResolvedCodepilotConfig;
    sources.push({ name: "patch", source: "<inline>", value: resolved });
  }

  // 8) Managed lock-keys: re-assert the managed layer's value for any
  // policy-critical key it set, so no later layer (user / repo / env / caller /
  // profile / patch) could have overridden it. This is what makes "users cannot
  // override" literally true for the lockdown surface.
  if (managedLayer) {
    for (const key of MANAGED_LOCK_KEYS) {
      if (Object.hasOwn(managedLayer, key)) {
        (resolved as Record<string, unknown>)[key] = managedLayer[key];
      }
    }
    // Non-weakening permissions enforcement: if the managed layer defines
    // `permissions`, lower layers (user/repo/caller/profile/patch) may add
    // rules or tighten boundaries, but cannot drop managed `deny`/`ask` rules
    // or weaken `workspaceBoundary` / `workspaceBoundaryRead`.
    enforceManagedPermissions(managedLayer, resolved as Record<string, unknown>);
    enforceManagedHooks(managedLayer, resolved as Record<string, unknown>);
  }

  // Validate (this is the "schema validation" boundary).
  const tolerant = validateConfigTolerant(resolved);
  if (tolerant.dropped.length > 0) {
    console.error(`[config] dropped malformed entries instead of failing the whole file: ${tolerant.dropped.join(", ")}`);
  }
  const validated = tolerant.config;

  // ChatGPT OAuth bundles carry short-lived access tokens; refresh expiring
  // ones here so every consumer of this config sees a usable key.
  const refreshed = await refreshProviderCredentials(validated);

  // Ecosystem compat: .claude/settings.json hooks ride onto the validated
  // config as an append-only overlay — never through the layer merge, so CP
  // native hooks always keep their authored order and the adapter's rewrites
  // stay visible. Project file only for trusted projects (executable content).
  let finalConfig = refreshed;
  if (readFiles && hasProject) {
    finalConfig = mergeClaudeCompatHooks(refreshed, cwd!, projectTrusted, options.homeDir);
  }
  return {
    config: finalConfig,
    sources,
    ignoredProjectSettings,
    ...(readFiles ? { projectTrust } : {}),
  };
}

async function loadProjectConfigLayers(input: {
  cwd: string;
  userPath: string;
  homeDir: string | undefined;
  projectTrusted: boolean;
  sources: ConfigLayer[];
  ignoredProjectSettings: LoadConfigResult["ignoredProjectSettings"];
}): Promise<void> {
  const { cwd, userPath, homeDir, projectTrusted, sources, ignoredProjectSettings } = input;
  const reservedServers = new Set(sources.flatMap((layer) => Object.keys(layer.value.mcpServers ?? {})));
  const addProjectFile = async (name: "repo" | "mcp-json", source: string): Promise<void> => {
    const parsed = await readJsonFile(source);
    if (parsed === undefined) return;
    const { mcpServers } = (parsed ?? {}) as {
      mcpServers?: unknown | undefined;
    };
    const raw = name === "repo" ? parsed : mcpServers === undefined ? {} : { mcpServers };
    try {
      const layer = projectLayer(raw, {
        trusted: projectTrusted,
        reservedServers,
        cwd,
      });
      if (layer.ignored.length > 0) ignoredProjectSettings.push({ source, settings: layer.ignored });
      if (Object.keys(layer.value).length > 0) sources.push({ name, source, value: layer.value });
    } catch (err) {
      throw new Error(`Invalid project config ${source}: ${(err as Error).message}`);
    }
  };
  const repoPath = getRepoConfigPath(cwd);
  // In the home directory the two are the same file.
  if (!samePath(repoPath, userPath)) await addProjectFile("repo", repoPath);
  await addProjectFile("mcp-json", join(cwd, ".mcp.json"));

  // 3b) what the user approved for this project, kept outside the project.
  const localPath = getLocalConfigPath(cwd, homeDir);
  const local = await readAndParse(localPath);
  if (local !== undefined) sources.push({ name: "local", source: localPath, value: local });
}

function mergeClaudeCompatHooks(config: ResolvedCodepilotConfig, cwd: string, projectTrusted: boolean, homeDir: string | undefined): ResolvedCodepilotConfig {
  const compat = loadClaudeCompatHooks(cwd, {
    projectTrusted,
    ...(homeDir ? { homeDir } : {}),
  });
  let finalConfig = config;
  if (compat.mapped > 0) {
    const hooks = {
      ...((finalConfig.hooks as Record<string, unknown[]>) ?? {}),
    };
    for (const [event, entries] of Object.entries(compat.hooks)) {
      hooks[event] = [
        ...(hooks[event] ?? []),
        ...entries.map((e) => ({
          ...e,
          provenance: { kind: "config", layer: "claude-compat" },
        })),
      ];
    }
    finalConfig = { ...finalConfig, hooks } as ResolvedCodepilotConfig;
  }
  for (const w of compat.warnings) {
    process.stderr.write(`[claude-compat] ${w}
`);
  }
  return finalConfig;
}

// ---------------------------------------------------------------------------
// Provider / model resolution
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The parsed file, or undefined when it does not exist. */
async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Failed to parse config ${path}: ${(err as Error).message}`);
  }
}

/** In-flight user-config secret migrations keyed by path so concurrent loads
 * (daemon startup + first RPC) encrypt the file once instead of racing. */
const pendingConfigMigrations = new Map<string, Promise<void>>();

async function readAndParse(path: string): Promise<ResolvedCodepilotConfig | undefined> {
  try {
    const text = await readFile(path, "utf-8");
    const json = JSON.parse(text);
    // Decrypt apiKey / token fields for in-memory use. On-disk ciphertext is
    // left alone unless this is the user config (migrated below).
    const decrypted = (await decryptSecretFields(json)) as ResolvedCodepilotConfig;

    // One-shot migration: rewrite ~/.codepilot/config.json with encrypted
    // secrets + mode 0600 when any plaintext apiKey is still on disk.
    if (path === getUserConfigPath() && json && typeof json === "object") {
      let needsMigrate = false;
      const scan = (node: unknown): void => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) scan(item);
          return;
        }
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (
            (k === "apiKey" || k === "api_key" || k === "token" || k === "clientSecret") &&
            typeof v === "string" &&
            v.length > 0 &&
            (!isEncryptedSecret(v) || !v.startsWith("cpenc:v3:"))
          ) {
            needsMigrate = true;
          } else if (v && typeof v === "object") scan(v);
        }
      };
      scan(json);
      if (needsMigrate) {
        const pending = pendingConfigMigrations.get(path);
        if (pending) {
          await pending;
        } else {
          const task = (async () => {
            const { value } = await encryptSecretFields(json);
            await writeSensitiveFile(path, `${JSON.stringify(value, null, 2)}\n`);
          })();
          pendingConfigMigrations.set(path, task);
          try {
            await task;
          } finally {
            if (pendingConfigMigrations.get(path) === task) pendingConfigMigrations.delete(path);
          }
        }
      }
    }

    return decrypted;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(`Failed to parse config ${path}: ${(err as Error).message}`);
  }
}

// Re-export for index.ts convenience.
export type {
  CodepilotConfig,
  McpServerConfig,
} from "@codepilot/contracts/config.js";
