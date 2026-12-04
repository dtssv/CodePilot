import { z } from "zod";

/** Names we allow as a model alias target — see `ModelsConfig`. */
const ModelAliasTargetSchema = z.string().min(1);

import { PROVIDER_NAMES } from "../types.js";
import { REASONING_EFFORT_CHOICES, REASONING_EFFORTS_NO_OFF } from "./reasoningEffort.js";

/** Aliases resolve short names to a fully-qualified model id. */
export const ModelsConfigSchema = z
  .object({
    aliases: z.record(z.string().min(1), ModelAliasTargetSchema).optional(),
  })
  .strict();

/** Input modalities a model advertises (from `/models` or user edit). */
export const ModelModalitySchema = z.enum(["text", "image", "audio", "video"]);

/** Default user context budget when `/models` does not report a window. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 200_000;

/** Default max output tokens when `/models` does not report one. */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000;

/** Per-model context / modality settings stored on a provider preset.
 * `contextWindowMax` is the provider-reported ceiling (often omitted);
 * `contextWindow` is the user-effective budget (≤ max when set).
 * Optional `reasoningEffortChoices` overrides id heuristics for the effort UI. */
export const ModelCapabilitiesSchema = z
  .object({
    contextWindowMax: z.number().int().positive().optional(),
    contextWindow: z.number().int().positive(),
    modalities: z.array(ModelModalitySchema).min(1),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoningEffortChoices: z.array(z.enum(REASONING_EFFORT_CHOICES)).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.contextWindowMax !== undefined &&
      val.contextWindow > val.contextWindowMax
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `contextWindow (${val.contextWindow}) cannot exceed contextWindowMax (${val.contextWindowMax})`,
        path: ["contextWindow"],
      });
    }
  });

/** A named provider preset — switching to it is just `useProvider("work")`. */
const ProviderPresetSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
 /** Human label shown in pickers (falls back to the map key). */
    displayName: z.string().min(1).optional(),
    baseURL: z.string().min(1).optional(),
    apiKey: z.string().optional(),
    model: z.string().min(1).optional(),
    smallModel: z.string().min(1).optional(),
 /** Azure OpenAI api-version (only used when provider is "azure"). */
    azureApiVersion: z.string().min(1).optional(),
    /** OpenAI API dialect (only used when provider is "openai"). */
    apiStyle: z.enum(["chat", "responses"]).optional(),
    /** Bedrock wire: OpenAI-compatible (default) or native Messages API. */
    bedrockApi: z.enum(["openai", "messages"]).optional(),
    /** Extra HTTP headers merged into every provider request (gateways needing
     * Referer / custom auth). Provider auth headers still win on collision. */
    headers: z.record(z.string(), z.string()).optional(),
 /** Models offered in the picker for this preset. */
    models: z.array(z.string().min(1)).optional(),
 /** Per-model context ceiling + modalities (from `/models` fetch, user-editable). */
    modelCapabilities: z.record(z.string().min(1), ModelCapabilitiesSchema).optional(),
  })
  .strict();

export const ProvidersConfigSchema = z
  .record(z.string().min(1), ProviderPresetSchema)
  .optional();

// ---------------------------------------------------------------------------
// Model gateway
// ---------------------------------------------------------------------------

/** Wire dialects the gateway accepts on its single endpoint. The dialect is a
 * property of each request body, never of the URL — one endpoint serves all
 * three (see docs/design/L-local-models-and-gateway.md, D13). */
export const GATEWAY_PROTOCOLS = ["openai-chat", "anthropic", "openai-responses"] as const;

export type GatewayProtocol = (typeof GATEWAY_PROTOCOLS)[number];

/** A gateway access token. The hash is what authentication compares. */
export const GatewayTokenSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1).optional(),
    /** `sha256:<hex>` of the plaintext token — what a request is checked against. */
    hash: z.string().min(1),
    /**
     * The plaintext, kept so the settings panel can re-copy a token after mint
     * time. `secretCrypto` encrypts it at rest (`cpenc:v1:` blob, file mode
     * 0600) exactly like a provider `apiKey` — plaintext never lands on disk.
     * Absent on pre-existing tokens; those must be re-minted.
     */
    token: z.string().min(1).optional(),
    /** Last 4 characters, so the UI can tell tokens apart. */
    hint: z.string().min(1).optional(),
    createdAt: z.string().min(1),
    /**
     * ISO instant after which the token is refused. Absent means the token
     * never expires — the default, so an existing config keeps working.
     */
    expiresAt: z.string()
      .refine((s) => !Number.isNaN(Date.parse(s)), "expiresAt must be an ISO timestamp")
      .optional(),
    revokedAt: z.string().optional(),
  })
  .strict();

export const GatewayConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** The single path that serves every dialect (default `/v1/gateway`). */
    endpoint: z.string().min(1).regex(/^\//, "endpoint must start with /").optional(),
    tokens: z.array(GatewayTokenSchema).optional(),
    /** Request-body ceiling; larger bodies are refused before parsing. */
    maxBodyBytes: z.number().int().positive().optional(),
    /** Whole-gateway fixed-window ceiling, shared by every model. */
    rateLimit: z
      .object({
        rpm: z.number().int().positive().max(100_000).optional(),
        tpm: z.number().int().positive().max(100_000_000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const ids = new Set<string>();
    for (const [i, token] of (val.tokens ?? []).entries()) {
      if (ids.has(token.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate token id ${token.id}`,
          path: ["tokens", i, "id"],
        });
      }
      ids.add(token.id);
    }
  });

/** Skill discovery configuration. */
export const SkillsConfigSchema = z
  .object({
    /** Master switch: `false` disables skill discovery entirely (no skills
     * advertised or loadable). Default on. */
    enabled: z.boolean().optional(),
    /** Extra skill root directories to scan, in addition to the default
     * project / user / built-in / ecosystem-compat roots. Relative paths
     * resolve against the session cwd. */
    dirs: z.array(z.string().min(1)).optional(),
    /** Skill names that stay on disk but are not advertised / loadable. */
    disabled: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .optional();

/** Loop-detection thresholds and exclusions. All fields optional, defaulting
 * to built-in constants. `refuseAt` is conservative: a refused call has side
 * effects on legitimate retries, so prefer warning over refusing. `exclude`
 * lists tool names / `tool::glob` patterns never counted toward layers 1/2. */
export const DoomLoopConfigSchema = z
  .object({
    /** Exact-repetition count at which a tool call is WARNED (default 3). */
    warnAt: z.number().int().min(1).max(1000).optional(),
    /** Exact-repetition count at which a tool call is REFUSED (default 4).
     * Set high (or 0) to effectively never hard-refuse. */
    refuseAt: z.number().int().min(0).max(1000).optional(),
    /** Sliding window size for rotating-batch detection (default 6). */
    seqWindow: z.number().int().min(2).max(1000).optional(),
    /** Overlap count within the window that trips a rotating loop (default 4). */
    seqRepeat: z.number().int().min(1).max(1000).optional(),
    /** Whether a tripped rotating-batch loop (layer 2) REFUSES the call
     * (default true) or only WARNS. Set false for a warn-only layer 2 that
     * steers without a side-effecting hard refusal — the counterpart of
     * `refuseAt: 0` for the exact-repetition layer. */
    seqRefuse: z.boolean().optional(),
    /** Overlapping re-read count for `read_file` that WARNS (default 3). */
    pathWarnAt: z.number().int().min(1).max(1000).optional(),
    /** Window-overlap fraction counting as a re-read spiral (default 0.6). */
    pathOverlap: z.number().min(0).max(1).optional(),
    /** Tool names or `tool::glob` patterns excluded from layer 1/2 counting. */
    exclude: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .optional();

/** File + console logger configuration consumed by `logger.ts`. */
export const LoggingConfigSchema = z
  .object({
    level: z.enum(["debug", "info", "warn", "error"]).optional(),
    file: z.string().min(1).optional(),
    console: z.boolean().optional(),
  })
  .strict()
  .optional();

/** Opt-in OTLP telemetry. OTEL_* env vars take precedence over these settings. */
export const TelemetryConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    endpoint: z.string().url().optional(),
  })
  .strict()
  .optional();

/** Reserved for future usage reporting — currently a passthrough. */
export const UsageConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    endpoint: z.string().url().optional(),
  })
  .strict()
  .optional();

/** Session-lifecycle tuning for a long-lived daemon. */
export const SessionsConfigSchema = z
  .object({
    // On daemon boot, seal any session left in-flight (crash/kill) to idle.
    // Default true; false defers sealing until next open. Seal-and-idle only —
    // never re-enters the agent loop, to avoid double execution of side effects.
    reconcileOnBoot: z.boolean().optional(),
    // Delete non-pinned sessions older than this many days by mtime. 0 (default)
    // never deletes; pinned sessions are always exempt. Swept at daemon startup.
    retentionDays: z.number().int().nonnegative().optional(),
    // Compress sessions untouched for `coldCompressAfterDays` days to `.jsonl.br`
    // (brotli), decompressed transparently on next open. Default false.
    coldCompress: z.boolean().optional(),
    // Inactivity threshold (days) for cold compression. Default 30.
    coldCompressAfterDays: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

// Status line: declarative preset (no scripting) or custom command; union on
// `type`.
export const StatusLineConfigSchema = z
  .union([
    z
      .object({
        type: z.literal("preset"),
        // Named built-in preset; ignored when `items` is given. Default "default".
        preset: z.enum(["minimal", "default", "verbose"]).optional(),
        // Explicit item list (overrides the named preset).
        items: z
          .array(z.enum(["model", "mode", "context", "branch", "cwd", "session", "rate"]))
          .optional(),
        padding: z.number().int().nonnegative().optional(),
        updateIntervalMs: z.number().int().positive().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("command"),
        // Executable or inline command; `~` is expanded. Payload piped on stdin.
        command: z.string().min(1),
        padding: z.number().int().nonnegative().optional(),
        updateIntervalMs: z.number().int().positive().optional(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
  ])
  .optional();

export const McpServerConfigSchema = z.union([
 // stdio transport (default; `type` may be omitted for back-compat)
  z
    .object({
      type: z.enum(["stdio", ""]).optional(),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      // Env allowlist (default false): stdio servers receive only the baseline (PATH,
      // HOME, locale, proxy, …) + `envPassthrough` + `env`; true inherits parent env.
      inheritEnv: z.boolean().optional(),
      envPassthrough: z.array(z.string().min(1)).optional(),
      sandbox: z.union([z.boolean(), z.object({ writablePaths: z.array(z.string().min(1)).optional() }).strict()]).optional(),
      disabled: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
      // "2026-07-28" speaks only the stateless revision; omitted auto-probes.
      protocol: z.literal("2026-07-28").optional(),
    })
    .strict(),
 // Streamable HTTP (2025-03-26) and SSE transports
  z
    .object({
      type: z.enum(["http", "sse"]),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
      // OAuth 2.1 (Authorization Code + PKCE) client fields. Optional: omitting
      // them leaves the transport on static headers / dynamic registration.
      oauthClientId: z.string().min(1).optional(),
      oauthClientSecret: z.string().min(1).optional(),
      oauthScopes: z.array(z.string().min(1)).optional(),
      disabled: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
      protocol: z.literal("2026-07-28").optional(),
    })
    .strict(),
]);

/** allow/ask/deny permission rule lists. */
export const PermissionRulesSchema = z
  .object({
    allow: z.array(z.string().min(1)).optional(),
    ask: z.array(z.string().min(1)).optional(),
    deny: z.array(z.string().min(1)).optional(),
    /** Policy for reads/writes OUTSIDE the working set (cwd + extra dirs +
     * sandbox roots + delivery roots). `ask` (default) prompts; `deny-write`
     * hard-denies writes only; `deny-read-write` denies reads AND writes. */
    workspaceBoundary: z.enum(["ask", "deny-write", "deny-read-write"]).optional(),
    /** Outside-workspace *reads* on file read tools. Default `ask`; set
     * `allow` to restore silent outside reads. Independent of
     * `workspaceBoundary` write policy. */
    workspaceBoundaryRead: z.enum(["allow", "ask"]).optional(),
    /** Extra directories treated as in-boundary in addition to cwd; UI
     * "Allow this directory" grants persist here. */
    additionalWorkingDirectories: z.array(z.string().min(1)).optional(),
    /** Network-tier tools (web_fetch / web_search): `ask` approves by domain
     * (pre-approved docs/registry hosts run; others prompt once with
     * once / this domain for the session / save to project); `full` restores
     * the legacy auto-allow. Unset → `full` only when `sandbox.network` is
     * explicitly full, else `ask`. */
    network: z.enum(["ask", "full"]).optional(),
  })
  .strict();

/** Lifecycle hook entry (see hooks.ts). At least one handler type required. */
export const HookEntrySchema = z
  .object({
    matcher: z.string().min(1),
    command: z.string().min(1).optional(),
    http: z.string().min(1).optional(),
    httpHeaders: z.record(z.string(), z.string()).optional(),
    timeout: z.number().int().positive().optional(),
    mcpTool: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
    agent: z.string().min(1).optional(),
    failClosed: z.boolean().optional(),
    provenance: z
      .object({
        kind: z.enum(["config", "plugin", "runtime"]),
        layer: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((h) => !!(h.command || h.http || h.mcpTool || h.prompt || h.agent), {
    message: "hook entry needs command, http, mcpTool, prompt, or agent",
  });

export const HooksConfigSchema = z
  .object({
    SessionStart: z.array(HookEntrySchema).optional(),
    SessionEnd: z.array(HookEntrySchema).optional(),
    Setup: z.array(HookEntrySchema).optional(),
    UserPromptSubmit: z.array(HookEntrySchema).optional(),
    PreToolUse: z.array(HookEntrySchema).optional(),
    PostToolUse: z.array(HookEntrySchema).optional(),
    PostToolUseFailure: z.array(HookEntrySchema).optional(),
    PermissionRequest: z.array(HookEntrySchema).optional(),
    PermissionDenied: z.array(HookEntrySchema).optional(),
    PostPermissionDecision: z.array(HookEntrySchema).optional(),
    PreCompact: z.array(HookEntrySchema).optional(),
    PostCompact: z.array(HookEntrySchema).optional(),
    SubagentStart: z.array(HookEntrySchema).optional(),
    SubagentStop: z.array(HookEntrySchema).optional(),
    FileChanged: z.array(HookEntrySchema).optional(),
    CwdChanged: z.array(HookEntrySchema).optional(),
    WorktreeCreate: z.array(HookEntrySchema).optional(),
    Notification: z.array(HookEntrySchema).optional(),
    Stop: z.array(HookEntrySchema).optional(),
    // Per-event fail-open/fail-closed default (see types.ts HooksConfig.failPolicy).
    failPolicy: z
      .record(
        z.enum([
          "SessionStart", "SessionEnd", "Setup", "UserPromptSubmit", "PreToolUse",
          "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied",
          "PostPermissionDecision", "PreCompact", "PostCompact", "SubagentStart",
          "SubagentStop", "FileChanged", "CwdChanged", "WorktreeCreate", "Notification", "Stop",
        ]),
        z.enum(["open", "closed"]),
      )
      .optional(),
  })
  .strict();

/** OS-level sandbox policy (see sandbox.ts). */
export const SandboxConfigSchema = z
  .object({
    mode: z.enum(["off", "workspace-write", "read-only"]).optional(),
    // Unset → "proxy" with an empty allowlist ("full" on Landlock); see
    // sandbox/policy.ts normalizeNetworkPolicy. Strings are mode shorthands.
    network: z
      .union([
        z.boolean(),
        z.enum(["off", "full", "proxy"]),
        z
          .object({
            mode: z.enum(["off", "full", "proxy"]),
            allow: z.array(z.string().min(1)).optional(),
            allowPorts: z.array(z.number().int().positive()).optional(),
            denyLog: z.boolean().optional(),
          })
          .strict(),
      ])
      .optional(),
    writablePaths: z.array(z.string().min(1)).optional(),
    tmpWrite: z.enum(["private", "host", "off"]).optional(),
    strictReadModel: z.boolean().optional(),
    fallback: z.enum(["deny", "allow-unsandboxed"]).optional(),
    // Legacy switch equivalent to gitWrite:"protect" when true and
    // gitWrite:"allow-git-cli" when false. See types.ts SandboxConfig.protectGit.
    protectGit: z.boolean().optional(),
    // How `.git` is treated at the OS sandbox layer; wins over `protectGit`:
    // read-only carve-out / metadata-only / writable for git CLI / ask on write.
    gitWrite: z.enum(["protect", "protect-metadata", "allow-git-cli", "ask"]).optional(),
  })
  .strict();

/** web_fetch per-domain allowlist + cache TTL (see types.ts WebFetchConfig). */
export const WebFetchConfigSchema = z
  .object({
    allowedDomains: z.array(z.string().min(1)).optional(),
    blockedDomains: z.array(z.string().min(1)).optional(),
    cacheTtlMinutes: z.number().int().min(0).optional(),
    allowLocal: z.boolean().optional(),
  })
  .strict();

export const CustomSearchTemplateSchema = z
  .object({
    method: z.enum(["GET", "POST"]).optional(),
    url: z.string().min(1),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
    resultsPath: z.string().optional(),
    fields: z
      .object({
        title: z.string().optional(),
        url: z.string().optional(),
        snippet: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const WebSearchConfigSchema = z
  .object({
    provider: z.enum(["duckduckgo", "brave", "serper", "google", "custom"]).optional(),
    apiKey: z.string().optional(),
    cx: z.string().optional(),
    endpoint: z.string().url().optional(),
    engineId: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    language: z.string().optional(),
    region: z.string().optional(),
    freshness: z.enum(["day", "week", "month", "year"]).optional(),
    allowedDomains: z.array(z.string().min(1)).optional(),
    blockedDomains: z.array(z.string().min(1)).optional(),
    custom: CustomSearchTemplateSchema.optional(),
  })
  .strict();

export const ImageGenConfigSchema = z
  .object({
    baseURL: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

// Same endpoint shape as images, separate key: video model families differ.
export const VideoGenConfigSchema = ImageGenConfigSchema;

/**
 * Top-level config schema. All fields optional (configs layer from defaults
 * up); strict-mode rejects unknown keys. `profiles`/`activeProfile` compose.
 */
export const CodepilotConfigSchema: z.ZodType<unknown> = z
  .object({
    provider: z.enum(PROVIDER_NAMES).optional(),
    model: z.string().min(1).optional(),
    smallModel: z.string().min(1).optional(),
    apiKey: z.string().optional(),
    baseURL: z.string().url().optional(),
    azureApiVersion: z.string().min(1).optional(),
    apiStyle: z.enum(["chat", "responses"]).optional(),
    /** Extra HTTP headers for the active provider (flattened from a preset). */
    headers: z.record(z.string(), z.string()).optional(),
    permissionMode: z.enum(["ask", "auto-edit", "yolo", "auto", "dont-ask"]).optional(),
    agentMode: z.enum(["chat", "plan", "agent"]).optional(),
    maxTokens: z.number().int().positive().optional(),
    // Reasoning / thinking controls.
    reasoningEffort: z.enum(REASONING_EFFORTS_NO_OFF).optional(),
    modelVerbosity: z.enum(["low", "medium", "high"]).optional(),
    // Anthropic extended-thinking budget in tokens. 0 / undefined = off.
    // Overrides the budget derived from reasoningEffort.
    thinkingBudget: z.number().int().nonnegative().max(200_000).optional(),
    contextWindow: z.number().int().positive().optional(),
    // Soft mid-history size-fold target. Opt-in — omit skips escalating
    // keep/minChars folds (cache-hostile); when set, capped by contextWindow.
    maxContextTokens: z.number().int().positive().optional(),
    // Rolling tool-output window (count-based). Opt-in — omit uses stable
    // size-fold instead; 0 folds all old results. Tight caps hurt cache hits.
    maxToolResultsInContext: z.number().int().min(0).max(1000).optional(),
    // Durable prune: overlay stubs onto old large tool_results.
    // Default off (unset): mid-run micro-fold rewrites bust prompt cache.
    toolResultPrune: z.boolean().optional(),
    toolResultPruneMinChars: z.number().int().min(200).max(100_000).optional(),
    toolResultPruneTriggerChars: z.number().int().min(0).max(2_000_000).optional(),
    compactionThreshold: z.number().positive().min(0.1).max(1).optional(),
    autoCompact: z.boolean().optional(),
    // Emergency recovery after a provider rejects a request for context overflow.
    // Independent of autoCompact: disabling automatic compaction does not disable
    // recovery from a provider-side rejection unless this is explicitly false.
    emergencyCompactOnOverflow: z.boolean().optional(),
    // Consecutive failed/ineffective auto-compactions before the circuit
    // breaker disables auto-compaction for the session (default 3). A manual
    // /compact that gets back under budget re-enables it.
    autoCompactMaxConsecutiveFailures: z.number().int().min(1).max(100).optional(),
    // Paths listed (not body-inlined) after a summary compaction drops the
    // turns that read them (default 5; 0 disables the list).
    compactRestoreFiles: z.number().int().min(0).max(20).optional(),
    // Snapshot the whole workspace (shadow git repo) around each turn so /undo
    // also reverts files changed by bash/MCP (git workspaces only; default true).
    undoTracksShell: z.boolean().optional(),
    // Sandbox every stdio MCP server that doesn't set `sandbox: false`.
    mcpSandbox: z.boolean().optional(),
    // Model-run shells inherit the full env; `excludeSecrets` withholds
    // secret-looking names except `passthrough` entries (names or `*` globs).
    shellEnv: z
      .object({ excludeSecrets: z.boolean().optional(), passthrough: z.array(z.string().min(1)).optional() })
      .optional(),
    // `auto` permission mode classifier tuning: denial caps past which it
    // falls back to an interactive prompt.
    permissionAuto: z
      .object({
        maxConsecutiveDenials: z.number().int().min(1).max(100).optional(),
        maxTotalDenials: z.number().int().min(0).max(10_000).optional(),
      })
      .strict()
      .optional(),
    // `dont-ask` mode: attach a short standard feedback note to a denied soft
    // ask (default true) instead of a bare "permission denied".
    dontAskFeedback: z.boolean().optional(),
    // Models to treat as high-risk (substring, case-insensitive): persisted
    // allow rules are ignored in permission matching (deny/ask + floors still apply).
    highRiskModels: z.array(z.string().min(1)).optional(),
    highRiskDropSessionAllows: z.boolean().optional(),
    // Inline (Tab) code completion for editor plugins. Off by default;
    // ignored by non-editor clients.
    completion: z
      .object({
        enabled: z.boolean().optional(),
        model: z.string().min(1).optional(),
        debounceMs: z.number().int().min(0).max(5000).optional(),
        maxTokens: z.number().int().positive().max(2000).optional(),
        fim: z.boolean().optional(),
      })
      .strict()
      .optional(),
    // Prompt-cache warming (opt-in): keep an Anthropic ephemeral cache alive
    // across idle gaps by replaying the last request at ~90% of the cache TTL
    // when the expected savings beat the warm's own cost. Default off.
    cacheWarming: z.boolean().optional(),
    // Prompt-cache breakpoint lifetime (Anthropic). "5m" (default) or "1h"
    // (extended; falls back to 5m where unsupported).
    promptCache: z
      .object({ ttl: z.enum(["5m", "1h"]).optional() })
      .strict()
      .optional(),
    // BPE token counting (gpt-tokenizer, o200k_base). Default true; false keeps
    // the built-in heuristic.
    defaultProjectTrust: z.enum(["always", "never", "ask"]).optional(), // trust policy; headless "ask" declines
  preciseTokens: z.boolean().optional(),
    // Structured audit log: append every tool call/result/error/compaction to
    // ~/.codepilot/audit/.
    audit: z
      .union([z.boolean(), z.object({ dir: z.string().min(1).optional() }).strict()])
      .optional(),
    mcpServers: z.record(z.string().min(1), McpServerConfigSchema).optional(),
    // Language-server configs for the `lsp_navigate` tool. Maps language ids to
    // a spawn command; built-in TypeScript/JavaScript default applies when omitted.
    lsp: z
      .object({
        servers: z
          .array(
            z.object({
              command: z.string().min(1),
              args: z.array(z.string()).optional(),
              languages: z.array(z.string().min(1)).min(1),
              initializationOptions: z.record(z.string(), z.unknown()).optional(),
            }),
          )
          .optional(),
        diagnostics: z.boolean().optional(),
        diagnosticsTimeoutMs: z.number().int().min(100).max(120_000).optional(),
      })
      .strict()
      .optional(),
    formatter: z
      .record(
        z.string().min(1),
        z
          .object({
            command: z.array(z.string()).min(1),
            extensions: z.array(z.string().regex(/^\./, "extensions start with a dot")).min(1),
            disabled: z.boolean().optional(),
            environment: z.record(z.string(), z.string()).optional(),
          })
          .strict(),
      )
      .optional(),
    mcpToolDiscovery: z.enum(["auto", "lazy", "eager"]).optional(),
    mcpLazyThreshold: z.number().int().min(1).max(1000).optional(),
    // Wall-clock ceiling (ms) for a single MCP tool/resource/prompt call. Default 60s.
    mcpToolTimeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
    // Wall-clock for initialize + list discovery. Default 120s (npx cold start).
    mcpStartupTimeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
    // Allowlist of MCP server names that may start. Empty/omitted = no
    // restriction; non-empty refuses unlisted servers. Enterprise lock-down.
    mcpAllowedServers: z.array(z.string().min(1)).optional(),
    // Opt-in inbound channels: relay allowlisted MCP server notifications into
    // the session as a synthesized user message. Default OFF. When enabled, only
    // notifications matching `allow` (`server:method`, bare `method`, or bare
    // `server`) are relayed — a narrow auditable relay, not a general bridge.
    inboundChannels: z
      .object({
        enabled: z.boolean().optional(),
        // Allowlist entries match a notification by `server:method`, bare
        // `method`, or bare `server`. Empty/omitted with `enabled: true` relays
        // nothing (fail-safe: an explicit allowlist is required to deliver).
        allow: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    // Progressive disclosure for plugin-contributed tools, mirroring the MCP
    // controls. Default "eager" (all schemas sent). "lazy"/"auto" hide schemas
    // and reach them on demand via the `tool_catalog` meta-tool when a plugin
    // registers too many tools.
    pluginToolDiscovery: z.enum(["auto", "lazy", "eager"]).optional(),
    pluginLazyThreshold: z.number().int().min(1).max(1000).optional(),
    // Plugin capability enforcement. Default false (legacy): a plugin that
    // omits `manifest.permissions` keeps its hooks/MCP/runtime. When true,
    // undeclared gated capabilities (hooks / mcp / runtime / tools) are
    // refused — plugins must declare what they ship. Plugins that DO declare
    // `permissions` are always enforced regardless of this flag.
    pluginStrictPermissions: z.boolean().optional(),
    // Context gauge precision. "off" (default) uses the local estimate;
    // "on-demand" calls the provider token-count API once for an exact count via
    // `/context --precise`, never automatically and never feeding the compaction
    // threshold.
    context: z
      .object({ preciseCount: z.enum(["off", "on-demand"]).optional() })
      .strict()
      .optional(),
    // Live streaming-degeneration guard: aborts a turn when output collapses
    // into a short repeating unit. `enabled: false` disables it entirely
    // (for legitimately repetitive output). Orthogonal to the tool-level
    // doom-loop guard.
    degeneration: z
      .object({
        enabled: z.boolean().optional(),
        windowChars: z.number().int().min(100).max(100_000).optional(),
        maxPeriod: z.number().int().min(2).max(10_000).optional(),
        minRepeats: z.number().int().min(2).max(10_000).optional(),
        threshold: z.number().min(0.5).max(1).optional(),
        checkEveryChars: z.number().int().min(100).max(1_000_000).optional(),
      })
      .strict()
      .optional(),
    // Hard byte limit a single `read_file` buffers; larger files are refused
    // before reading. Default 64 MiB. Line windows don't bypass it — a window
    // still reads the whole file, so the gate is on total size.
    maxReadBytes: z.number().int().min(4096).optional(),
    // `grep` search backend. "rg" (default) / "auto": packaged `@vscode/ripgrep`
    // or PATH `rg`, walker fallback. "walker": JS walker only.
    grep: z
      .object({ backend: z.enum(["walker", "rg", "auto"]).optional() })
      .strict()
      .optional(),
    // Instruction-file discovery. The hierarchical walk for CODEPILOT.md /
    // AGENTS(.override).md / CLAUDE(.local).md stops at the git toplevel (or
    // cwd when not in a repo); `walkToHome: true` walks up to home instead.
    memory: z
      .object({
        walkToHome: z.boolean().optional(),
        // Byte budget for the instruction files injected verbatim into the
        // system prompt (default 32 KiB; 0 disables injection).
        instructionsMaxBytes: z.number().int().nonnegative().optional(),
        // Query-time progressive recall: before a turn, pick the few memory
        // topic files most relevant to the query and attach their (truncated)
        // bodies to the volatile per-turn context so a relevant note is not
        // missed. Default on; disabled when auto-memory is off.
        autoRecall: z.boolean().optional(),
        // Max topic files recalled per turn. Default 5.
        recallMax: z.number().int().positive().max(20).optional(),
        // Interactive writes only on explicit user ask (default).
        // `"free"` restores silent project-scope memory_write.
        agentWrite: z.enum(["explicit", "free"]).optional(),
        // Background session→drafts extract. Default off.
        autoExtract: z.boolean().optional(),
      })
      .strict()
      .optional(),
    autoApprove: z.array(z.string().min(1)).optional(),
    permissions: PermissionRulesSchema.optional(),
    sandbox: SandboxConfigSchema.optional(),
    // Extra secret-redaction patterns on top of the built-in floor (AWS/OpenAI/
    // Anthropic/GitHub keys, PEM blocks, bearer tokens, connection strings). A
    // malformed regex is skipped; the built-in floor always runs.
    redact: z
      .object({
        patterns: z
          .array(
            z.object({
              name: z.string().min(1),
              regex: z.string().min(1),
              flags: z.string().optional(),
              replace: z.string().optional(),
            }),
          )
          .optional(),
      })
      .strict()
      .optional(),
    // 0 = unlimited. Positive caps the agent↔tool loop for CI / unattended
    // runs.
    maxTurns: z.number().int().min(0).max(10_000).optional(),
    // Soft convergence ceiling that applies even when maxTurns is unlimited:
    // after this many turns the loop winds down and disables tool calls for the
    // final turn. 0 = disabled.
    convergenceCap: z.number().int().min(0).max(10_000).optional(),
    // Fine-grained convergence / no-progress thresholds (all default to
    // built-in constants). `cap` aliases the soft convergence ceiling (0 = off);
    // the no-progress gradient and wind-down offsets raise or relax backstops.
    // Orthogonal to doomLoop.
    convergence: z
      .object({
        // Soft convergence ceiling (same meaning as convergenceCap; 0 = off).
        cap: z.number().int().min(0).max(10_000).optional(),
        // Turns of slack between where wind-down starts and the hard break.
        hardSlack: z.number().int().min(0).max(1000).optional(),
        // No-durable-progress turn count that triggers the soft nudge.
        noProgressSoft: z.number().int().min(1).max(10_000).optional(),
        // …the stronger nudge.
        noProgressStrong: z.number().int().min(1).max(10_000).optional(),
        // …the tool lock + honest handoff (0 = off; peers leave this off by default).
        noProgressLock: z.number().int().min(0).max(10_000).optional(),
        // Exploration-stall soft / strong / lock (lock 0 = off by default).
        noExplorationSoft: z.number().int().min(1).max(10_000).optional(),
        noExplorationStrong: z.number().int().min(1).max(10_000).optional(),
        noExplorationLock: z.number().int().min(0).max(10_000).optional(),
        // How many turns before the ceiling to emit the "turns left" nudge.
        remainingNudgeAt: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
    // Loop-detection thresholds + per-tool exclusions. Unset = built-in
    // constants; see DoomLoopConfigSchema.
    doomLoop: DoomLoopConfigSchema,
    // When true, a mid-tools steer skips not-yet-started calls (the "next
    // tool call" boundary). Default false: finish the planned batch first.
    steerLandsAtToolBoundary: z.boolean().optional(),
    // Auto-continue after crash-recovery seals a stale running claim.
    // Default false — hosts call Session.resumeInterrupted() explicitly.
    resumeInterruptedTurns: z.boolean().optional(),
    // Crash-loop guard for auto-resume (same fingerprint / 10 min). Default 3.
    resumeInterruptedRestartLimit: z.number().int().min(1).max(20).optional(),
    // code_mode execution runtime. "subprocess" (default) runs JavaScript in a
    // child process wrapped by the OS sandbox; "vm" runs in-process without OS
    // isolation. Both expose the same tool API and path guard.
    codeMode: z
      .object({
        // When false, do not register the `code_mode` tool (default true).
        enabled: z.boolean().optional(),
        runtime: z.enum(["vm", "subprocess"]).optional(),
        // When true (default while enabled), shrink provider tools[] to the
        // direct allowlist; deferred tools go through code_mode.tools.*.
        deferredWire: z.boolean().optional(),
      })
      .strict()
      .optional(),
    // Local reasoning-tier overrides applied ahead of the remote/bundled catalog.
    modelReasoning: z
      .object({
        wires: z.record(z.string(), z.unknown()).optional(),
        overrides: z
          .array(
            z.object({
              match: z.string().min(1),
              wire: z.string().min(1),
              levels: z.array(z.enum(["minimal", "low", "medium", "high", "xhigh", "max"])),
              default: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
              budgets: z.record(z.string(), z.number().int().positive()).optional(),
              description: z.string().optional(),
            }),
          )
          .optional(),
      })
      .strict()
      .optional(),
    // Per-model tool-exposure downgrade: hide `drop` tools from models matching
    // `models` (glob over the model id). Applied AFTER mode filtering (only
    // removes, never adds). Empty/unset = no downgrade.
    toolExposure: z
      .array(
        z.object({
          models: z.array(z.string().min(1)).min(1),
          drop: z.array(z.string().min(1)).min(1),
        }),
      )
      .optional(),
    // Edit primitive per model: auto = apply_patch for patch-trained models,
    // edit_file otherwise (only one is advertised); both = advertise both.
    editTool: z.enum(["auto", "apply_patch", "edit_file", "both"]).optional(),
    turnRetries: z.number().int().min(0).max(10).optional(),
    // When true, command hooks run under the same OS sandbox as `bash`
    // (Seatbelt / bwrap) instead of unsandboxed. Opt-in; default off.
    hookSandbox: z.boolean().optional(),
    // Max consecutive Stop-hook continues before forcing end (default 8).
    stopHookBlockCap: z.number().int().min(0).max(100).optional(),
    // Max parallel-safe tool calls running concurrently in one turn (default 10).
    maxToolConcurrency: z.number().int().min(1).max(64).optional(),
    // Sub-agent (`task` tool) scale knobs. Defaults live in tools/task.ts.
    // subagentTimeoutMs: per-sub-agent wall-clock budget (ms); unset = none.
    subagentTimeoutMs: z.number().int().positive().max(86_400_000).optional(),
    // subagentMaxDepth: nesting depth (default 3). 1 disables grandchildren.
    subagentMaxDepth: z.number().int().min(1).max(10).optional(),
    // subagentMaxThreads: concurrent sub-agents (default 6) — the main brake.
    subagentMaxThreads: z.number().int().min(1).max(64).optional(),
    // subagentMaxTotal: cumulative spawn cap for the whole run (default 200).
    subagentMaxTotal: z.number().int().min(1).max(100_000).optional(),
    // subagentPermissions: whether a built-in sub-agent shares the parent's
    // live PermissionEngine ("inherit", default) or gets a fresh independent
    // one ("independent") so a mid-session parent grant doesn't widen it.
    // Custom agents with their own permissionMode are always independent.
    subagentPermissions: z.enum(["inherit", "independent"]).optional(),
    // Built-in Stop validity gate (default off). By default the result is
    // advisory (non-blocking); `forceContinue: true` opts into block→re-run
    // behaviour (bounded by stopHookBlockCap).
    stopVerify: z
      .union([
        z.boolean(),
        z.enum(["off", "prompt", "tests"]),
        z
          .object({
            mode: z.enum(["off", "prompt", "tests"]),
            forceContinue: z.boolean().optional(),
          })
          .strict(),
      ])
      .optional(),
    // Opt-in: expose the `harness_bridge` tool (invoke external agent CLIs as
    // sandboxed subprocesses). Default off.
    enableHarnessBridge: z.boolean().optional(),
    // harness_bridge backend tuning. Default drives the harness through its
    // one-shot CLI and scrapes stdout. `allowProtocol` opts into a harness's
    // official protocol backend for a structured answer, taken only when set
    // AND the call asks for it.
    harnessBridge: z
      .object({
        // Permit the protocol backend to be selected. Default false → only the
        // CLI path is ever used, regardless of a tool call's `backend`.
        allowProtocol: z.boolean().optional(),
        // Override the protocol backend's launch command (argv). Default
        // `["codex", "app-server"]`. For testing or a pinned binary path.
        codexAppServerCommand: z.array(z.string().min(1)).optional(),
        // Child-process credential scrubbing. By default the spawned harness
        // does NOT inherit secret-like env vars. `envKeep` adds keys back,
        // `envScrub` force-removes keys, `scrubSecrets: false` inherits the full
        // parent env (not recommended).
        scrubSecrets: z.boolean().optional(),
        envKeep: z.array(z.string().min(1)).optional(),
        envScrub: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    // When true, suggest_mode switches apply without re-asking the user
    // (the model proposes, the switch happens). Default off → user confirms.
    autoAcceptModeSuggestions: z.boolean().optional(),
    // Execution-reliability guards (anti-hallucination).
    // consistencyCheck: verify messages sent to the provider match the persisted
    // event log — "off" | "warn" (default) | "throw".
    consistencyCheck: z.enum(["off", "warn", "throw"]).optional(),
    hooks: HooksConfigSchema.optional(),
    fallbacks: z.array(ProviderPresetSchema).optional(),
    // Failover routing policy for `fallbacks`. Only transient pressure
    // (rate-limit / overload / 5xx / transport) cascades by default; auth and
    // invalid-request errors never do. `onQuota` defaults to "fail" (quota is
    // usually account-wide) rather than "next".
    fallbackPolicy: z
      .object({ onQuota: z.enum(["next", "fail"]).optional() })
      .strict()
      .optional(),
    // Virtual models (`virtual/<id>`): effort level → physical model id on the session's provider; `default` covers unrouted levels.
    virtualModels: z.record(z.object({
      name: z.string().min(1).optional(), description: z.string().optional(),
      levels: z.record(z.string().min(1)),
    }).strict()).optional(),
 // Provider HTTP retry tuning (429/5xx backoff); defaults are generous so rate-limited gateways don't abort long runs.
    maxRetries: z.number().int().positive().max(20).optional(),
    baseRetryDelayMs: z.number().int().positive().max(120_000).optional(),
    maxRetryDelayMs: z.number().int().positive().max(600_000).optional(),
 // Fail fast once the next rate-limit backoff exceeds this (ms). Default 30000.
    retryAbortOnDelayMs: z.number().int().nonnegative().max(600_000).optional(),
 // Stream idle watchdog: silence aborts the stream as a transient stall so retry engages. Default 90000; 0 disables.
    streamIdleTimeoutMs: z.number().int().nonnegative().max(600_000).optional(),
 // v2 additions -----------------------------------------------------
    models: ModelsConfigSchema.optional(),
    providers: ProvidersConfigSchema,
    skills: SkillsConfigSchema,
    logging: LoggingConfigSchema,
    telemetry: TelemetryConfigSchema,
    usage: UsageConfigSchema,
    sessions: SessionsConfigSchema,
    statusLine: StatusLineConfigSchema,
    webFetch: WebFetchConfigSchema.optional(),
    webSearch: WebSearchConfigSchema.optional(),
    imageGen: ImageGenConfigSchema.optional(),
    videoGen: VideoGenConfigSchema.optional(),
 // Agent runtime: name of a registered AgentRuntime driving the prompt loop,
 // plus an opaque options bag (a plugin runtime defines and validates its own
 // option shape, so strict-mode can't enumerate them here).
    runtime: z.string().min(1).optional(),
    runtimeOptions: z.record(z.string().min(1), z.unknown()).optional(),
 // First-run onboarding marker: set (ISO timestamp) once the first-launch
 // setup guide has been shown, so the TUI never auto-opens it again. User-scope.
    onboardedAt: z.string().optional(),
 // Profile composition: named partial configs, activated via `activeProfile`
 // (config key, CODEPILOT_PROFILE env var, or `--profile <name>` CLI flag).
    profiles: z
      .record(
        z.string().min(1),
        z.lazy((): z.ZodType<unknown> => CodepilotConfigSchema)
      )
      .optional(),
    activeProfile: z.string().min(1).optional(),
    // Model gateway: one endpoint serving every wire dialect (D13).
    gateway: GatewayConfigSchema.optional(),
  })
  .strict();

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;
export type ModelModality = z.infer<typeof ModelModalitySchema>;
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
export type ProviderPreset = z.infer<typeof ProviderPresetSchema>;
export type ProvidersConfig = Record<string, ProviderPreset>;
export type GatewayToken = z.infer<typeof GatewayTokenSchema>;
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;
export type LoggingConfig = z.infer<typeof LoggingConfigSchema>;
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;
export type UsageConfig = z.infer<typeof UsageConfigSchema>;
