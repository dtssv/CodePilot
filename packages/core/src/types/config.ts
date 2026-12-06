import type { GatewayConfig } from "../config/config.js";
import type { ReasoningEffort } from "../config/reasoningEffort.js";
import type { StatusLineConfig } from "../config/statusLine.js";
import type { HookEntryConfig, HookEventName, HooksConfig } from "./hooks.js";
import type { AgentMode, PermissionMode } from "./modes.js";
import type { PermissionRequest, PermissionRules, SandboxConfig } from "./permissions.js";
import type { ProviderFallbackConfig, ProviderName } from "./provider.js";

export interface McpServerConfig {
/** Transport selector. Defaults to "stdio" when omitted (back-compat). */
  type?: "stdio" | "sse" | "http";
 /** Protocol revision preference. `"2026-07-28"` speaks only the stateless
  * revision (no initialize handshake); omitted probes legacy first and falls
  * back to stateless when the server rejects the handshake. */
  protocol?: "2026-07-28";
 /** stdio: executable to spawn. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
 /** stdio: parent environment variable names passed through on top of the
  * baseline allowlist (mcpChildEnv). */
  envPassthrough?: string[];
 /** stdio: `true` inherits the full parent environment (user/managed servers
  * only; ignored for project-sourced servers). Default `false`: only the
  * baseline allowlist plus `envPassthrough` and `env` are passed. */
  inheritEnv?: boolean;
 /** stdio: run the server inside the OS sandbox (default off, or on for all
  * servers via `mcpSandbox`). The object form opts in and adds writable paths
  * beyond the workspace, temp dirs and package-manager caches; `false` opts
  * out of `mcpSandbox`. No effect when the session sandbox is off. */
  sandbox?: boolean | { writablePaths?: string[] };
 /** sse / http: endpoint URL. */
  url?: string;
 /** sse / http: extra HTTP headers (e.g. Authorization). */
  headers?: Record<string, string>;
 /** sse / http: OAuth 2.1 client id. If set (or if the server supports
 * dynamic registration), the client runs the Authorization Code + PKCE
 * flow on a 401 with `WWW-Authenticate: Bearer resource_metadata`. */
  oauthClientId?: string;
 /** sse / http: OAuth client secret, for confidential clients. Public
 * clients (the default) rely on PKCE alone and leave this unset. */
  oauthClientSecret?: string;
 /** sse / http: OAuth scopes to request. Defaults to the server-advertised
 * scopes or "openid profile". */
  oauthScopes?: string[];
  /** When true, keep the entry but do not start the server. */
  disabled?: boolean;
 /** How this server's tools reach the model. Default `codemode`: tools stay
  * off the provider wire and are reachable through code_mode / the mcp
  * meta-tool discovery paths. `direct` declares tools on the wire like
  * builtins (small, frequently used sets). `hidden` never registers the
  * tools — unreachable by any path. `deferred` is accepted and behaves as
  * `codemode`: discovery rides the same indirect mechanisms. */
  exposure?: "direct" | "codemode" | "deferred" | "hidden";
 /** Per-tool overrides of `exposure`. Keys are exact server tool names or
  * patterns where `*` matches any characters; exact names win over patterns,
  * and among patterns the first match wins. */
  toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden">;
  /** Per-server wall-clock for tool/resource/prompt calls (ms). Overrides
   * global `mcpToolTimeoutMs` for this server only. */
  timeoutMs?: number;
}


/** Convergence / no-progress thresholds. Every field is optional; an unset
 * field falls back to the built-in constant. See `CodepilotConfig.convergence`. */
export interface ConvergenceConfig {
  /** Soft convergence ceiling (same as `convergenceCap`; 0 disables it). */
  cap?: number;
  /** Turns of slack between where wind-down starts and the hard break. */
  hardSlack?: number;
  /** No-durable-progress turn count that triggers the soft nudge (default 5). */
  noProgressSoft?: number;
  /** …the stronger nudge (default 8). */
  noProgressStrong?: number;
  /** …the tool lock + honest handoff (default 0 = off). Opt-in soft land. */
  noProgressLock?: number;
  /** Exploration soft nudge (default 8). */
  noExplorationSoft?: number;
  /** …the stronger exploration nudge (default 12). */
  noExplorationStrong?: number;
  /** …exploration tool lock (default 0 = off). Opt-in soft land. */
  noExplorationLock?: number;
  /** Turns before the ceiling at which the "turns left" nudge fires (default 2). */
  remainingNudgeAt?: number;
}

/** Loop-detection thresholds + exclusions. Every field is optional; an unset
 * field falls back to the built-in constant. See `CodepilotConfig.doomLoop`. */
export interface DoomLoopConfig {
  /** Exact-repetition count at which a call is WARNED (default 3). */
  warnAt?: number;
  /** Exact-repetition count at which a call is REFUSED (default 4). */
  refuseAt?: number;
  /** Sliding window size for rotating-batch detection (default 6). */
  seqWindow?: number;
  /** Overlap count within the window that trips a rotating loop (default 4). */
  seqRepeat?: number;
  /** Whether a tripped rotating-batch loop (layer 2) REFUSES the call (default
   * true) or only WARNS. The counterpart of `refuseAt: 0` for layer 2. */
  seqRefuse?: boolean;
  /** Overlapping re-read count for `read_file` that WARNS (default 3). */
  pathWarnAt?: number;
  /** Window-overlap fraction counting as a re-read spiral (default 0.6). */
  pathOverlap?: number;
  /** Tool names or `tool::glob` patterns excluded from layer 1/2 counting. */
  exclude?: string[];
}

export interface CodepilotConfig {
  provider?: ProviderName;
  model?: string;
  smallModel?: string;
 /** API key; otherwise read from env: ANTHROPIC_API_KEY / OPENAI_API_KEY / GITHUB_TOKEN. */
  apiKey?: string;
 /** OpenAI-compatible base URL (e.g. DeepSeek / vLLM / Ollama). For the
 * `azure` provider this is the Azure OpenAI resource endpoint, e.g.
 * `https://<resource>.openai.azure.com`. */
  baseURL?: string;
 /** Azure OpenAI `api-version` query param. Only used when `provider` is
 * `azure`; defaults to a recent GA version when omitted. */
  azureApiVersion?: string;
 /** OpenAI API dialect. `chat` (default) uses `/v1/chat/completions`;
 * `responses` uses the newer `/v1/responses` endpoint (tool calls and
 * reasoning stream as named events). Only consulted when `provider` is
 * `openai`; other providers ignore it. */
  apiStyle?: "chat" | "responses";
 /** Bedrock wire: "openai" (default; Bedrock's OpenAI-compatible endpoint) or
  * "messages" (native Anthropic Messages API with event-stream responses). */
  bedrockApi?: "openai" | "messages";
  /** Extra HTTP headers merged into provider requests (gateway requirements
   * such as OpenRouter). Auth headers still win on key collision. */
  headers?: Record<string, string>;
  permissionMode?: PermissionMode;
  maxTokens?: number;
 /** Token threshold to trigger compaction. */
  /** Model context window (tokens). Soft auto-compact fires near
   * `window × compactionThreshold`; every provider request is hard-trimmed
   * to stay under the usable window (window − output reserve − system). */
  contextWindow?: number;
 /** Soft mid-history fold target (tokens), capped by `contextWindow`. Unset →
  * no per-turn size-fold escalation. */
  maxContextTokens?: number;
 /** Count-based fold cap: keep at most this many tool_results. Opt-in — a tight
  * cap rewrites mid-history each turn and hurts prompt-cache hits. Unset → no
  * mid-history fold; 0 folds all old results. */
  maxToolResultsInContext?: number;
  /** Durable prune of old tool_result bodies (micro-fold overlay). Default
   * **off**: the mid-history rewrite busts the prompt-cache prefix. Enable only
   * when window pressure matters more than cache hits. */
  toolResultPrune?: boolean;
 /** Min chars for a tool_result to be prune-eligible (default 1200). */
  toolResultPruneMinChars?: number;
 /** Eligible chars that must accumulate before a prune pass runs (default 12000). */
  toolResultPruneTriggerChars?: number;
 /** Hard upper bound on bytes `read_file` buffers for a single read. A file
  * larger than this is refused before its contents are read, so a huge file
  * cannot OOM the process. Default 64 MiB; line windows do not bypass it. */
  maxReadBytes?: number;
 /** `grep` search backend. "rg" (default) / "auto" use packaged `@vscode/ripgrep`
  * or `rg` on PATH (walker fallback if absent/failed). "walker" forces the
  * dependency-free JS file walker. */
  grep?: { backend?: "walker" | "rg" | "auto" };
 /** Auto-compaction trigger as a fraction of the context window (0–1).
 * Default 0.92. Checked before each model turn during a long tool loop,
 * not only after the prompt ends. Set `autoCompact: false` to disable
 * (manual `/compact` still works). */
  compactionThreshold?: number;
 /** Master toggle for auto-compaction. When false, the session never
 * auto-compacts regardless of token pressure; the user must invoke
 * `/compact` explicitly. Default true. */
  autoCompact?: boolean;
 /** Emergency overflow recovery may compact once after the provider rejects a
  * request for context overflow, independent of automatic threshold compaction.
  * Default true; set false to use only send-view shrinking. */
  emergencyCompactOnOverflow?: boolean;
 /** Consecutive failed/ineffective auto-compactions before the circuit breaker
  * disables auto-compaction for the session. A failure is a throw, a no-change
  * result, or a success that left the transcript still over the hard trigger.
  * A manual `/compact` can still run and, if it gets back under budget,
  * re-enables auto-compaction. Default 3. */
  autoCompactMaxConsecutiveFailures?: number;
 /** Paths listed (not body-inlined) after a summary compaction drops the turns
  * that read them. Default 5; 0 disables the list. */
  compactRestoreFiles?: number;
 /** Snapshot the whole workspace (shadow git repo) around each turn so /undo
  * also reverts files changed by bash/MCP. Git workspaces only. Default true. */
  undoTracksShell?: boolean;
 /** Run every stdio MCP server inside the OS sandbox unless it sets
  * `sandbox: false` (default false: only servers that opt in). */
  mcpSandbox?: boolean;
 /** Environment of model-run shells (bash, background jobs, code mode). They
  * inherit the full environment by default; `excludeSecrets` withholds names
  * containing KEY/SECRET/TOKEN/PASSWORD/CREDENTIAL except `passthrough`
  * entries (exact names or `*` globs). */
  shellEnv?: { excludeSecrets?: boolean; passthrough?: string[] };
 /** Default shell executable for the bash tool and `!`/`!!` commands; a
  * per-call shell argument still wins over this. */
  shellPath?: string;
 /** Setup newline-joined before every bash tool command and every `!`/`!!`
  * command — alias files, env exports. Runs per command: keep it fast and
  * non-interactive. */
  shellCommandPrefix?: string;
 /** Tuning for the `auto` permission mode's background classifier (see
  * {@link PermissionMode}). Only consulted when the mode is `auto`. */
  permissionAuto?: {
   /** Consecutive classifier denials before the engine stops trusting the
    * classifier and falls back to an interactive prompt for the current ask.
    * A misfiring classifier must be able to hand control back to the human.
    * Default 3. */
   maxConsecutiveDenials?: number;
   /** Total classifier denials in a session before every subsequent soft ask
    * falls back to an interactive prompt (regardless of the consecutive
    * streak). 0 disables the total cap. Default 10. */
   maxTotalDenials?: number;
  };
 /**
  * When true, a mid-tools user steer skips not-yet-started tool calls (the
  * "next tool call" boundary). Default false: finish the planned batch, then
  * drain the steer at the next turn top.
  */
  steerLandsAtToolBoundary?: boolean;
 /** For `dont-ask` mode: when true, a denied soft ask carries a short standard
  * feedback note to the model ("configured to run without prompts — add an
  * allow rule to enable this") instead of a bare "permission denied". Default
  * true. */
  /**
   * When true, after crash-recovery seals a stale `running` claim the session
   * automatically continues the turn (`resumeInterrupted`). Default false —
   * hosts show Continue and call {@link Session.resumeInterrupted} explicitly.
   */
  resumeInterruptedTurns?: boolean;
  /**
   * Max auto-resumes for the same history fingerprint inside a 10-minute
   * window before auto-resume is suppressed (crash-loop guard). Default 3.
   * Manual Continue still works.
   */
  resumeInterruptedRestartLimit?: number;
  dontAskFeedback?: boolean;
 /** Models to treat as HIGH-RISK: when the active model id matches one of these
  * (substring, case-insensitive), persisted allow rules are IGNORED during
  * permission matching (deny/ask + safety floors still apply), so a broad allow
  * cannot vouch for a destructive call. Session "always" grants kept unless
  * `highRiskDropSessionAllows` is set. */
  highRiskModels?: string[];
 /** When true, a high-risk model (see {@link highRiskModels}) additionally
  * ignores this-session "always allow" grants, not only persisted ones.
  * Default false. */
  highRiskDropSessionAllows?: boolean;
 /** Inline (Tab) code completion for editor plugins. Off by default; gated to a
  * lightweight model (`completion.model` or `smallModel`), OFF when that is the
  * main chat model. Ignored by non-editor clients. */
  completion?: {
   /** Master toggle. Default false. */
   enabled?: boolean;
   /** Explicit lightweight completion model on the same provider/apiKey.
    * Overrides the smallModel gate when set. */
   model?: string;
   /** Debounce before firing after the user pauses typing (ms). Default ~200. */
   debounceMs?: number;
   /** Soft cap on suggestion length (tokens). Default small (see core). */
   maxTokens?: number;
   /** Use the provider's native fill-in-the-middle endpoint
    * (OpenAI-compatible `/v1/completions` with `suffix`) instead of the prompted
    * chat path. Opt-in: only enable when the completion model is a FIM/Coder
    * model (DeepSeek-Coder, Codestral, Qwen-Coder, …). Default false. */
   fim?: boolean;
  };
 /** Prompt-cache warming (opt-in). When true, keep an Anthropic ephemeral
  * cache alive across idle gaps by replaying the last request (1-token output
  * cap) at ~90% of the cache TTL, but only when expected savings beat the
  * warm's own cost. Default false. */
  cacheWarming?: boolean;
 /** Prompt-cache breakpoint lifetime (Anthropic). "5m" (default) uses the
  * standard ephemeral TTL; "1h" asks for the extended one-hour TTL (lower miss
  * rate after long idle gaps, higher cache-write price). Endpoints that do not
  * support the extended TTL silently fall back to 5m. */
  promptCache?: { ttl?: "5m" | "1h" };
 /** Count tokens with BPE (`gpt-tokenizer`, o200k_base) instead of the
  * built-in heuristic. Default true; set false to keep the heuristic. */
  preciseTokens?: boolean;
 /** Structured audit log. `true` logs tool calls/results/errors to
  * `~/.codepilot/audit/`; an object may set a custom `dir`. Default off. */
  audit?: boolean | { dir?: string };
  mcpServers?: Record<string, McpServerConfig>;
 /** Allowlist of MCP server names permitted to start. Empty/omitted = no
  * restriction (every configured, non-disabled server starts). When non-empty,
  * a server whose name is not listed is refused start and a note is logged.
  * Intended for a managed layer to pin which MCP servers may run. */
  mcpAllowedServers?: string[];
 /** Opt-in inbound channels: deliver allowlisted MCP server notifications into
  * the session as a synthesized user message. Default off (omitted). A narrow,
  * auditable relay, not a general permission bridge. */
  inboundChannels?: {
    /** Master switch. Default false → no inbound delivery. */
    enabled?: boolean;
    /** Allowlist entries match a notification by `server:method`, bare `method`,
     * or bare `server`. Empty/omitted with `enabled` relays nothing. */
    allow?: string[];
  };
 /** Language-server configs for the `lsp_navigate` tool. Omit to use the
 * built-in TypeScript/JavaScript default. */
  lsp?: {
    servers?: Array<{ command: string; args?: string[]; languages: string[]; initializationOptions?: Record<string, unknown> }>;
    /** Language-server errors after each file write, and the `diagnostics`
     * tool's fallback when no IDE answers. Uses a server only when its
     * command is on PATH. Default true. */
    diagnostics?: boolean;
    /** How long a write waits for fresh diagnostics. Default 5000. */
    diagnosticsTimeoutMs?: number;
  };
  /** Formatters run on each file the agent writes, keyed by name. `$FILE` in
   * `command` is the absolute path; matched by `extensions`. Runs in the
   * session sandbox. None by default. */
  formatter?: Record<
    string,
    { command: string[]; extensions: string[]; disabled?: boolean; environment?: Record<string, string> }
  >;
 /** How external MCP tools are surfaced to the model:
 * - "lazy": hide individual schemas, expose a single `mcp` meta-tool (keeps
 *   the prompt small).
 * - "eager": advertise every MCP tool directly.
 * - "auto" (default): eager when few, lazy once many. */
  mcpToolDiscovery?: "auto" | "lazy" | "eager";
 /** Tool-count threshold for `auto` to switch from eager to lazy. Default 2. */
  mcpLazyThreshold?: number;
 /** Wall-clock ceiling (ms) for a single MCP tool/resource/prompt call. Default 60000. */
  mcpToolTimeoutMs?: number;
 /** Wall-clock ceiling (ms) for MCP initialize + list discovery. Default 120000. */
  mcpStartupTimeoutMs?: number;
 /** Progressive disclosure for plugin-contributed tools, mirroring the MCP
  * controls. "eager" (default) advertises every plugin tool schema each turn;
  * "lazy" (or "auto" past `pluginLazyThreshold`) hides the individual schemas
  * and exposes a single `tool_catalog` meta-tool (list/describe/call/batch).
  * Default behaviour is unchanged (eager). */
  pluginToolDiscovery?: "auto" | "lazy" | "eager";
 /** Plugin capability enforcement. Default false (legacy): plugins omitting
  * `manifest.permissions` keep their hooks/MCP/runtime. When true, undeclared
  * gated capabilities are refused. Plugins declaring `permissions` are always
  * enforced regardless of this flag. */
  pluginStrictPermissions?: boolean;
 /** Tool-count threshold for plugin `auto` to switch to lazy. Default 8. */
  pluginLazyThreshold?: number;
 /** Context-gauge precision. "off" (default) uses the local estimate for
  * `/context`. "on-demand" allows `/context --precise` (or a UI action) to call
  * the provider's token-count API once for an exact count; precise counting is
  * never automatic and never feeds the compaction threshold. */
  context?: { preciseCount?: "off" | "on-demand" };
  /** Live streaming-degeneration guard that stops a turn when the output
   * collapses into a short repeating unit. Defaults match the built-in
   * constants; `enabled: false` disables the guard entirely. Orthogonal to the
   * tool-level doom-loop guard. */
  degeneration?: {
    enabled?: boolean;
    windowChars?: number;
    maxPeriod?: number;
    minRepeats?: number;
    threshold?: number;
    checkEveryChars?: number;
  };
 /** Instruction-file discovery. By default the hierarchical walk for
  * CODEPILOT.md / AGENTS(.override).md / CLAUDE(.local).md stops at the git
  * toplevel (or the cwd when not in a repo). `walkToHome: true` walks up to the
  * user's home directory instead. */
  memory?: {
    walkToHome?: boolean;
    /** Byte budget for instruction files injected verbatim into the system
     * prompt. Default 32 KiB; 0 disables injection. */
    instructionsMaxBytes?: number;
    /** Query-time progressive recall of relevant memory topic files into the
     * volatile per-turn context. Default on; skipped when auto-memory is off. */
    autoRecall?: boolean;
    /** Max topic files recalled per turn. Default 5. */
    recallMax?: number;
    /**
     * Write policy for the interactive agent (default `"explicit"`):
     * - `"explicit"` — `memory_write` only when the user asked to remember this
     *   turn; every write asks for confirmation (except yolo).
     * - `"free"` — legacy: project-scope writes are silent/auto-allowed.
     */
    agentWrite?: "explicit" | "free";
    /**
     * Background turn-end extract → drafts (then consolidation). Default
     * **false**. Set true to re-enable automatic session distillation.
     */
    autoExtract?: boolean;
  };
 /** Tool names or bash command regexes that auto-approve.
 * @deprecated prefer `permissions.allow` (same rule syntax). */
  autoApprove?: string[];
 /** allow/ask/deny permission rule lists. See {@link PermissionRules}. */
  permissions?: PermissionRules;
 /** OS-level sandbox policy. Default: workspace-write, fail-closed. */
  sandbox?: SandboxConfig;
 /** Extra secret-redaction patterns applied to tool output, on top of the
  * built-in floor (which always runs and cannot be disabled here). */
  redact?: { patterns?: Array<{ name: string; regex: string; flags?: string; replace?: string }> };
 /**
  * Cap on assistant↔tool round trips for one user prompt. Unset or `0` = no
  * limit (doom-loop/cancel/budget guards still stop the run). Set a positive
  * number for headless/CI cost bounds.
   */
  maxTurns?: number;
 /** Soft convergence ceiling that applies even when `maxTurns` is unlimited.
  * After this many turns the loop winds down: urges synthesis and hard-disables
  * tool calls for the final turn. Catches a weak model re-verifying with variant
  * commands (which the doom-loop guard can't). Unset = built-in default; `0` off.
  */
  convergenceCap?: number;
 /** Fine-grained convergence / no-progress thresholds. Every field defaults to
  * the built-in constant, so an absent block changes nothing. `cap` is an alias
  * for the soft convergence ceiling (0 disables it); the no-progress gradient
  * and wind-down offsets let a long task raise or relax the backstops. */
  convergence?: ConvergenceConfig;
  /** Model gateway: one endpoint serving every wire dialect (D13). */
  gateway?: GatewayConfig;
 /** Loop-detection thresholds + exclusions. Every field defaults to a built-in
  * constant, so an unset/empty object changes nothing. `exclude` lists tool
  * names or `tool::glob` patterns that are never counted toward the
  * exact-repetition or rotating-batch layers (dedup replay still applies). */
  doomLoop?: DoomLoopConfig;
 /** code_mode runtime: "subprocess" (default, child wrapped by the OS sandbox)
  * or "vm" (in-process Node vm without OS isolation). Either way tool calls
  * proxy back to the parent, so the API and path guard are identical.
  * `deferredWire` (default true): only a small direct allowlist rides the
  * provider `tools[]`; MCP/plugin and other builtins are reached via
  * `code_mode.tools.search/describe/call`. */
  codeMode?: {
    enabled?: boolean;
    runtime?: "vm" | "subprocess";
    deferredWire?: boolean;
    /** Cap on nested helper + tools.call invocations per execution; further
     * calls reject inside the script. Guards against runaway loops. */
    maxToolCalls?: number;
  };
  /** Local reasoning-tier overrides evaluated before the bundled/remote catalog. */
  modelReasoning?: import("../config/modelReasoning.js").ModelReasoningOverrides;
 /** Per-model tool-exposure downgrade. Each rule hides `drop` tools from any
  * model whose id glob-matches an entry in `models`. Applied after mode
  * filtering, so it can only remove tools. Lets a deployment keep the complex
  * tools (e.g. `code_mode`, `apply_patch`) away from models that serialize
  * them poorly, without affecting stronger models. Unset = no downgrade. */
  toolExposure?: { models: string[]; drop: string[] }[];
 /** Which edit primitive the model sees. `auto` (default): patch-trained models
  * get `apply_patch`, every other family gets `edit_file` — never both, so the
  * schema is smaller and the model cannot mix them. `apply_patch` /
  * `edit_file` force one for every model; `both` advertises both.
  * Applied after `toolExposure`; `write_file` is always kept. */
  editTool?: "auto" | "apply_patch" | "edit_file" | "both";
 /** How many times a turn whose stream failed transiently (dropped
 * connection, overloaded gateway) is regenerated before giving up.
 * Default 2; 0 disables. */
  turnRetries?: number;
 /** Max parallel-safe tool calls running concurrently in a single turn
  * (default 10). Bounds FD/I/O pressure on large read fan-outs. */
  maxToolConcurrency?: number;
 /** Optional per-sub-agent wall-clock budget in milliseconds. A sub-agent
 * (via the `task` tool) running longer is abandoned so a stuck worker
 * can't starve a parallel fan-out. Unset (default) means no timeout. */
  subagentTimeoutMs?: number;
 /** Max sub-agent nesting depth (default 3). Depth 0 is the top-level agent;
 * a sub-agent calling `task` is depth 1, etc. Enforced by withholding the
 * `task` tool once the cap is reached. */
  subagentMaxDepth?: number;
 /** Max sub-agents running concurrently across the whole session (default 6).
 * A shared semaphore enforces this; the main brake on fan-out speed/cost. */
  subagentMaxThreads?: number;
 /** Max total sub-agents a session may spawn across the whole run (default
 * 200). Bounds cumulative fan-out regardless of tree shape, so a deep/wide
 * tree can't fork-bomb the token budget. */
  subagentMaxTotal?: number;
  /** Per-run cost ceiling (USD) for one sub-agent; the run aborts at the next
   * agent-loop checkpoint once cumulative spend crosses it. Unset = unlimited. */
  subagentMaxCostUSD?: number;
 /** Whether a built-in sub-agent (explore/worker) shares the parent's live
  * PermissionEngine or runs under a fresh one. "inherit" (default) carries the
  * parent engine in; "independent" gives each its own engine so a mid-session
  * grant to the parent does not widen the sub-agent. Custom agents are always
  * independent. */
  subagentPermissions?: "inherit" | "independent";
 /** Lifecycle hooks (PreToolUse/PostToolUse/Notification/Stop). */
  hooks?: HooksConfig;
 /**
   * Max consecutive Stop-hook continues before the session forces the turn
   * to end. Default 8. Set `0` to never continue (first block still ends
   * the turn after one forced allow). Unset uses the default.
   */
  stopHookBlockCap?: number;
  /**
   * Built-in Stop validity gate (default `"off"`). `"prompt"`/`true`: small
   * model judges correctness; `"tests"`: run a detected project test command.
   */
  stopVerify?:
    | boolean
    | "off"
    | "prompt"
    | "tests"
    | { mode: "off" | "prompt" | "tests"; forceContinue?: boolean };
  /** Expose the `harness_bridge` tool (external agent CLI subprocess). Default off. */
  enableHarnessBridge?: boolean;
  /** harness_bridge backend tuning. The CLI (stdout-scrape) path is the default
   * and the fallback; opt in here to allow a harness's official protocol
   * backend where one exists. */
  harnessBridge?: {
    /** Permit the protocol backend when a tool call asks for it. Default false
     * → only the CLI path is used. */
    allowProtocol?: boolean;
    /** Override the protocol backend's launch argv. */
    codexAppServerCommand?: string[];
    /** Scrub secret-looking env keys from the spawned harness's environment.
     * Default true. Set false to inherit the full parent env (not recommended). */
    scrubSecrets?: boolean;
    /** Exact env key names to KEEP despite looking like secrets. */
    envKeep?: string[];
    /** Exact env key names to force-REMOVE in addition to the secret patterns. */
    envScrub?: string[];
  };
  /** Auto-apply model `suggest_mode` switches without re-asking. Default off. */
  autoAcceptModeSuggestions?: boolean;
  /**
   * Execution-reliability guard: verify provider messages match the persisted
   * event log before each request.
   * - `"off"` / `"warn"` (default) / `"throw"` (fail the turn, CI/tests).
   */
  consistencyCheck?: "off" | "warn" | "throw";
 /** When true, command hooks run under the same OS sandbox as `bash`
  * (Seatbelt / bwrap) instead of at full host trust. Default true; set false
  * only for hooks that intentionally need host-level access. */
  hookSandbox?: boolean;
 /** Ordered backup providers for automatic failover (rate limit / outage). */
  fallbacks?: ProviderFallbackConfig[];
 /** Failover routing policy for the `fallbacks` chain. Only transient pressure
  * (rate-limit / overload / 5xx / transport) cascades by default; auth and
  * invalid-request errors never cascade. `onQuota` governs an exhausted quota,
  * which is usually account-wide: default "fail" (surface it) over "next". */
  fallbackPolicy?: { onQuota?: "next" | "fail" };
 /** Virtual models selectable as `virtual/<id>`: effort level → physical
  * model id on the session's provider, `default` covering unrouted levels. */
  virtualModels?: Record<string, {
    name?: string;
    description?: string;
    levels: Record<string, string>;
  }>;
 /** Max HTTP retries on transient errors (429/5xx). Default 8. */
  maxRetries?: number;
 /** Base delay for exponential backoff (ms). Default 2000. */
  baseRetryDelayMs?: number;
 /** Cap for exponential backoff delay (ms). Default 60_000. */
  maxRetryDelayMs?: number;
 /** Abort retrying once the next backoff would exceed this (ms), surfacing
 * a recoverable error instead of blocking. Default 30_000. 0 disables. */
  retryAbortOnDelayMs?: number;
 /** Stream idle watchdog: no bytes for this long aborts the stream as a
  * transient stall (retried). Default 90_000. 0 disables. */
  streamIdleTimeoutMs?: number;
 /** Default collaboration mode for new sessions (default: "agent"). */
  agentMode?: AgentMode;
 /** Auto memory master toggle (default: true). When false, the agent never
 * writes auto-memory notes and the index is not loaded into the prompt. */
  autoMemoryEnabled?: boolean;
 /** Minimum hours between background memory-consolidation runs (default: 6). */
  memoryConsolidationMinHours?: number;
 /** Minimum accumulated draft notes before a consolidation runs (default: 5). */
  memoryConsolidationMinDrafts?: number;
 /** Directory for plan files. Default: `~/.codepilot/projects/<hash>/plans`.
 * Absolute, or relative to the project root when set. Plan files are
 * written here when the agent calls `plan` with action=done. */
  plansDirectory?: string;
 /** Directory for spec-driven-development artifacts (requirements.md /
 * design.md / tasks.md, one sub-folder per feature). Default:
 * `<cwd>/.codepilot/specs`. Absolute, or relative to the project root when
 * set. Unlike plans, specs default INSIDE the repo so they are reviewed and
 * versioned with the code they describe. */
  specDirectory?: string;
  /** Skill discovery configuration. `enabled: false` disables discovery
   * entirely; `dirs` adds extra skill root directories (relative to cwd);
   * `disabled` omits named skills (kept on disk, not advertised/loadable). */
  skills?: {
    enabled?: boolean;
    dirs?: string[];
    disabled?: string[];
  };
 /** web_fetch configuration: per-domain allowlist + cache TTL. */
  webFetch?: WebFetchConfig;
 /** web_search backend selection (duckduckgo | brave | serper | google). */
  webSearch?: WebSearchConfig;
 /** image_gen configuration. The `image_gen` tool is only registered when
 * this is present with a baseURL + apiKey (and not explicitly disabled) —
 * not every model/provider can generate images, so it's opt-in. */
  imageGen?: ImageGenConfig;
  videoGen?: ImageGenConfig;
 /** Model reasoning effort. Controls how much the model
 * "thinks" before responding. Providers that support it (OpenAI o-series,
 * DeepSeek) pass this through; others ignore it. Default undefined
 * (provider default). */
  reasoningEffort?: ReasoningEffort;
 /** Extended-thinking token budget (Anthropic). When set and > 0, enables a
  * `thinking` block with this budget; the model's reasoning streams as
  * reasoning deltas. Overrides the budget derived from `reasoningEffort`.
  * Non-Anthropic providers ignore it. Default undefined. */
  thinkingBudget?: number;
 /** Model output verbosity. Unlike `outputStyle` (which controls the
 * teaching posture), this is a direct verbosity hint some providers
 * honour. Default undefined (provider default). */
  modelVerbosity?: "low" | "medium" | "high";
 /** Status line. Either a built-in declarative preset (`type: "preset"`) that
 * renders model/mode/context/branch with no scripting, or a custom script
 * (`type: "command"`) the TUI spawns per update, feeding it a JSON payload on
 * stdin and rendering its stdout. */
  statusLine?: StatusLineConfig;
 /** Name of a registered `AgentRuntime` to drive this
 * session's agent loop instead of the built-in default loop. Undefined
 * (or "default") means the standard `runAgent` loop. Unknown names
 * throw at prompt time rather than silently degrading. Plugins register
 * custom runtimes via `runtimeRegistry.register` in their init hook. */
  runtime?: string;
 /** Per-runtime options, keyed by runtime name (e.g.
 * `{ mcts: { candidates: 4 } }`). Each runtime reads and validates its
 * own entry; unknown keys are ignored rather than rejected, so a plugin
 * runtime can define options the core knows nothing about. */
  runtimeOptions?: Record<string, unknown>;
 /** First-run onboarding marker. Set (to an ISO timestamp) once the user has
  * been shown the first-launch setup guide — whether they completed it or
  * skipped it — so the TUI never auto-opens the guide again. User-scope only. */
  onboardedAt?: string;
 /** Session-lifecycle tuning for a long-lived daemon. */
  sessions?: SessionsConfig;
}

/** Session-lifecycle tuning for a long-lived daemon. */
export interface SessionsConfig {
 /** When the daemon starts, sweep the sessions directory for any session whose
  * last status is in-flight (interrupted by crash/kill) and seal it to idle
  * before anyone reopens it. Seal-and-idle only — never re-enters the agent
  * loop (a prior run's side effects may already have executed). */
  reconcileOnBoot?: boolean;
 /** Delete non-pinned sessions whose transcript is older than this many days
  * (by mtime). 0 (default) never deletes. Pinned sessions are always exempt.
  * Swept fail-soft at daemon startup. */
  retentionDays?: number;
 /** When true, sessions not touched for `coldCompressAfterDays` days have their
  * plaintext JSONL compressed to a `.jsonl.br` sibling (brotli) to reclaim disk;
  * they are transparently decompressed when next opened. Default false. */
  coldCompress?: boolean;
 /** Days of inactivity before a session is eligible for cold compression when
  * `coldCompress` is on. Default 30. */
  coldCompressAfterDays?: number;
}

export interface WebFetchConfig {
 /** Hard allowlist of fetchable domains, matched by suffix (e.g. `github.com`
  * also matches `api.github.com`). When non-empty, a domain not on the list is
  * refused. When omitted/empty, every non-blocked domain is allowed. */
  allowedDomains?: string[];
 /** Domains always denied, matched by suffix (overrides allowedDomains). */
  blockedDomains?: string[];
 /** Cache TTL in minutes (default 15; set 0 to disable caching). */
  cacheTtlMinutes?: number;
  /**
   * When true, allow fetches whose DNS resolves to loopback / RFC1918 /
   * link-local / ULA. Default false (SSRF gate). Residual DNS-rebinding after
   * the preflight lookup is accepted without a network proxy.
   */
  allowLocal?: boolean;
}

/** image_gen configuration. Points at any OpenAI-images-compatible endpoint
 * (OpenAI `gpt-image-1`, or a compatible gateway) with its own key, kept
 * separate from the chat provider since image generation uses a different
 * model and often a different account. */
export interface ImageGenConfig {
 /** Base URL of the images API, e.g. `https://api.openai.com/v1`. Required
 * to enable the tool. The tool POSTs to `${baseURL}/images/generations`
 * (and `/images/edits` for image-to-image). */
  baseURL?: string;
 /** API key for the images endpoint. Supports `${ENV}` interpolation.
 * Required to enable the tool. */
  apiKey?: string;
 /** Image model id (default `gpt-image-1`). */
  model?: string;
 /** Explicit off switch even when baseURL/apiKey are present (default on). */
  enabled?: boolean;
}

/** Which search backend `web_search` uses. */
export type WebSearchProvider = "duckduckgo" | "brave" | "serper" | "google" | "custom";

/**
 * A user-defined HTTP search backend. URL/headers/body support `{query}`/`{max}`/
 * `{language}`/`{region}` placeholders + `${ENV}` interpolation; the JSON response
 * is mapped to hits via `resultsPath` + `fields`. Any JSON search API works.
 */
export interface CustomSearchTemplate {
 /** HTTP method. Default `GET`. */
  method?: "GET" | "POST";
 /** Request URL. Placeholders are URL-encoded. e.g.
  * `https://api.example.com/search?q={query}&n={max}`. */
  url: string;
 /** Request headers; values support `${ENV}` and placeholders. */
  headers?: Record<string, string>;
 /** Request body for POST; a JSON string with placeholders (NOT URL-encoded
  * inside JSON) or any raw string. Ignored for GET. */
  body?: string;
 /** Dot-path to the results array in the JSON response, e.g. `data.items`.
  * Omit when the response is itself an array. */
  resultsPath?: string;
 /** Which fields of each result hold the title / url / snippet. Each is a
  * dot-path relative to a result object. Defaults: `title` / `url` /
  * `snippet`. */
  fields?: { title?: string; url?: string; snippet?: string };
}

export interface WebSearchConfig {
 /** Search backend. Defaults to auto: if a provider API key is present
  * (config or env), that provider is used; otherwise the keyless
  * DuckDuckGo HTML scraper. */
  provider?: WebSearchProvider;
 /** API key for the chosen backend. Supports `${ENV}` interpolation.
  * When omitted, the tool falls back to the provider's conventional env
  * var (BRAVE_API_KEY / SERPER_API_KEY / GOOGLE_API_KEY). Unused by
  * DuckDuckGo. For `custom` / catalog engines, fills any unset `${ENV}`
  * placeholder in the HTTP template. */
  apiKey?: string;
 /** Google Programmable Search Engine id (`cx`). Required for the
  * `google` backend; falls back to the GOOGLE_CSE_ID env var. */
  cx?: string;
 /** Override the backend endpoint (advanced / self-hosted gateways). */
  endpoint?: string;
 /** Catalog engine id when `provider` is `custom` (e.g. `tavily`, `bocha`,
  * `searxng`). Lets settings round-trip the picker without matching on URL. */
  engineId?: string;
 /** Values for `${ENV}` placeholders in `custom` templates (e.g.
  * `{ SEARXNG_URL: "https://searx.example" }`). Process env wins when set;
  * otherwise these; otherwise `apiKey` as a last-resort fill for any
  * remaining placeholder. */
  env?: Record<string, string>;
 /** Preferred result language (ISO-639-1, e.g. `zh`/`en`/`ja`). When omitted,
  * auto-detected from the query (CJK vs. Latin). Mapped to each backend's native
  * param (DDG `kl`, Bing `setlang`, Brave `search_lang`, Google `lr`/`hl`). */
  language?: string;
 /** Preferred result region/country as an ISO-3166-1 alpha-2 code (e.g.
  * `cn`, `us`, `jp`). When omitted, inferred alongside `language`. Mapped to
  * DDG `kl`, Bing `cc`, Brave `country`, Google `gl`, Serper `gl`. */
  region?: string;
  /** Restrict results by recency: `day` | `week` | `month` | `year`. Mapped
   * to Brave `freshness`, Google `dateRestrict`, Serper `tbs`, DDG/Bing `df`.
   * When omitted, no recency filter is applied. */
  freshness?: "day" | "week" | "month" | "year";
 /** Only keep results whose host matches one of these domains (exact or
  * subdomain). Merged with per-call `allowed_domains` on the tool. */
  allowedDomains?: string[];
 /** Drop results whose host matches one of these domains. Merged with
  * per-call `blocked_domains` on the tool. */
  blockedDomains?: string[];
 /** HTTP template for the `custom` backend (provider: "custom"). Required
  * when provider is `custom`; ignored otherwise. Catalog engines write
  * their template here; a free-form custom engine edits it directly. */
  custom?: CustomSearchTemplate;
}
