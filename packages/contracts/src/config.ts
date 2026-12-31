import type { BrowserConfig } from "./browser.js";
import type { ConvergenceConfig, DoomLoopConfig } from "./doomLoop.js";
import type { GatewayConfig } from "./gateway.js";
import type { HooksConfig } from "./hooks.js";
import type { McpServerConfig } from "./mcp.js";
import type { AgentMode, PermissionMode } from "./modes.js";
import type { PermissionRules, SandboxConfig } from "./permissions.js";
import type { ProviderFallbackConfig, ProviderName } from "./provider.js";
import type { ReasoningEffort } from "./reasoningEffort.js";
import type { StatusLineConfig } from "./statusLine.js";
import type { ImageGenConfig, WebFetchConfig, WebSearchConfig } from "./web.js";

export interface CodepilotConfig {
  provider?: ProviderName | undefined;
  /** Preset id selected as the active endpoint (`providers[id]`). */
  activeProvider?: string | undefined;
  model?: string | undefined;
  smallModel?: string | undefined;
  /** Hard override for the agent's output language (e.g. `zh`, `en`, `ja`).
   * When set, an explicit directive is injected into the system prompt so all
   * responses, plans, and summaries use it regardless of message-language
   * mirroring. Omit to follow the user's language naturally. */
  language?: string | undefined;
  /** API key; otherwise read from env: ANTHROPIC_API_KEY / OPENAI_API_KEY / GITHUB_TOKEN. */
  apiKey?: string | undefined;
  /** OpenAI-compatible base URL (e.g. DeepSeek / vLLM / Ollama). For the
   * `azure` provider this is the Azure OpenAI resource endpoint, e.g.
   * `https://<resource>.openai.azure.com`. */
  baseURL?: string | undefined;
  /** Azure OpenAI `api-version` query param. Only used when `provider` is
   * `azure`; defaults to a recent GA version when omitted. */
  azureApiVersion?: string | undefined;
  /** OpenAI API dialect. `chat` (default) uses `/v1/chat/completions`;
   * `responses` uses the newer `/v1/responses` endpoint (tool calls and
   * reasoning stream as named events). Only consulted when `provider` is
   * `openai`; other providers ignore it. */
  apiStyle?: "chat" | "responses" | undefined;
  /** Bedrock wire: "openai" (default; Bedrock's OpenAI-compatible endpoint) or
   * "messages" (native Anthropic Messages API with event-stream responses). */
  bedrockApi?: "openai" | "messages" | undefined;
  /** Extra HTTP headers merged into provider requests (gateway requirements
   * such as OpenRouter). Auth headers still win on key collision. */
  headers?: Record<string, string> | undefined;
  permissionMode?: PermissionMode | undefined;
  maxTokens?: number | undefined;
  /** Token threshold to trigger compaction. */
  /** Model context window (tokens). Soft auto-compact fires near
   * `window × compactionThreshold`; every provider request is hard-trimmed
   * to stay under the usable window (window − output reserve − system). */
  contextWindow?: number | undefined;
  /** Hard upper bound on bytes `read_file` buffers for a single read. A file
   * larger than this is refused before its contents are read, so a huge file
   * cannot OOM the process. Default 64 MiB; line windows do not bypass it. */
  maxReadBytes?: number | undefined;
  /** `grep` search backend. "rg" (default) / "auto" use the hash-verified
   * packaged `@vscode/ripgrep` binary and fail closed if it is missing.
   * Search always uses the packaged ripgrep binary. */
  grep?: { backend?: "rg" | "auto" | undefined } | undefined;
  /** Auto-compaction trigger as a fraction of the context window (0–1).
   * Default 0.92. Checked before each model turn during a long tool loop,
   * not only after the prompt ends. Set `autoCompact: false` to disable
   * (manual `/compact` still works). */
  compactionThreshold?: number | undefined;
  /** Background pre-compaction trigger as a fraction of the context window
   * (0–1). Unset derives it from the hard trigger by a token/window lead.
   * Clamped below the hard trigger and never below half of it. */
  backgroundCompactionThreshold?: number | undefined;
  /** Opt in to provider-native server-side compaction where the active wire
   * supports it (OpenAI Responses). The provider replaces the covered prefix
   * with an opaque compaction item adopted as the stable native prefix;
   * automatic local threshold compaction stands down. Manual `/compact` still
   * runs and clears the opaque window. Default false. */
  nativeCompaction?: boolean | undefined;
  /** Optional per-mechanism overrides for provider-native compaction. The
   * Responses wire exposes both a per-request trigger (`context_management`)
   * and an explicit endpoint (`/responses/compact`); gateways sometimes
   * implement only one. Unset leaves both enabled when supported; `false`
   * disables that mechanism for this session. */
  nativeCompactionMechanisms?:
    | {
        trigger?: boolean | undefined;
        endpoint?: boolean | undefined;
      }
    | undefined;
  /** Master toggle for auto-compaction. When false, the session never
   * auto-compacts regardless of token pressure; the user must invoke
   * `/compact` explicitly. Default true. */
  autoCompact?: boolean | undefined;
  /** Emergency overflow recovery may compact once after the provider rejects a
   * request for context overflow, independent of automatic threshold compaction.
   * Default true; set false to use only send-view shrinking. */
  emergencyCompactOnOverflow?: boolean | undefined;
  /** Consecutive failed/ineffective auto-compactions before the circuit breaker
   * disables auto-compaction for the session. A failure is a throw, a no-change
   * result, or a success that left the transcript still over the hard trigger.
   * A manual `/compact` can still run and, if it gets back under budget,
   * re-enables auto-compaction. Default 3. */
  autoCompactMaxConsecutiveFailures?: number | undefined;
  /** Paths listed (not body-inlined) after a summary compaction drops the turns
   * that read them. Default 5; 0 disables the list. */
  compactRestoreFiles?: number | undefined;
  /** Snapshot the whole workspace (shadow git repo) around each turn so /undo
   * also reverts files changed by bash/MCP. Git workspaces only. Default true. */
  undoTracksShell?: boolean | undefined;
  /** Run every stdio MCP server inside the OS sandbox unless it sets
   * `sandbox: false` (default false: only servers that opt in). */
  mcpSandbox?: boolean | undefined;
  /** Environment of model-run shells (bash, background jobs, code mode). They
   * inherit the full environment by default; `excludeSecrets` withholds names
   * containing KEY/SECRET/TOKEN/PASSWORD/CREDENTIAL except `passthrough`
   * entries (exact names or `*` globs). */
  shellEnv?:
    | {
        excludeSecrets?: boolean | undefined;
        passthrough?: string[] | undefined;
      }
    | undefined;
  /** Default shell executable for the bash tool and `!`/`!!` commands; a
   * per-call shell argument still wins over this. */
  shellPath?: string | undefined;
  /** Setup newline-joined before every bash tool command and every `!`/`!!`
   * command — alias files, env exports. Runs per command: keep it fast and
   * non-interactive. */
  shellCommandPrefix?: string | undefined;
  /** Tuning for the `auto` permission mode's background classifier (see
   * {@link PermissionMode}). Only consulted when the mode is `auto`. */
  /** Per-plugin user configuration values: plugin name → key → value. Keys and
   * types are declared by the plugin's manifest userConfig schema; values here
   * are user settings edited in the settings UI. A value that does not match
   * its declared type is ignored at resolution time (the declared default
   * applies) — stale config must never crash a plugin runtime. */
  pluginConfig?: Record<string, Record<string, string | number | boolean>> | undefined;
  permissionAuto?:
    | {
        /** Consecutive classifier denials before the engine stops trusting the
         * classifier and falls back to an interactive prompt for the current ask.
         * A misfiring classifier must be able to hand control back to the human.
         * Default 3. */
        maxConsecutiveDenials?: number | undefined;
        /** Total classifier denials in a session before every subsequent soft ask
         * falls back to an interactive prompt (regardless of the consecutive
         * streak). 0 disables the total cap. Default 10. */
        maxTotalDenials?: number | undefined;
        /** Model tier adjudicating reviews: "small" (default) keeps cost bounded;
         * "main" buys judgment at the session's primary-model price. */
        reviewModel?: "small" | "main" | undefined;
        /** Tool names whose reviews always use the main model even when
         * reviewModel is small — high-blast-radius adjudications (bash, write
         * tools) where a weak reviewer's miss costs more than the tokens. */
        mainModelTools?: string[] | undefined;
      }
    | undefined;
  /**
   * When true, a mid-tools user steer skips not-yet-started tool calls (the
   * "next tool call" boundary). Default false: finish the planned batch, then
   * drain the steer at the next turn top.
   */
  steerLandsAtToolBoundary?: boolean | undefined;
  /** For `dont-ask` mode: when true, a denied soft ask carries a short standard
   * feedback note to the model ("configured to run without prompts — add an
   * allow rule to enable this") instead of a bare "permission denied". Default
   * true. */
  /**
   * When true, after crash-recovery seals a stale `running` claim the session
   * automatically continues the turn (`resumeInterrupted`). Default false —
   * hosts show Continue and call {@link Session.resumeInterrupted} explicitly.
   */
  resumeInterruptedTurns?: boolean | undefined;
  /**
   * Max auto-resumes for the same history fingerprint inside a 10-minute
   * window before auto-resume is suppressed (crash-loop guard). Default 3.
   * Manual Continue still works.
   */
  resumeInterruptedRestartLimit?: number | undefined;
  dontAskFeedback?: boolean | undefined;
  /** Models to treat as HIGH-RISK: when the active model id matches one of these
   * (substring, case-insensitive), persisted allow rules are IGNORED during
   * permission matching (deny/ask + safety floors still apply), so a broad allow
   * cannot vouch for a destructive call. Session "always" grants kept unless
   * `highRiskDropSessionAllows` is set. */
  highRiskModels?: string[] | undefined;
  /** When true, a high-risk model (see {@link highRiskModels}) additionally
   * ignores this-session "always allow" grants, not only persisted ones.
   * Default false. */
  highRiskDropSessionAllows?: boolean | undefined;
  /** Inline (Tab) code completion for editor plugins. Off by default; gated to a
   * lightweight model (`completion.model` or `smallModel`), OFF when that is the
   * main chat model. Ignored by non-editor clients. */
  completion?:
    | {
        /** Master toggle. Default false. */
        enabled?: boolean | undefined;
        /** Explicit lightweight completion model on the same provider/apiKey.
         * Overrides the smallModel gate when set. */
        model?: string | undefined;
        /** Debounce before firing after the user pauses typing (ms). Default ~200. */
        debounceMs?: number | undefined;
        /** Soft cap on suggestion length (tokens). Default small (see core). */
        maxTokens?: number | undefined;
        /** Use the provider's native fill-in-the-middle endpoint
         * (OpenAI-compatible `/v1/completions` with `suffix`) instead of the prompted
         * chat path. Opt-in: only enable when the completion model is a FIM/Coder
         * model (DeepSeek-Coder, Codestral, Qwen-Coder, …). Default false. */
        fim?: boolean | undefined;
      }
    | undefined;
  /** Prompt-cache warming (opt-in). When true, keep an Anthropic ephemeral
   * cache alive across idle gaps by replaying the last request (1-token output
   * cap) at ~90% of the cache TTL, but only when expected savings beat the
   * warm's own cost. Default false. */
  cacheWarming?: boolean | undefined;
  /** Prompt-cache breakpoint lifetime (Anthropic). "5m" (default) uses the
   * standard ephemeral TTL; "1h" asks for the extended one-hour TTL (lower miss
   * rate after long idle gaps, higher cache-write price). Endpoints that do not
   * support the extended TTL silently fall back to 5m. */
  promptCache?: { ttl?: "5m" | "1h" | undefined } | undefined;
  /** Count tokens with BPE (`gpt-tokenizer`, o200k_base) instead of the
   * built-in heuristic. Default true; set false to keep the heuristic. */
  preciseTokens?: boolean | undefined;
  /** Structured audit log. `true` logs tool calls/results/errors to
   * `~/.codepilot/audit/`; an object may set a custom `dir`. Default off. */
  audit?: boolean | { dir?: string | undefined } | undefined;
  mcpServers?: Record<string, McpServerConfig> | undefined;
  /** Prompt sections contributed by plugins at session-merge time (see
   * mergePluginConfig). Not a user-facing config key — user config files are
   * strict-validated and reject it; the merge annotates provenance per entry.
   * Static `text` travels verbatim; `dynamicModule` (relative to the plugin
   * root) is evaluated at prompt-assembly time with a bounded timeout. */
  promptSections?:
    | Array<{
        name: string;
        order: number;
        text?: string | undefined;
        dynamicModule?: string | undefined;
        requires?: string[] | undefined;
        provenance?:
          | {
              kind: string;
              name?: string | undefined;
              path?: string | undefined;
            }
          | undefined;
      }>
    | undefined;
  /** Allowlist of MCP server names permitted to start. Empty/omitted = no
   * restriction (every configured, non-disabled server starts). When non-empty,
   * a server whose name is not listed is refused start and a note is logged.
   * Intended for a managed layer to pin which MCP servers may run. */
  mcpAllowedServers?: string[] | undefined;
  /** Opt-in inbound channels: deliver allowlisted MCP server notifications into
   * the session as a synthesized user message. Default off (omitted). A narrow,
   * auditable relay, not a general permission bridge. */
  inboundChannels?:
    | {
        /** Master switch. Default false → no inbound delivery. */
        enabled?: boolean | undefined;
        /** Allowlist entries match a notification by `server:method`, bare `method`,
         * or bare `server`. Empty/omitted with `enabled` relays nothing. */
        allow?: string[] | undefined;
      }
    | undefined;
  /** Language-server configs for the `lsp_navigate` tool. Omit to use the
   * built-in TypeScript/JavaScript default. */
  lsp?:
    | {
        servers?:
          | Array<{
              command: string;
              args?: string[] | undefined;
              languages: string[];
              /** File extensions handled by this server (e.g. [".rb", ".vue"]).
               * Lets custom servers cover file types outside the built-in map. */
              extensions?: string[] | undefined;
              initializationOptions?: Record<string, unknown> | undefined;
            }>
          | undefined;
        /** Language-server errors after each file write, and the `diagnostics`
         * tool's fallback when no IDE answers. Uses a server only when its
         * command is on PATH. Default true. */
        diagnostics?: boolean | undefined;
        /** How long a write waits for fresh diagnostics. Default 5000. */
        diagnosticsTimeoutMs?: number | undefined;
      }
    | undefined;
  /** Formatters run on each file the agent writes, keyed by name. `$FILE` in
   * `command` is the absolute path; matched by `extensions`. Runs in the
   * session sandbox. None by default. */
  formatter?:
    | Record<
        string,
        {
          command: string[];
          extensions: string[];
          disabled?: boolean | undefined;
          environment?: Record<string, string> | undefined;
        }
      >
    | undefined;
  /** How external MCP tools are surfaced to the model:
   * - "lazy": hide individual schemas, expose a single `mcp` meta-tool (keeps
   *   the prompt small).
   * - "eager": advertise every MCP tool directly.
   * - "auto" (default): eager when few, lazy once many. */
  mcpToolDiscovery?: "auto" | "lazy" | "eager" | undefined;
  /** Tool-count threshold for `auto` to switch from eager to lazy. Default 2. */
  mcpLazyThreshold?: number | undefined;
  /** Wall-clock ceiling (ms) for a single MCP tool/resource/prompt call. Default 60000. */
  mcpToolTimeoutMs?: number | undefined;
  /** Wall-clock ceiling (ms) for MCP initialize + list discovery. Default 120000. */
  mcpStartupTimeoutMs?: number | undefined;
  /** Progressive disclosure for plugin-contributed tools, mirroring the MCP
   * controls. "eager" (default) advertises every plugin tool schema each turn;
   * "lazy" (or "auto" past `pluginLazyThreshold`) hides the individual schemas
   * and exposes a single `tool_catalog` meta-tool (list/describe/call/batch).
   * Default behaviour is unchanged (eager). */
  pluginToolDiscovery?: "auto" | "lazy" | "eager" | undefined;
  /** Plugin capability enforcement. Default false (legacy): plugins omitting
   * `manifest.permissions` keep their hooks/MCP/runtime. When true, undeclared
   * gated capabilities are refused. Plugins declaring `permissions` are always
   * enforced regardless of this flag. */
  /** Plugin capability gating posture. Default strict: a plugin that omits
   * `manifest.permissions` is denied gated capabilities (hooks/mcp/runtime/
   * tools). Set false only as a migration window for legacy plugins — the
   * fail-closed default matches mcpTrust/hooks-trust. */
  pluginStrictPermissions?: boolean | undefined;
  /** Watch installed plugins for file changes and hot-reload sessions when the
   * bytes drift. Default OFF — opt-in because watching extends the supply-chain
   * exposure window: every save re-enters the load pipeline. The trust gate is
   * re-walked on every trigger, so an edit never loads unapproved bytes; the
   * risk the flag accepts is frequency, not bypass. */
  pluginWatch?: boolean | undefined;
  /** chokidar usePolling for the plugin watcher — the escape hatch for network
   * drives and filesystems with unreliable change events. Off by default. */
  pluginWatchPolling?: boolean | undefined;
  /** Tool-count threshold for plugin `auto` to switch to lazy. Default 8. */
  pluginLazyThreshold?: number | undefined;
  /** Context-gauge precision. "off" (default) uses the local estimate for
   * `/context`. "on-demand" allows `/context --precise` (or a UI action) to call
   * the provider's token-count API once for an exact count; precise counting is
   * never automatic and never feeds the compaction threshold. */
  context?: { preciseCount?: "off" | "on-demand" | undefined } | undefined;
  /** Live streaming-degeneration guard that stops a turn when the output
   * collapses into a short repeating unit. Defaults match the built-in
   * constants; `enabled: false` disables the guard entirely. Orthogonal to the
   * tool-level doom-loop guard. */
  degeneration?:
    | {
        enabled?: boolean | undefined;
        windowChars?: number | undefined;
        maxPeriod?: number | undefined;
        minRepeats?: number | undefined;
        threshold?: number | undefined;
        checkEveryChars?: number | undefined;
      }
    | undefined;
  /** Instruction-file discovery. By default the hierarchical walk for
   * CODEPILOT.md / AGENTS(.override).md / CLAUDE(.local).md stops at the git
   * toplevel (or the cwd when not in a repo). `walkToHome: true` walks up to the
   * user's home directory instead. */
  memory?:
    | {
        walkToHome?: boolean | undefined;
        /** Byte budget for instruction files injected verbatim into the system
         * prompt. Default 32 KiB; 0 disables injection. */
        instructionsMaxBytes?: number | undefined;
        /** Query-time progressive recall of relevant memory topic files into the
         * volatile per-turn context. Default on; skipped when auto-memory is off. */
        autoRecall?: boolean | undefined;
        /** Max topic files recalled per turn. Default 5. */
        recallMax?: number | undefined;
        /** Unused-day budget before a recalled note is treated as expired.
         * Default 30. 0 disables expiry. Expired notes stay on disk. */
        maxUnusedDays?: number | undefined;
        /**
         * Write policy for the interactive agent (default `"explicit"`):
         * - `"explicit"` — `memory_write` only when the user asked to remember this
         *   turn; every write asks for confirmation (except yolo).
         * - `"free"` — legacy: project-scope writes are silent/auto-allowed.
         */
        agentWrite?: "explicit" | "free" | undefined;
        /**
         * Background turn-end extract → drafts (then consolidation). Default
         * **false**. Set true to re-enable automatic session distillation.
         */
        autoExtract?: boolean | undefined;
      }
    | undefined;
  /** Tool names or bash command regexes that auto-approve.
   * @deprecated prefer `permissions.allow` (same rule syntax). */
  autoApprove?: string[] | undefined;
  /** allow/ask/deny permission rule lists. See {@link PermissionRules}. */
  permissions?: PermissionRules | undefined;
  /** OS-level sandbox policy. Default: workspace-write, fail-closed. */
  sandbox?: SandboxConfig | undefined;
  /** Extra secret-redaction patterns applied to tool output, on top of the
   * built-in floor (which always runs and cannot be disabled here). */
  redact?:
    | {
        patterns?:
          | Array<{
              name: string;
              regex: string;
              flags?: string | undefined;
              replace?: string | undefined;
            }>
          | undefined;
      }
    | undefined;
  /**
   * Cap on assistant↔tool round trips for one user prompt. Unset or `0` = no
   * limit (doom-loop/cancel/budget guards still stop the run). Set a positive
   * number for headless/CI cost bounds.
   */
  maxTurns?: number | undefined;
  /** Session cost ceiling in USD, checked at every turn boundary against the
   * cumulative provider-reported spend. Breach ends the run with an explicit
   * `budget_exceeded` audit frame — never a silent truncation. Unset = no cost
   * cap. Enforcement depends on the provider reporting costUSD; a provider
   * that never reports cost cannot trip this gate (use maxTokens as the
   * provider-independent backstop). */
  maxCostUSD?: number | undefined;
  /** Session token ceiling: cumulative input+output tokens across all turns of
   * one prompt, checked at every turn boundary. Cache tokens are not added
   * again — providers already meter them inside `input`. Breach ends the run
   * with an explicit `budget_exceeded` audit frame. Unset = no token cap.
   * Distinct from the sibling `maxTokens`, which caps one request's OUTPUT
   * generation; this caps the session's cumulative spend. */
  maxTotalTokens?: number | undefined;
  /** Soft convergence ceiling that applies even when `maxTurns` is unlimited.
   * After this many turns the loop winds down: urges synthesis and hard-disables
   * tool calls for the final turn. Catches a weak model re-verifying with variant
   * commands (which the doom-loop guard can't). Unset = built-in default; `0` off.
   */
  convergenceCap?: number | undefined;
  /** Fine-grained convergence / no-progress thresholds. Every field defaults to
   * the built-in constant, so an absent block changes nothing. `cap` is an alias
   * for the soft convergence ceiling (0 disables it); the no-progress gradient
   * and wind-down offsets let a long task raise or relax the backstops. */
  convergence?: ConvergenceConfig | undefined;
  /** Model gateway: one endpoint serving every wire dialect. */
  gateway?: GatewayConfig | undefined;
  /** Loop-detection thresholds + exclusions. Every field defaults to a built-in
   * constant, so an unset/empty object changes nothing. `exclude` lists tool
   * names or `tool::glob` patterns that are never counted toward the
   * exact-repetition or rotating-batch layers (dedup replay still applies). */
  doomLoop?: DoomLoopConfig | undefined;
  /** code_mode runtime: "subprocess" (default, child wrapped by the OS sandbox)
   * or "vm" (in-process QuickJS-WASM without OS isolation). Either way tool calls
   * proxy back to the parent, so the API and path guard are identical.
   * `deferredWire` (default true): only a small direct allowlist rides the
   * provider `tools[]`; MCP/plugin and other builtins are reached via
   * `code_mode.tools.search/describe/call`. */
  codeMode?:
    | {
        enabled?: boolean | undefined;
        runtime?: "vm" | "subprocess" | undefined;
        deferredWire?: boolean | undefined;
        /** Cap on nested helper + tools.call invocations per execution; further
         * calls reject inside the script. Guards against runaway loops. */
        maxToolCalls?: number | undefined;
      }
    | undefined;
  /** Local reasoning-tier overrides evaluated before the bundled/remote catalog. */
  modelReasoning?: import("./modelReasoning.js").ModelReasoningOverrides | undefined;
  /** Per-model tool-exposure downgrade. Each rule hides `drop` tools from any
   * model whose id glob-matches an entry in `models`. Applied after mode
   * filtering, so it can only remove tools. Lets a deployment keep the complex
   * tools (e.g. `code_mode`, `apply_patch`) away from models that serialize
   * them poorly, without affecting stronger models. Unset = no downgrade. */
  toolExposure?: { models: string[]; drop: string[] }[] | undefined;
  /** Which edit primitive the model sees. `auto` (default): patch-trained models
   * get `apply_patch`, every other family gets `edit_file` — never both, so the
   * schema is smaller and the model cannot mix them. `apply_patch` /
   * `edit_file` force one for every model; `both` advertises both.
   * Applied after `toolExposure`; `write_file` is always kept. */
  editTool?: "auto" | "apply_patch" | "edit_file" | "both" | undefined;
  /** How many times a turn whose stream failed transiently (dropped
   * connection, overloaded gateway) is regenerated before giving up.
   * Default 2; 0 disables. */
  turnRetries?: number | undefined;
  /** Max parallel-safe tool calls running concurrently in a single turn
   * (default 10). Bounds FD/I/O pressure on large read fan-outs. */
  maxToolConcurrency?: number | undefined;
  /** Optional per-sub-agent wall-clock budget in milliseconds. A sub-agent
   * (via the `task` tool) running longer is abandoned so a stuck worker
   * can't starve a parallel fan-out. Unset (default) means no timeout. */
  subagentTimeoutMs?: number | undefined;
  /** Max sub-agent nesting depth (default 3). Depth 0 is the top-level agent;
   * a sub-agent calling `task` is depth 1, etc. Enforced by withholding the
   * `task` tool once the cap is reached. */
  subagentMaxDepth?: number | undefined;
  /** Max sub-agents running concurrently across the whole session (default 6).
   * A shared semaphore enforces this; the main brake on fan-out speed/cost. */
  subagentMaxThreads?: number | undefined;
  /** Max total sub-agents a session may spawn across the whole run (default
   * 200). Bounds cumulative fan-out regardless of tree shape, so a deep/wide
   * tree can't fork-bomb the token budget. */
  subagentMaxTotal?: number | undefined;
  /** Per-run cost ceiling (USD) for one sub-agent; the run aborts at the next
   * agent-loop checkpoint once cumulative spend crosses it. Unset = unlimited. */
  subagentMaxCostUSD?: number | undefined;
  /** Tree-wide cost ceiling (USD) shared by every in-process sub-agent run in
   * the session's delegation tree: cumulative spend across all nested runs
   * aborts whichever run crosses it and refuses further spend at each run's
   * next checkpoint. Unset = unlimited. Detached (cross-process) children run
   * under their own per-run ceiling only — enforcement does not cross the
   * process boundary, though their spend still rolls up for accounting. */
  subagentTreeMaxCostUSD?: number | undefined;
  /** Whether a built-in sub-agent (explore/worker) shares the parent's live
   * PermissionEngine or runs under a fresh one. "inherit" (default) carries the
   * parent engine in; "independent" gives each its own engine so a mid-session
   * grant to the parent does not widen the sub-agent. Custom agents are always
   * independent. */
  subagentPermissions?: "inherit" | "independent" | undefined;
  /** Lifecycle hooks (PreToolUse/PostToolUse/Notification/Stop). */
  hooks?: HooksConfig | undefined;
  /**
   * Max consecutive Stop-hook continues before the session forces the turn
   * to end. Default 8. Set `0` to never continue (first block still ends
   * the turn after one forced allow). Unset uses the default.
   */
  stopHookBlockCap?: number | undefined;
  /**
   * Built-in Stop validity gate (default `"off"`). `"prompt"`/`true`: small
   * model judges correctness; `"tests"`: run a detected project test command.
   */
  stopVerify?: boolean | "off" | "prompt" | "tests" | { mode: "off" | "prompt" | "tests"; forceContinue?: boolean | undefined } | undefined;
  /** Expose the `harness_bridge` tool (external agent CLI subprocess). Default off. */
  enableHarnessBridge?: boolean | undefined;
  /** harness_bridge backend tuning. The CLI (stdout-scrape) path is the default
   * and the fallback; opt in here to allow a harness's official protocol
   * backend where one exists. */
  harnessBridge?:
    | {
        /** Permit the protocol backend when a tool call asks for it. Default false
         * → only the CLI path is used. */
        allowProtocol?: boolean | undefined;
        /** Override the protocol backend's launch argv. */
        codexAppServerCommand?: string[] | undefined;
        /** Scrub secret-looking env keys from the spawned harness's environment.
         * Default true. Set false to inherit the full parent env (not recommended). */
        scrubSecrets?: boolean | undefined;
        /** Exact env key names to KEEP despite looking like secrets. */
        envKeep?: string[] | undefined;
        /** Exact env key names to force-REMOVE in addition to the secret patterns. */
        envScrub?: string[] | undefined;
      }
    | undefined;
  /** Auto-apply model `suggest_mode` switches without re-asking. Default off. */
  autoAcceptModeSuggestions?: boolean | undefined;
  /**
   * Execution-reliability guard: verify provider messages match the persisted
   * event log before each request.
   * - `"off"` / `"warn"` (default) / `"throw"` (fail the turn, CI/tests).
   */
  consistencyCheck?: "off" | "warn" | "throw" | undefined;
  /** When true, command hooks run under the same OS sandbox as `bash`
   * (Seatbelt / bwrap) instead of at full host trust. Default true; set false
   * only for hooks that intentionally need host-level access. */
  hookSandbox?: boolean | undefined;
  /** Ordered backup providers for automatic failover (rate limit / outage). */
  fallbacks?: ProviderFallbackConfig[] | undefined;
  /** Failover routing policy for the `fallbacks` chain. Only transient pressure
   * (rate-limit / overload / 5xx / transport) cascades by default; auth and
   * invalid-request errors never cascade. `onQuota` governs an exhausted quota,
   * which is usually account-wide: default "fail" (surface it) over "next". */
  fallbackPolicy?: { onQuota?: "next" | "fail" | undefined } | undefined;
  /** Virtual models selectable as `virtual/<id>`: effort level → physical
   * model id on the session's provider, `default` covering unrouted levels. */
  virtualModels?:
    | Record<
        string,
        {
          name?: string | undefined;
          description?: string | undefined;
          levels: Record<string, string>;
        }
      >
    | undefined;
  /** Max HTTP retries on transient errors (429/5xx). Default 8. */
  maxRetries?: number | undefined;
  /** Base delay for exponential backoff (ms). Default 2000. */
  baseRetryDelayMs?: number | undefined;
  /** Cap for exponential backoff delay (ms). Default 60_000. */
  maxRetryDelayMs?: number | undefined;
  /** Abort retrying once the next backoff would exceed this (ms), surfacing
   * a recoverable error instead of blocking. Default 30_000. 0 disables. */
  retryAbortOnDelayMs?: number | undefined;
  /** Stream idle watchdog: no bytes for this long aborts the stream as a
   * transient stall (retried). Default 90_000. 0 disables. */
  streamIdleTimeoutMs?: number | undefined;
  /** Default collaboration mode for new sessions (default: "agent"). */
  agentMode?: AgentMode | undefined;
  /** Auto memory master toggle (default: true). When false, the agent never
   * writes auto-memory notes and the index is not loaded into the prompt. */
  autoMemoryEnabled?: boolean | undefined;
  /** Minimum hours between background memory-consolidation runs (default: 6). */
  memoryConsolidationMinHours?: number | undefined;
  /** Minimum accumulated draft notes before a consolidation runs (default: 5). */
  memoryConsolidationMinDrafts?: number | undefined;
  /** Directory for plan files. Default: `~/.codepilot/projects/<hash>/plans`.
   * Absolute, or relative to the project root when set. Plan files are
   * written here when the agent calls `plan` with action=done. */
  plansDirectory?: string | undefined;
  /** Directory for spec-driven-development artifacts (requirements.md /
   * design.md / tasks.md, one sub-folder per feature). Default:
   * `<cwd>/.codepilot/specs`. Absolute, or relative to the project root when
   * set. Unlike plans, specs default INSIDE the repo so they are reviewed and
   * versioned with the code they describe. */
  specDirectory?: string | undefined;
  /** Skill discovery configuration. `enabled: false` disables discovery
   * entirely; `dirs` adds extra skill root directories (relative to cwd);
   * `disabled` omits named skills (kept on disk, not advertised/loadable). */
  skills?:
    | {
        enabled?: boolean | undefined;
        dirs?: string[] | undefined;
        disabled?: string[] | undefined;
      }
    | undefined;
  /** web_fetch configuration: per-domain allowlist + cache TTL. */
  webFetch?: WebFetchConfig | undefined;
  /** web_search backend selection (duckduckgo | brave | serper | google). */
  webSearch?: WebSearchConfig | undefined;
  /** Controlled-browser automation. Opt-in (`enabled` defaults false): when
   * off, no browser tools are registered and no browser process can launch. */
  browser?: BrowserConfig | undefined;
  /** image_gen configuration. The `image_gen` tool is only registered when
   * this is present with a baseURL + apiKey (and not explicitly disabled) —
   * not every model/provider can generate images, so it's opt-in. */
  imageGen?: ImageGenConfig | undefined;
  videoGen?: ImageGenConfig | undefined;
  /** Model reasoning effort. Controls how much the model
   * "thinks" before responding. Providers that support it (OpenAI o-series,
   * DeepSeek) pass this through; others ignore it. Default undefined
   * (provider default). */
  reasoningEffort?: ReasoningEffort | undefined;
  /** Extended-thinking token budget (Anthropic). When set and > 0, enables a
   * `thinking` block with this budget; the model's reasoning streams as
   * reasoning deltas. Overrides the budget derived from `reasoningEffort`.
   * Non-Anthropic providers ignore it. Default undefined. */
  thinkingBudget?: number | undefined;
  /** Model output verbosity. Unlike `outputStyle` (which controls the
   * teaching posture), this is a direct verbosity hint some providers
   * honour. Default undefined (provider default). */
  modelVerbosity?: "low" | "medium" | "high" | undefined;
  /** Status line. Either a built-in declarative preset (`type: "preset"`) that
   * renders model/mode/context/branch with no scripting, or a custom script
   * (`type: "command"`) the TUI spawns per update, feeding it a JSON payload on
   * stdin and rendering its stdout. */
  statusLine?: StatusLineConfig | undefined;
  /** Name of a registered `AgentRuntime` to drive this
   * session's agent loop instead of the built-in default loop. Undefined
   * (or "default") means the standard `runAgent` loop. Unknown names
   * throw at prompt time rather than silently degrading. Plugins register
   * custom runtimes via `runtimeRegistry.register` in their init hook. */
  runtime?: string | undefined;
  /** Per-runtime options, keyed by runtime name (e.g.
   * `{ mcts: { candidates: 4 } }`). Each runtime reads and validates its
   * own entry; unknown keys are ignored rather than rejected, so a plugin
   * runtime can define options the core knows nothing about. */
  runtimeOptions?: Record<string, unknown> | undefined;
  /** First-run onboarding marker. Set (to an ISO timestamp) once the user has
   * been shown the first-launch setup guide — whether they completed it or
   * skipped it — so the TUI never auto-opens the guide again. User-scope only. */
  onboardedAt?: string | undefined;
  /** Session-lifecycle tuning for a long-lived daemon. */
  sessions?: SessionsConfig | undefined;
}

/** Session-lifecycle tuning for a long-lived daemon. */
interface SessionsConfig {
  /** When the daemon starts, sweep the sessions directory for any session whose
   * last status is in-flight (interrupted by crash/kill) and seal it to idle
   * before anyone reopens it. Seal-and-idle only — never re-enters the agent
   * loop (a prior run's side effects may already have executed). */
  reconcileOnBoot?: boolean | undefined;
  /** When true, daemon boot not only seals crash-interrupted sessions but
   * re-enters their agent loops unattended (opt-in, default false). Only
   * sessions whose effective permission mode never waits on a human
   * (`auto`/`dont-ask`/`yolo`) are eligible — `ask`/`auto-edit` sessions stay
   * sealed for manual Continue. In `yolo` this means unattended full-authority
   * execution: every write-capable command the model issues runs without any
   * human in the loop. The crash-loop guard
   * ({@link CodepilotConfig.resumeInterruptedRestartLimit}) still applies. */
  resumeOnRestart?: boolean | undefined;
  /** Delete non-pinned sessions whose transcript is older than this many days
   * (by mtime). 0 (default) never deletes. Pinned sessions are always exempt.
   * Swept fail-soft at daemon startup. */
  retentionDays?: number | undefined;
  /** When not false, sessions not touched for `coldCompressAfterDays` days have their
   * plaintext JSONL compressed to a `.jsonl.br` sibling (brotli) to reclaim disk;
   * they are transparently decompressed when next opened. Default true. */
  coldCompress?: boolean | undefined;
  /** Days of inactivity before a session is eligible for cold compression when
   * `coldCompress` is on. Default 30. */
  coldCompressAfterDays?: number | undefined;
  /** Minutes an unreferenced context-spill artifact must age before a sweep may
   * delete it. Reference scanning always wins over age — this only covers the
   * write→reference causal window and crash orphans. Default 10. */
  artifactOrphanRetentionMinutes?: number | undefined;
  /** Minutes between recurring artifact sweeps in the daemon. Default 360. */
  artifactSweepIntervalMinutes?: number | undefined;
}

export type { DoomLoopConfig } from "./doomLoop.js";
export type { GatewayConfig, GatewayToken } from "./gateway.js";
export type { McpServerConfig } from "./mcp.js";
export type {
  CustomSearchTemplate,
  ImageGenConfig,
  WebFetchConfig,
  WebSearchConfig,
  WebSearchProvider,
} from "./web.js";
