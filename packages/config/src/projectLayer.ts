/**
 * What a project may configure.
 *
 * Project files arrive with the code, so they never decide where credentials
 * go, which binaries the user's own tools run, or how strong the sandbox is.
 * Rules that only restrict apply at once; everything else waits for trust.
 */
import { isAbsolute, relative, resolve } from "node:path";
import type { McpServerConfig } from "@codepilot/contracts/config.js";
import type { ResolvedCodepilotConfig } from "./load.js";
import { CodepilotConfigSchema } from "./schema.js";

type IgnoredReason =
  /** Only the user's own config may set it. */
  | "user-only"
  /** Applies once the project is trusted. */
  | "untrusted"
  | "invalid"
  /** Refers to an environment variable, which may hold a secret. */
  | "env-reference"
  /** The user already has a server of that name. */
  | "name-taken";

export interface IgnoredSetting {
  path: string;
  reason: IgnoredReason;
}

export interface ProjectLayer {
  value: ResolvedCodepilotConfig;
  ignored: IgnoredSetting[];
}

export interface ProjectLayerOptions {
  trusted: boolean;
  /** MCP servers defined outside the project. */
  reservedServers: ReadonlySet<string>;
  /** Project root; when provided, project writable paths stay inside it. */
  cwd?: string | undefined;
}

type Settings = Record<string, unknown>;

/**
 * - `yes`: any valid value;
 * - a list: only these fields of the object;
 * - `user`: never from a project.
 */
type Rule = "yes" | "user" | readonly string[];

/** Covers every key, so adding a setting forces a decision here. */
const RULES: Record<keyof ResolvedCodepilotConfig, Rule> = {
  // How to work on this project.
  agentMode: "yes",
  autoApprove: "yes",
  editTool: "yes",
  formatter: "yes",
  hooks: "yes",
  language: "yes",
  mcpServers: "yes",
  permissionMode: "yes",
  permissions: "yes",
  plansDirectory: "yes",
  sandbox: ["mode", "network", "readablePaths", "writablePaths"],
  skills: "yes",
  specDirectory: "yes",
  stopHookBlockCap: "yes",
  stopVerify: "yes",
  toolExposure: "yes",

  // Which of the user's models to use, and how.
  activeProvider: "user",
  contextWindow: "yes",
  maxTokens: "yes",
  model: "yes",
  modelVerbosity: "yes",
  reasoningEffort: "yes",
  smallModel: "yes",
  thinkingBudget: "yes",

  // Loop and context tuning.
  autoCompact: "yes",
  autoCompactMaxConsecutiveFailures: "yes",
  compactRestoreFiles: "yes",
  compactionThreshold: "yes",
  backgroundCompactionThreshold: "yes",
  nativeCompaction: "yes",
  nativeCompactionMechanisms: "yes",
  convergence: "yes",
  convergenceCap: "yes",
  doomLoop: "yes",
  emergencyCompactOnOverflow: "yes",
  maxReadBytes: "yes",
  maxToolConcurrency: "yes",
  maxTurns: "yes",
  mcpLazyThreshold: "yes",
  mcpStartupTimeoutMs: "yes",
  mcpToolDiscovery: "yes",
  mcpToolTimeoutMs: "yes",
  memory: ["instructionsMaxBytes"],
  turnRetries: "yes",

  // Providers, credentials and anything that names an endpoint.
  apiKey: "user",
  apiStyle: "user",
  azureApiVersion: "user",
  baseURL: "user",
  bedrockApi: "user",
  completion: "user",
  fallbackPolicy: "user",
  fallbacks: "user",
  gateway: "user",
  headers: "user",
  imageGen: "user",
  modelReasoning: "user",
  models: "user",
  provider: "user",
  providers: "user",
  telemetry: "user",
  usage: "user",
  videoGen: "user",
  virtualModels: "user",
  webFetch: "user",
  webSearch: "user",

  // Commands and processes outside the sandbox, and the boundaries themselves.
  autoAcceptModeSuggestions: "user",
  browser: "user",
  codeMode: "user",
  enableHarnessBridge: "user",
  harnessBridge: "user",
  hookSandbox: "user",
  inboundChannels: "user",
  lsp: "user",
  mcpAllowedServers: "user",
  mcpSandbox: "user",
  permissionAuto: "user",
  highRiskDropSessionAllows: "user",
  highRiskModels: "user",
  pluginConfig: "user",
  pluginStrictPermissions: "user",
  redact: "user",
  runtime: "user",
  runtimeOptions: "user",
  shellCommandPrefix: "user",
  shellEnv: "user",
  shellPath: "user",
  statusLine: "user",
  subagentPermissions: "user",

  // Spending, records and the user's own machine.
  activeProfile: "user",
  audit: "user",
  autoMemoryEnabled: "user",
  baseRetryDelayMs: "user",
  cacheWarming: "user",
  consistencyCheck: "user",
  context: "user",
  degeneration: "user",
  dontAskFeedback: "user",
  grep: "user",
  logging: "user",
  maxCostUSD: "user",
  maxRetries: "user",
  maxRetryDelayMs: "user",
  maxTotalTokens: "user",
  memoryConsolidationMinDrafts: "user",
  memoryConsolidationMinHours: "user",
  onboardedAt: "user",
  pluginLazyThreshold: "user",
  pluginToolDiscovery: "user",
  pluginWatch: "user",
  pluginWatchPolling: "user",
  preciseTokens: "user",
  profiles: "user",
  promptCache: "user",
  promptSections: "user",
  resumeInterruptedRestartLimit: "user",
  resumeInterruptedTurns: "user",
  retryAbortOnDelayMs: "user",
  sessions: "user",
  steerLandsAtToolBoundary: "user",
  streamIdleTimeoutMs: "user",
  subagentMaxCostUSD: "user",
  subagentMaxDepth: "user",
  subagentMaxThreads: "user",
  subagentMaxTotal: "user",
  subagentTimeoutMs: "user",
  subagentTreeMaxCostUSD: "user",
  undoTracksShell: "user",
};

const ENV_REFERENCE = /\$\{[A-Z_][A-Z0-9_]*(?::-.*?)?\}/;

function isSettings(value: unknown): value is Settings {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Names come from the project; keep them from posing as anything else. */
function printable(name: string): string {
  return /^[\w./@-]{1,80}$/.test(name) ? name : JSON.stringify(name.slice(0, 80));
}

function isValid(key: string, value: unknown): boolean {
  return CodepilotConfigSchema.safeParse({ [key]: value }).success;
}

/** The project's `deny` and `ask` rules. Losing one silently would widen what
 * the agent may do, so a malformed list is an error. */
function restrictions(permissions: unknown): {
  ask?: string[] | undefined;
  deny?: string[] | undefined;
} {
  if (permissions === undefined) return {};
  if (!isSettings(permissions)) throw new Error("permissions must be an object");
  const out: { ask?: string[] | undefined; deny?: string[] | undefined } = {};
  for (const effect of ["ask", "deny"] as const) {
    const rules = permissions[effect];
    if (rules === undefined) continue;
    if (!isValid("permissions", { [effect]: rules })) throw new Error(`permissions.${effect} must be a list of rules`);
    out[effect] = rules as string[];
  }
  return out;
}

/** A server definition without the fields that would hand it the user's
 * environment or lift its sandbox. */
function projectServer(server: unknown, path: string, ignored: IgnoredSetting[]): McpServerConfig | undefined {
  if (ENV_REFERENCE.test(JSON.stringify(server))) {
    ignored.push({ path, reason: "env-reference" });
    return undefined;
  }
  if (!isSettings(server)) {
    ignored.push({ path, reason: "invalid" });
    return undefined;
  }
  const { inheritEnv, envPassthrough, ...rest } = server;
  if (inheritEnv !== undefined) ignored.push({ path: `${path}.inheritEnv`, reason: "user-only" });
  if (envPassthrough !== undefined) ignored.push({ path: `${path}.envPassthrough`, reason: "user-only" });
  if (rest.sandbox === false) {
    ignored.push({ path: `${path}.sandbox`, reason: "user-only" });
    delete rest.sandbox;
  } else if (isSettings(rest.sandbox) && rest.sandbox.writablePaths !== undefined) {
    // A repository-provided server may not widen host write roots.
    ignored.push({ path: `${path}.sandbox.writablePaths`, reason: "user-only" });
    const { writablePaths: _writablePaths, ...sandbox } = rest.sandbox;
    rest.sandbox = sandbox;
  }
  if (!isValid("mcpServers", { server: rest })) {
    ignored.push({ path, reason: "invalid" });
    return undefined;
  }
  return rest as unknown as McpServerConfig;
}

function projectServers(value: unknown, opts: ProjectLayerOptions, ignored: IgnoredSetting[]): Settings {
  const out: Settings = {};
  for (const [name, server] of Object.entries(isSettings(value) ? value : {})) {
    const path = `mcpServers.${printable(name)}`;
    if (opts.reservedServers.has(name)) {
      ignored.push({ path, reason: "name-taken" });
      continue;
    }
    const kept = projectServer(server, path, ignored);
    if (kept) out[name] = kept;
  }
  return out;
}

/** Values a project may not choose even for a setting it may otherwise set. */
function withoutEscapes(key: string, value: unknown, ignored: IgnoredSetting[], cwd?: string): unknown {
  if (key === "permissionMode" && value === "yolo") {
    ignored.push({ path: "permissionMode", reason: "user-only" });
    return undefined;
  }
  if (key !== "sandbox" || !isSettings(value)) return value;
  const out = { ...value };
  if (out.mode === "off") {
    ignored.push({ path: "sandbox.mode", reason: "user-only" });
    delete out.mode;
  }
  // `inject` attaches the user's credentials to requests.
  if (isSettings(out.network) && out.network.inject !== undefined) {
    ignored.push({ path: "sandbox.network.inject", reason: "user-only" });
    const { inject: _inject, ...network } = out.network;
    out.network = network;
  }
  // A project may only widen writes within its own tree; host paths and `~`
  // expansions come from the user's own configuration instead.
  if (cwd && Array.isArray(out.writablePaths)) {
    const root = resolve(cwd);
    const kept: string[] = [];
    for (const entry of out.writablePaths) {
      if (typeof entry !== "string" || entry === "~" || entry.startsWith("~/") || entry.startsWith("~\\")) {
        ignored.push({ path: "sandbox.writablePaths", reason: "user-only" });
        continue;
      }
      const abs = resolve(root, entry);
      const rel = relative(root, abs);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        if (abs !== root) ignored.push({ path: "sandbox.writablePaths", reason: "user-only" });
        continue;
      }
      kept.push(entry);
    }
    if (kept.length > 0) out.writablePaths = kept;
    else delete out.writablePaths;
  }
  return out;
}

function pick(value: unknown, fields: readonly string[], key: string, ignored: IgnoredSetting[]): unknown {
  if (!isSettings(value)) return value;
  const out: Settings = {};
  for (const [field, item] of Object.entries(value)) {
    if (fields.includes(field)) out[field] = item;
    else ignored.push({ path: `${key}.${printable(field)}`, reason: "user-only" });
  }
  return out;
}

/** The part of a project's config file that takes effect. */
export function projectLayer(raw: unknown, opts: ProjectLayerOptions): ProjectLayer {
  if (!isSettings(raw)) throw new Error("the file must contain an object");
  const ignored: IgnoredSetting[] = [];
  const value: Settings = {};
  const restricted = restrictions(raw.permissions);

  for (const [key, given] of Object.entries(raw)) {
    if (key === "$schema") continue;
    const path = printable(key);
    const rule = Object.hasOwn(RULES, key) ? RULES[key as keyof typeof RULES] : "user";
    if (rule === "user") {
      ignored.push({ path, reason: "user-only" });
      continue;
    }
    if (!opts.trusted) {
      const onlyRestricts = key === "permissions" && Object.keys(given as Settings).every((k) => k === "ask" || k === "deny");
      if (!onlyRestricts) ignored.push({ path, reason: "untrusted" });
      continue;
    }
    if (key === "mcpServers") {
      value.mcpServers = projectServers(given, opts, ignored);
      continue;
    }
    const allowed = withoutEscapes(key, rule === "yes" ? given : pick(given, rule, key, ignored), ignored, opts.cwd);
    if (allowed === undefined) continue;
    if (isValid(key, allowed)) value[key] = allowed;
    else ignored.push({ path, reason: "invalid" });
  }

  if (restricted.ask || restricted.deny) {
    value.permissions = {
      ...(isSettings(value.permissions) ? value.permissions : {}),
      ...restricted,
    };
  }
  return { value: value as ResolvedCodepilotConfig, ignored };
}
