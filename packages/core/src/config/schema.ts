import { z } from "zod";
import { PROVIDER_NAMES } from "@codepilot/contracts/provider.js";
import { REASONING_EFFORTS_NO_OFF } from "@codepilot/providers/reasoningEffort.js";
import { SandboxConfigSchema } from "@codepilot/sandbox/configSchema.js";
export { SandboxConfigSchema } from "@codepilot/sandbox/configSchema.js";
import { subagentConfigFields } from "@codepilot/subagent/configSchema.js";
import { GatewayConfigSchema } from "./schemaGateway.js";
import { HooksConfigSchema } from "@codepilot/hooks/configSchema.js";
import { McpServerConfigSchema } from "@codepilot/mcp/configSchema.js";
import {
  ModelsConfigSchema,
  ProviderPresetSchema,
  ProvidersConfigSchema,
} from "@codepilot/providers/schemaModels.js";
import { PermissionRulesSchema } from "@codepilot/permissions/configSchema.js";
import {
  ImageGenConfigSchema,
  VideoGenConfigSchema,
  WebFetchConfigSchema,
  WebSearchConfigSchema,
} from "@codepilot/tools/configSchema.js";
import { BrowserConfigSchema } from "@codepilot/browser/configSchema.js";

export {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  ModelCapabilitiesSchema,
  ModelModalitySchema,
  ModelsConfigSchema,
  ProviderPresetSchema,
  ProvidersConfigSchema,
} from "@codepilot/providers/schemaModels.js";
export type {
  ModelCapabilities,
  ModelModality,
  ModelsConfig,
  ProviderPreset,
  ProvidersConfig,
} from "@codepilot/providers/schemaModels.js";
export {
  GATEWAY_PROTOCOLS,
  GatewayConfigSchema,
  GatewayTokenSchema,
} from "./schemaGateway.js";
export type { GatewayProtocol } from "./schemaGateway.js";
export type { GatewayConfig, GatewayToken } from "./schemaGateway.js";
export { HookEntrySchema, HooksConfigSchema } from "@codepilot/hooks/configSchema.js";
export { McpServerConfigSchema } from "@codepilot/mcp/configSchema.js";
export { PermissionRulesSchema } from "@codepilot/permissions/configSchema.js";
export {
  CustomSearchTemplateSchema,
  ImageGenConfigSchema,
  VideoGenConfigSchema,
  WebFetchConfigSchema,
  WebSearchConfigSchema,
} from "@codepilot/tools/configSchema.js";


/** Skill discovery configuration. */
const SkillsConfigSchema = z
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
const DoomLoopConfigSchema = z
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
const LoggingConfigSchema = z
  .object({
    level: z.enum(["debug", "info", "warn", "error"]).optional(),
    file: z.string().min(1).optional(),
    console: z.boolean().optional(),
  })
  .strict()
  .optional();

/** Opt-in OTLP telemetry. OTEL_* env vars take precedence over these settings. */
const TelemetryConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    endpoint: z.string().url().optional(),
  })
  .strict()
  .optional();

/** Reserved for future usage reporting — currently a passthrough. */
const UsageConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    endpoint: z.string().url().optional(),
  })
  .strict()
  .optional();

/** Session-lifecycle tuning for a long-lived daemon. */
const SessionsConfigSchema = z
  .object({
    // On daemon boot, seal any session left in-flight (crash/kill) to idle.
    // Default true; false defers sealing until next open. Seal-and-idle only —
    // never re-enters the agent loop, to avoid double execution of side effects.
    reconcileOnBoot: z.boolean().optional(),
    // Opt-in unattended auto-resume of crash-sealed sessions at daemon boot.
    // Default false — unattended write execution changes the trust posture.
    resumeOnRestart: z.boolean().optional(),
    // Delete non-pinned sessions older than this many days by mtime. 0 (default)
    // never deletes; pinned sessions are always exempt. Swept at daemon startup.
    retentionDays: z.number().int().nonnegative().optional(),
    // Compress sessions untouched for `coldCompressAfterDays` days to `.jsonl.br`
    // (brotli), decompressed transparently on next open. Default false.
    coldCompress: z.boolean().optional(),
    // Inactivity threshold (days) for cold compression. Default 30.
    coldCompressAfterDays: z.number().int().positive().optional(),
    // Minutes an unreferenced artifact ages before becoming a sweep candidate.
    // References in any session JSONL always win. Default 10.
    artifactOrphanRetentionMinutes: z.number().int().nonnegative().optional(),
    // Minutes between recurring artifact sweeps. Default 360.
    artifactSweepIntervalMinutes: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

// Status line: declarative preset (no scripting) or custom command; union on
// `type`.
const StatusLineConfigSchema = z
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
    // Named model-instructions templates. A model capability's
    // `instructionsRef` keys into this map; the resolved text lands in the
    // static system-prompt tier as a model-sourced refinement section.
    instructionsTemplates: z.record(z.string(), z.string()).optional(),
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
    // Snapshot the workspace (shadow git) around each turn so /undo also reverts bash/MCP edits (git only; default true).
    undoTracksShell: z.boolean().optional(),
    // Sandbox every stdio MCP server that doesn't set `sandbox: false`.
    mcpSandbox: z.boolean().optional(),
    // Model-run shells inherit env; `excludeSecrets` withholds secret-looking names except `passthrough` entries (names/globs).
    shellEnv: z
      .object({ excludeSecrets: z.boolean().optional(), passthrough: z.array(z.string().min(1)).optional() })
      .optional(),
    // `shellPath`: default executable (per-call shell wins). `shellCommandPrefix`: setup newline-joined before every bash/`!` command.
    shellPath: z.string().min(1).optional(),
    shellCommandPrefix: z.string().optional(),
    // `auto` permission mode classifier tuning: denial caps past which it
    // falls back to an interactive prompt.
    // `pluginConfig`: per-plugin user settings, plugin name → key → value.
    pluginConfig: z
      .record(z.string().min(1), z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])))
      .optional(),
    permissionAuto: z
      .object({
        maxConsecutiveDenials: z.number().int().min(1).max(100).optional(),
        maxTotalDenials: z.number().int().min(0).max(10_000).optional(),
        // `reviewModel`: tier adjudicating reviews (default small).
        // `mainModelTools`: tool names that always review with the main model.
        reviewModel: z.enum(["small", "main"]).optional(),
        mainModelTools: z.array(z.string().min(1)).max(200).optional(),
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
    // Plugin capability enforcement. Default TRUE (strict): undeclared gated
    // capabilities (hooks / mcp / runtime / tools) are refused — plugins must
    // declare what they ship. Setting this to false consciously restores the
    // legacy passthrough for manifests that omit `permissions`. Plugins that
    // DO declare `permissions` are always enforced regardless of this flag.
    pluginStrictPermissions: z.boolean().optional(),
    // Plugin file watching for hot reload — default off (opt-in dev
    // experience); polling is the network-drive escape hatch.
    pluginWatch: z.boolean().optional(),
    pluginWatchPolling: z.boolean().optional(),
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
    // Session cost ceiling in USD, checked at turn boundaries against
    // cumulative provider-reported spend. 0/unset = uncapped.
    maxCostUSD: z.number().min(0).optional(),
    // Session cumulative input+output token ceiling, checked at turn
    // boundaries. Distinct from the per-request generation maxTokens.
    // 0/unset = uncapped.
    maxTotalTokens: z.number().int().min(0).optional(),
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
        // …the tool lock + honest handoff (0 = off by default).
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
    // Command hooks run under the same OS sandbox as `bash` (Seatbelt /
    // bwrap) unless explicitly set false for host-level access. Default true.
    hookSandbox: z.boolean().optional(),
    // Max consecutive Stop-hook continues before forcing end (default 8).
    stopHookBlockCap: z.number().int().min(0).max(100).optional(),
    // Max parallel-safe tool calls running concurrently in one turn (default 10).
    maxToolConcurrency: z.number().int().min(1).max(64).optional(),
    ...subagentConfigFields,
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
    browser: BrowserConfigSchema.optional(),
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
    // Model gateway: one endpoint serving every wire dialect.
    gateway: GatewayConfigSchema.optional(),
  })
  .strict();

export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;
export type LoggingConfig = z.infer<typeof LoggingConfigSchema>;
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;
export type UsageConfig = z.infer<typeof UsageConfigSchema>;
