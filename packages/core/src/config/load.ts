import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CodepilotConfig, McpServerConfig } from "@codepilot/contracts/config.js";
import type { ProviderName } from "@codepilot/contracts/provider.js";
import { hasTrustRequiringResources, openTrustStore, resolveProjectTrust } from "@codepilot/trust/projectTrust.js";
import { annotateHookProvenance, enforceManagedHooks, enforceManagedPermissions, type HookProvenanceValue, mergeOne } from "./internal.js";
import { applyConfigPatch, resolveProfile, validateConfig } from "./merge.js";
import { getManagedConfigPath, getRepoConfigPath, getUserConfigPath, MANAGED_LOCK_KEYS } from "./paths.js";
import { refreshProviderCredentials } from "@codepilot/providers/providerPorts.js";
import type { GatewayConfig, LoggingConfig, ModelsConfig, ProvidersConfig, SkillsConfig, TelemetryConfig, UsageConfig } from "./schema.js";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "./schema.js";
import { decryptSecretFields, encryptSecretFields, isEncryptedSecret } from "./secretCrypto.js";
import { loadClaudeCompatHooks } from "./claudeCompatHooks.js";

const ENV_INTERPOLATION = /\$\{([A-Z_][A-Z0-9_]*)(?::-(.*?))?\}/g;

/** A fully-validated config produced by `loadConfigWithSources`. */
export type ResolvedCodepilotConfig = CodepilotConfig & {
  models?: ModelsConfig;
  providers?: ProvidersConfig;
  skills?: SkillsConfig;
  logging?: LoggingConfig;
  telemetry?: TelemetryConfig;
  usage?: UsageConfig;
  gateway?: GatewayConfig;
 /** Named partial configs, activated via `activeProfile`. */
  profiles?: Record<string, ResolvedCodepilotConfig>;
 /** The profile to merge on top of the base config. */
  activeProfile?: string;
};

/** One layer of the merge, kept around for `loadConfigWithSources`. */
interface ConfigLayer {
 /** Stable id of the layer for debugging. */
  name:
    | "defaults"
    | "managed"
    | "user"
    | "user-mcp"
    | "repo"
    | "mcp-json"
    | "env"
    | "caller"
    | "profile"
    | "patch";
 /** Path / env key, when the layer was sourced from a file or env var. */
  source?: string;
 /** The raw value (after interpolation, before merge with the next layer). */
  value: ResolvedCodepilotConfig;
}

interface LoadConfigResult {
 /** The fully-merged, validated, interpolated config. */
  config: ResolvedCodepilotConfig;
 /** Per-layer information, in merge order (lowest priority first). */
  sources: ConfigLayer[];
 /** Unified project-trust resolution for this load. `trusted` gates every
  * project-local resource; `undecided` means no decision exists yet, so an
  * interactive client should ask and persist rather than treating the
  * untrusted state as the user's answer. Absent when `readFiles` is false. */
  projectTrust?: {
    trusted: boolean;
    undecided: boolean;
    /** True when the project carries resources the gate exists for — a clean
     * repo resolves trusted implicitly and never prompts. */
    resourcesPresent: boolean;
  };
}

// ---------------------------------------------------------------------------
// Built-in defaults
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: ResolvedCodepilotConfig = {
  provider: undefined,
  model: undefined,
  smallModel: undefined,
  apiKey: undefined,
  baseURL: undefined,
  permissionMode: "auto",
  agentMode: "agent",
  // `network` deliberately unset: the default ("proxy" with an empty
  // allowlist; "full" on Landlock) lives in sandbox/policy.ts
  // normalizeNetworkPolicy, and "unset" is how an explicit user "full" (the
  // compatibility switch) is told apart from the default.
  sandbox: { mode: "workspace-write", fallback: "deny" },
  hookSandbox: true,
  maxTokens: undefined,
  contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
  mcpServers: undefined,
  autoApprove: undefined,
  models: undefined,
  providers: undefined,
  skills: undefined,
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
  if (
    provider &&
    (provider === "anthropic" ||
      provider === "openai" ||
      provider === "copilot" ||
      provider === "gemini" ||
      provider === "azure")
  ) {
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
  if (
    perm &&
    (perm === "ask" ||
      perm === "auto-edit" ||
      perm === "yolo" ||
      perm === "auto" ||
      perm === "dont-ask")
  ) {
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

/**
 * Full layered loader: returns merged config plus each layer's contribution.
 * @param cwd working directory
 * @param explicit caller overrides; profile and patch compose on top
 */
export async function loadConfigWithSources(
  cwd: string,
  explicit?: Partial<CodepilotConfig>,
  options: {
    readFiles?: boolean;
    profile?: string;
    patch?: Record<string, unknown>;
    homeDir?: string;
    /** Trust resolution inputs — see `resolveProjectTrust`. */
    trustOverride?: boolean;
    defaultProjectTrust?: "always" | "never" | "ask";
  } = {}
): Promise<LoadConfigResult> {
  const readFiles = options.readFiles !== false;
  // Unified project trust resolves before any project layer loads. A repo
  // can ship executable configuration, so the repo config, `.mcp.json`, and
  // every project resource downstream are gated as one unit — with the
  // per-server MCP approvals and per-command hook trust remaining as
  // defense-in-depth beneath, not replaced by, this gate.
  const userConfigPath = options.homeDir
    ? join(options.homeDir, ".codepilot", "config.json")
    : getUserConfigPath();

  const userPath = userConfigPath;
  const repoPath = getRepoConfigPath(cwd);

  // The policy is read from the USER config layer only — never the repo
  // layer: a project setting its own gate to "always" would neuter it.
  let userPolicy: "always" | "never" | "ask" | undefined = options.defaultProjectTrust;
  if (userPolicy === undefined && readFiles && existsSync(userPath)) {
    const rawUser = await readAndParse(userPath);
    const v = (rawUser as { defaultProjectTrust?: string } | undefined)?.defaultProjectTrust;
    if (v === "always" || v === "never" || v === "ask") userPolicy = v;
  }
  const resourcesPresent = readFiles && hasTrustRequiringResources(cwd);
  const projectTrusted = !resourcesPresent
    ? true
    : await resolveProjectTrust({
        cwd,
        store: openTrustStore(options.homeDir),
        ...(options.trustOverride !== undefined ? { override: options.trustOverride } : {}),
        defaultPolicy: userPolicy,
      });
  // `undecided` is what prompts the interactive question: no nearest saved
  // decision AND the policy actually allows asking. A "never" policy must not
  // produce prompts the answer to which cannot change the outcome.
  const undecided = resourcesPresent
    && openTrustStore(options.homeDir).getNearest(cwd) === undefined
    && (userPolicy ?? "ask") === "ask";
  const projectTrust = { trusted: projectTrusted, undecided, resourcesPresent };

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
      managedLayer = annotateHookProvenance(parsed, {
        kind: "config",
        layer: "managed",
        path: managedPath,
      }) as Record<string, unknown>;
      sources.push({ name: "managed", source: managedPath, value: managedLayer as ResolvedCodepilotConfig });
    }
  }

 // 2) user-level file
  if (readFiles && existsSync(userPath)) {
    const parsed = await readAndParse(userPath);
    if (parsed !== undefined) {
      sources.push({ name: "user", source: userPath, value: parsed });
    }
  }

 // 2b) user-level MCP installs from Settings → 连接器 / MCP 市场
 // (`~/.codepilot/mcp.json`). Same shape as project `.mcp.json`.
  const userMcpPath = join(homedir(), ".codepilot", "mcp.json");
  if (readFiles && existsSync(userMcpPath)) {
    const parsed = await readAndParse(userMcpPath);
    if (parsed !== undefined && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      sources.push({ name: "user-mcp", source: userMcpPath, value: parsed });
    }
  }

 // 3) repo-level file — only when the project is trusted.
  if (readFiles && projectTrusted && existsSync(repoPath)) {
    const parsed = await readAndParse(repoPath);
    if (parsed !== undefined) {
      sources.push({ name: "repo", source: repoPath, value: parsed });
    }
  }

 // 3b) project-level .mcp.json. This file lives
 // at the repo root (NOT under .codepilot/) and contains ONLY an
 // `mcpServers` map. It lets projects ship MCP server definitions
 // alongside the code without polluting the user config. Merged at
 // the same priority as the repo-level config (project-scoped).
  const mcpJsonPath = join(cwd, ".mcp.json");
  if (readFiles && projectTrusted && existsSync(mcpJsonPath)) {
    const parsed = await readAndParse(mcpJsonPath);
    if (parsed !== undefined && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      sources.push({ name: "mcp-json", source: mcpJsonPath, value: parsed });
    }
  }

 // 4) env overrides
  const envLayer = readEnvOverrides();
  if (Object.keys(envLayer).length > 0) {
    sources.push({ name: "env", source: "process.env", value: envLayer as ResolvedCodepilotConfig });
  }

 // 5) explicit caller overrides
  if (explicit && Object.keys(explicit).length > 0) {
    sources.push({ name: "caller", source: "<inline>", value: explicit as ResolvedCodepilotConfig });
  }

 // Fold layers.
  let merged: Record<string, unknown> = {};
  for (const layer of sources) {
    const provenance: HookProvenanceValue = { kind: "config", layer: layer.name };
    if (typeof layer.source === "string") provenance.path = layer.source;
    merged = mergeOne(
      merged,
      annotateHookProvenance(layer.value, provenance) as Record<string, unknown>,
    );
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
      applyConfigPatch(resolved, options.patch),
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

 // Interpolate env references inside the merged value.
  const interpolated = interpolateEnv(resolved);

 // Validate (this is the "schema validation" boundary).
  const validated = validateConfig(interpolated);

  // ChatGPT OAuth bundles carry short-lived access tokens; refresh expiring
  // ones here so every consumer of this config sees a usable key.
  const refreshed = await refreshProviderCredentials(validated);

  // Ecosystem compat: .claude/settings.json hooks ride onto the validated
  // config as an append-only overlay — never through the layer merge, so CP
  // native hooks always keep their authored order and the adapter's rewrites
  // stay visible. Project file only for trusted projects (executable content).
  let finalConfig = refreshed;
  if (readFiles) {
    const compat = loadClaudeCompatHooks(cwd, {
      projectTrusted,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    if (compat.mapped > 0) {
      const hooks = { ...(finalConfig.hooks as Record<string, unknown[]> ?? {}) };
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
  }
  return { config: finalConfig, sources, ...(readFiles ? { projectTrust } : {}) };
}

// ---------------------------------------------------------------------------
// Provider / model resolution
// ---------------------------------------------------------------------------

/**
 * Switch active provider by looking it up in `config.providers`. Mutates
 * a copy of the config and returns it. Throws if the named preset
 * doesn't exist.
 */
export function useProvider(
  config: CodepilotConfig,
  name: string
): CodepilotConfig {
 // `providers` is a v2-only field; reach for it through a narrow
 // view of the config so the legacy `CodepilotConfig` type from
 // types.ts stays untouched.
  const extended = config as ResolvedCodepilotConfig;
  if (!extended.providers || !(name in extended.providers)) {
    throw new Error(
      `Unknown provider preset "${name}". Define it under "providers" in your config.`
    );
  }
  const preset = extended.providers[name];
  const out: CodepilotConfig = { ...config };
  if (preset.provider !== undefined) out.provider = preset.provider;
  if (preset.baseURL !== undefined) out.baseURL = preset.baseURL;
  if (preset.apiKey !== undefined) out.apiKey = preset.apiKey;
  if (preset.model !== undefined) out.model = preset.model;
  // azureApiVersion is a runtime provider field; carry it over so switching to
  // an Azure preset doesn't silently drop its api-version. Picker-only metadata
  // (displayName/models/modelCapabilities) intentionally does not flatten.
  if (preset.azureApiVersion !== undefined) out.azureApiVersion = preset.azureApiVersion;
  // apiStyle is likewise a runtime provider field (OpenAI chat vs responses
  // dialect); flatten it so switching to a responses-style preset takes effect.
  if (preset.apiStyle !== undefined) out.apiStyle = preset.apiStyle;
  if (preset.bedrockApi !== undefined) out.bedrockApi = preset.bedrockApi;
  // Custom request headers (private gateways / proxies).
  if (preset.headers !== undefined) out.headers = preset.headers;
  else delete out.headers;
  if (preset.smallModel !== undefined) {
    out.smallModel = preset.smallModel;
  } else if (config.smallModel) {
 // A smallModel inherited from another endpoint is usually not served by
 // this one (gateway 403 "model is not available"); keep it only when the
 // endpoint is unchanged or the preset lists it.
    const sameEndpoint = out.baseURL === config.baseURL && out.provider === config.provider;
    if (!sameEndpoint && !preset.models?.includes(config.smallModel)) delete out.smallModel;
  }
  return out;
}

/**
 * Resolve `config.model` through the alias table, if any. Aliases that
 * fail to map are returned as-is (so a plain "claude-sonnet-4-5" still
 * works).
 */
export function resolveModelAlias(config: CodepilotConfig): string | undefined {
  if (!config.model) return undefined;
  const extended = config as ResolvedCodepilotConfig;
  const alias = extended.models?.aliases?.[config.model];
  return alias ?? config.model;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function readAndParse(
  path: string
): Promise<ResolvedCodepilotConfig | undefined> {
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
            !isEncryptedSecret(v)
          ) {
            needsMigrate = true;
          } else if (v && typeof v === "object") scan(v);
        }
      };
      scan(json);
      if (needsMigrate) {
        try {
          const { value } = await encryptSecretFields(json);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(path, JSON.stringify(value, null, 2) + "\n", {
            encoding: "utf-8",
            mode: 0o600,
          });
          await chmod(path, 0o600).catch(() => undefined);
        } catch {
          /* fail-soft: keep serving decrypted in-memory config */
        }
      }
    }

    return decrypted;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(
      `Failed to parse config ${path}: ${(err as Error).message}`
    );
  }
}

// Re-export for index.ts convenience.
export type { CodepilotConfig, McpServerConfig } from "@codepilot/contracts/config.js";
