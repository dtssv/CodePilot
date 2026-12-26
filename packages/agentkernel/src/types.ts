// Agent loop: stream from the ChatProvider, parse tool calls, run permission
// checks, execute tools, append results, and loop until no more tool calls.
// Layout: agent-types.ts (types); agent-run/ (main loop); agent-messages.ts (messages + tool defs +
// streamOnce); agent-tools.ts (runOneTool + token estimates); agent-barrier.ts
// (abort + parallel barrier); agent-convergence.ts (caps / stall / live
// context); agent-resume.ts (truncation / overflow resume); agent-plan.ts
// (plan / soft-stop heuristics).


import type {
  ChatProvider,
  PreparedProviderCall,
  ProviderMessage,
  StreamChatOptions,
} from "@codepilot/contracts/chatProvider.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ToolResultReplay } from "./toolResultReplay.js";
import type { ImageAttachment, ToolErrorInfo } from "@codepilot/contracts/blocks.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { PermissionResolution, PermissionRequest, QuestionAnswers, QuestionRequest } from "@codepilot/contracts/permissions.js";
import type { ResolvedSandbox, PersistentShellResult } from "@codepilot/contracts/sandbox.js";
import type { Span } from "@codepilot/contracts/telemetry.js";
import type { DedupCache } from "./doomLoop.js";

/** Structural capability surface, declared at the point of need: the kernel
 * never redacts itself — it only carries already-compiled patterns from the
 * composition root into the tool pipeline. Any redaction implementation
 * whose pattern shape matches structurally satisfies this contract, so the
 * kernel does not import the implementing package for a passive data shape. */
export type RedactionPattern =
  | {
      name: string;
      re: RegExp;
      /** Replacement; `$1` may reference a capture group to keep context. */
      replace: string;
      /** Optional predicate for vetoing a redaction; when true, the match
       * passes through untouched. Receives the full replacer context: capture
       * groups, the match offset, and the whole input text. */
      skip?: (match: string, groups: string[], offset: number, text: string) => boolean;
      apply?: never;
    }
  | {
      name: string;
      /** Fully manual scanner for shapes a single forward regex pass cannot
       * express; see the implementing package for the rationale. */
      apply: (text: string) => string;
      re?: never;
      replace?: never;
      skip?: never;
    };

/** Content-addressed artifact spill/read surface the kernel hands to the
 * tool pipeline. Declared at the point of need: any store implementation
 * with these members satisfies the contract structurally, so the kernel
 * does not import the implementing package for a two-method surface. */
export interface ArtifactStore {
  write(content: string | Uint8Array, hint?: string): Promise<string>;
  read(ref: string): Promise<string>;
  /** Byte size when the backing store exposes existence without a payload read. */
  size?(ref: string): Promise<number | null>;
}


export interface AgentDeps {
  provider: ChatProvider;
  /** Preparation that bound `provider`, its wire model, and its request
   * defaults from one configuration snapshot. Present for normally assembled
   * sessions; tests and replay overrides may omit it. */
  providerCall?: PreparedProviderCall;
  tools: ToolRegistry;
  /** Tool names already sent on the wire; kept sticky across mode/lazy flips. */
  advertisedToolNames?: Set<string>;
  /** Deferred tools discovery has activated for direct-wire exposure. Growth
   * is session-monotonic and independent of whether the next provider turn has
   * already carried the schemas. Owned by the session; absent in bare runtimes
   * means discovery cannot activate anything. */
  activatedToolNames?: Set<string>;
  artifacts: ArtifactStore;
  permissions: PermissionEngine;
  config: CodepilotConfig;
  cwd: string;
 /** Identity of the running session (or sub-agent). Stamped onto background
  * jobs so `write_stdin` can refuse to write to a job owned by a DIFFERENT
  * session — the `bashJobs` registry is keyed only by cwd, which collides when
  * parallel sub-agents fall back to a shared parent cwd (worktree isolation
  * unavailable). Omitted in minimal contexts → no ownership stamping. */
  sessionId?: string;
  /** Strict deterministic playback for leaf tool results. When set, permission,
   * hooks and input validation still run, but the tool body is replaced by the
   * recorded result. */
  toolResultReplay?: ToolResultReplay;
  /** Job-tool input display enrichment (original command lookup for bash_output
   * and friends). Injected at composition; absent → job tools display job_id only. */
  displayJobInput?: (cwd: string, input: unknown) => Promise<unknown>;
  /** Nested leaf-tool executor (code_mode helpers, tools.call). Injected at the
   * composition root — the agent loop must not import the tools folder pipeline. */
  executeLeaf?: import("@codepilot/toolkernel/leafExecute.js").LeafExecutor;
  /** Names in the latest persisted `tool_surface` snapshot. Owned by the session;
   * the loop compares the live union against it and emits a new snapshot when
   * they differ, then copies the union in. Absent → no surface persistence. */
  persistedToolSurface?: Set<string>;
 /** Optional: prebuilt system prompt. `staticPrefix` + `stableContext` form the
 * cached system block; `volatileSuffix` is the per-turn tail. `dynamicSuffix`
 * kept for back-compat. */
  systemPrompt?: {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
    stableContext?: string;
    volatileSuffix?: string;
    composition?: {
      static: Array<{ name: string; text: string; tokens?: number; reason?: string }>;
      stable: Array<{ name: string; text: string; tokens?: number; reason?: string }>;
      volatile: Array<{ name: string; text: string; tokens?: number; reason?: string }>;
    };
  };
 /** Optional: signal cancellation from the Session. */
  signal?: AbortSignal;
 /** Called with each produced event (for persistence / streaming). */
  onEvent?: (e: Event) => void | Promise<void>;
 /** Called with each usage update. */
  onUsage?: (usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number; costUSD?: number }) => void;
 /** Called with a provider rate-limit snapshot when a response carried
  * rate-limit headers. Observational — the session keeps the latest snapshot to
  * surface in the status-line payload. Optional. */
  onRateLimit?: (info: { requestsRemaining?: number; tokensRemaining?: number; resetsInSeconds?: number }) => void;
/**
 * Called after every assistant turn with the running session-level token
 * estimate (segmented estimator in `./tokens.js`; for decisions, not exact BPE).
 * Optional — when omitted the agent runs unchanged.
 */
  onTokenEstimate?: (estimate: { tokens: number; turns: number; window: number }) => void;
  /**
   * Mid-run context compaction: called before a provider turn when the live
   * transcript approaches the model window. Compact the session's authoritative
   * event list and return the new live transcript (or `null` if unchanged).
   */
  compactNow?: (opts?: { trigger?: CompactionDiagnosticTrigger }) => Promise<Event[] | null>;
  /**
   * Final overflow fallback: append a zero-cost budget boundary without a
   * model request or rewriting prior history, then return the post-boundary
   * live transcript. Optional; hosts without durable transcript control omit it.
   */
  resetTokenBudget?: (opts?: { trigger?: CompactionDiagnosticTrigger }) => Promise<Event[] | null>;
  /**
   * Mid-run durable prune of old tool_result bodies. Returns the updated live
   * transcript when stubs were persisted, otherwise null.
   */
  pruneNow?: () => Promise<Event[] | null>;
/**
  * Register a prompt-cache warm candidate at a normal turn end: `replay`
  * re-sends the exact request with a 1-token output cap. The session decides
  * (cost-gated) whether/when to call it; omit to disable warming.
  */
  onWarmableRequest?: (candidate: {
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  }) => void;
 /** Stable per-session cache-affinity key (→ OpenAI `prompt_cache_key`). */
  promptCacheKey?: string;
  /** Provider-native server-side compaction opt-in (Responses dialect only);
   * the session sets this when compaction.native is on. */
  contextManagement?: { type: "compaction"; compactThreshold?: number };
  /** Adopted server-compacted replacement window; see StreamChatOptions. */
  nativePrefix?: { coversMessages: number; items: unknown[] };
  /** Witness for server-side compaction items arriving mid-stream — the
   * session adopts the window for later turns. */
  onNativeCompaction?: (items: Record<string, unknown>, coverage: number) => void;
 /** Provider-enforced structured output for this run (OpenAI/Azure
  * `json_schema`). Threaded into every provider stream call. Callers set it
  * only when the provider supports it AND the run is a single structured
  * completion — some models reject it combined with tool-calling. */
  responseFormat?: StreamChatOptions["responseFormat"];
 /** Permission request handler. May return a plain decision or a
  * decline-with-feedback object (see PermissionResolution). */
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
  /**
   * Fired when the user picks Always on a `suggest_mode` permission card.
   * Session should set auto-accept; `repo` / `user` also persist that choice.
   */
  onModeSuggestionAlways?: (scope: "session" | "repo" | "user") => void;
 /** Background classifier for the `auto` permission mode. When set and the
  * mode is `auto`, a soft (non-floor) ask is adjudicated by this classifier
  * before any prompt: allow → run; deny → refuse with the reason; uncertain →
  * fall back to the interactive prompt. Omitted → `auto` behaves like `ask`. */
  permissionClassifier?: import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier;
  /** Escalation-policy adjudicator for the failure-driven sandbox retry loop.
   * Same small-model wiring as `permissionClassifier` but prompted for
   * jail-widening verdicts. */
  escalationClassifier?: import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier;
 /** Maximum number of assistant turns per prompt. */
  maxTurns?: number;
 /** Soft convergence ceiling (opt-in). After this many turns the loop winds
  * down and disables tools for an honest handoff. Unset → config →
  * DEFAULT_CONVERGENCE_CAP. Set explicitly for unattended runs. */
  convergenceCap?: number;
 /** True when this run is a sub-agent (driven by the `task` tool). Turn caps
 * soft-land with a synthesis urge instead of a hard error (the user can't
 * "send another message" to continue a sub-agent). */
  isSubagent?: boolean;
 /** Sub-agent prompt profile — selects wind-down conclusion shape (Findings vs
  * Plan). Only meaningful when `isSubagent` is true. */
  subagentProfile?: "explore" | "plan" | "worker";
 /** Active sandbox policy handed to every tool via ToolContext. */
  sandbox?: ResolvedSandbox;
 /**
 * Grant an extra writable directory after the user approves an out-of-root
 * write. When `persist` is set the grant is remembered across sessions.
 */
  expandSandboxWritable?: (
    dir: string,
    opts: { persist: boolean; persistScope?: "repo" | "user" },
  ) => Promise<void> | void;
  /**
   * Task delivery roots (where intentional project deliverables should land).
   * Defaults to `[cwd]`; Session extends from path tokens in user prompts.
   * Live array — mid-turn `addDeliveryRoot` mutates it in place.
   */
  deliveryRoots?: string[];
  /** Session scratch / project-state paths (exempt from delivery-root guard). */
  scratchDir?: string;
  projectStateDir?: string;
  /** Add a delivery root after the user approves an out-of-root write. */
  addDeliveryRoot?: (dir: string) => void | Promise<void>;
 /** Lifecycle hook engine (PreToolUse / PostToolUse). Optional. */
  hooks?: HookEngine;
 /** Structured user-question channel for ask_user_question / plan_done. */
  onAskUser?: (req: QuestionRequest) => Promise<QuestionAnswers>;
 /**
 * Persistent shell for foreground `bash` calls. When present, the bash
 * tool routes foreground commands through it so `cd`, `export`, and
 * background jobs persist across calls. Optional — absent in tests.
 */
  persistentShell?: {
    run(command: string, opts: { timeout?: number; signal?: AbortSignal }): Promise<PersistentShellResult>;
  };
 /** LSP diagnostics provider for the `diagnostics` tool. Host-supplied. */
  diagnosticsProvider?: import("@codepilot/contracts/diagnostics.js").DiagnosticsProvider;
 /** Current sub-agent nesting depth (0 at top level). Drives the `task`
 * tool's recursion guard. */
  subagentDepth?: number;
 /** Shared idempotent-result cache. When supplied (by the session) the
 * dedup cache survives across prompts, so a file read in one turn is
 * replayed in the next instead of re-read. Omitted in tests/subagents,
 * where a fresh run-local cache is created automatically. */
  dedupCache?: DedupCache;
/**
 * Steering hook: called at the start of every agent turn. `user` items are
 * injected into the transcript as user messages; `system` items are surfaced
 * via the per-turn runtime_context (never spoofable as user input).
 */
  drainSteering?: (opts?: { scope?: "steer" | "all" }) => Array<{
    id?: string;
    source: "user" | "system";
    text: string;
    /** True for a notice backed by a durable system_notice event; its id must
     * be carried into the provider request receipt before it stops repeating. */
    durable?: boolean;
    images?: import("@codepilot/contracts/blocks.js").ImageAttachment[];
    savedFiles?: import("@codepilot/contracts/blocks.js").SavedUpload[];
  }>;
 /** Acknowledge steering items after their user message is durable. */
  confirmSteeringConsumed?: (ids: readonly string[]) => void;
 /** Return steering items to the pending inbox when transcript emission fails. */
  releaseSteeringClaims?: (ids: readonly string[]) => void;
 /** True when a `user` steer-delivery item is pending. Lets the stream loop
  * cut the current provider request at a safe boundary (before any tool call)
  * so a mid-run correction lands in the same turn. */
  peekSteering?: () => boolean;
 /** Returns the signal that aborts only the in-flight provider SSE for a
  * mid-stream steer. Distinct from `signal` (user Stop): a steer abort keeps
  * partial text and does NOT mark the run cancelled. */
  getSteerSignal?: () => AbortSignal | undefined;
  /**
   * Persist durable-claim progress (phase / lastSeq) so crash recovery knows
   * whether the process died mid-sample or mid-tools.
   */
  onClaimProgress?: (update: {
    phase: "sampling" | "tools";
  }) => void | Promise<void>;
 /**
 * Collaboration mode. Filters the tool table sent to the
 * provider. Defaults to "agent" (no filtering).
 */
  agentMode?: AgentMode;
/**
 * Optional parent telemetry span (the `codepilot.prompt` span created by
 * session.prompt); child spans link to it. Unused when telemetry is disabled.
 */
  parentSpan?: Span;
  /**
   * Last single-request provider input size from a prior turn/prompt.
   * Seeds mid-run pressure detection so the first request of a new prompt
   * does not re-send an already-oversize transcript.
   */
  lastProviderInputTokens?: number;
  /** Freeze map for folded tool_result stubs (toolCallId → stub text) so the
   * wording — and the prompt-cache prefix — stays stable across turns. */
  foldedToolResultStubs?: Map<string, string>;
  /**
   * Session-scoped file-observation store (staleness guard after reads).
   * When supplied, read_file records observations and write/edit tools assert
   * freshness before mutating. Omitted in tests/sub-agents.
   */
  fileObservations?: import("@codepilot/workspace/fsObservation.js").FileObservationStore;
  /** Paths whose prior reads were dropped by compaction (cleared on re-read). */
  compactedDroppedPaths?: Set<string>;
  /** Startup instruction-file chain already visible in the system prompt.
   * Owned by the composition root so the loop does not import memory discovery. */
  startupInstructionSources?: () => Promise<Set<string>>;
  /** Post-write formatting + diagnostics for the file-writing tools. */
  postWrite?: import("@codepilot/workspace/postWrite.js").PostWrite;
  /**
   * Secret-redaction implementation injected by the composition root. The loop
   * owns when redaction must happen; the host owns the policy floor and any
   * deployment-specific patterns. Required so the kernel never imports the
   * trust-policy implementation package.
   */
  redactText: (text: string, extra?: readonly RedactionPattern[]) => string;
  /**
   * Deployment-configured extra redaction patterns (`redact.patterns` in
   * config), already compiled. Supplied as the second argument to
   * {@link redactText}; the injected implementation owns the built-in floor.
   */
  redactPatterns?: readonly RedactionPattern[];
  /** Plugin context transform applied to the provider message view before each
   * request (after fold/compaction). Fail-soft; omitted → no-op. */
  contextTransform?: (view: ProviderMessage[]) => ProviderMessage[];
  /**
   * Query-relevant memory notes selected at turn start, injected into the
   * volatile per-turn context without persisting to the transcript or busting
   * the cached system prefix. Omitted → no recall block.
   */
  /** Projection used to derive `history` from the append-only session log.
   * Standard sessions use compaction/rewind/micro-fold `live` projection. A
   * full-history fork before its own compaction intentionally sends the raw
   * inherited log instead; request manifests must snapshot that view because
   * offline reconstruction cannot infer fork-header semantics from events. */
  transcriptProjection?: "live" | "full-history-fork-raw";
  relevantMemories?: string;
}

export interface AgentRunInput {
 /** Existing transcript (from session resume) — newest first OR oldest first? Oldest. */
  history: Event[];
  userText: string;
  images?: ImageAttachment[];
 /** Files already written under the workspace for this prompt. */
  files?: import("@codepilot/contracts/blocks.js").SavedUpload[];
  /**
   * Stop-hook / stopVerify continue feedback. Sent as a provider-only resume
   * (not persisted as a `role: user` event, so no fake user bubble).
   */
  systemContinue?: string;
  /**
   * Resume the LAST turn from `history` instead of starting a new one (set
   * after an error so a user "retry" picks up where it stopped). No new
   * `role:"user"` event is emitted; `userText` is only the compaction fallback.
   */
  resume?: boolean;
  /**
   * The caller has already appended/surfaced the `role:"user"` message into
   * `history`, so the loop must not emit a second one. The provider view is
   * still rebuilt from `history`.
   */
  userAlreadyEmitted?: boolean;
}

export interface AgentRunResult {
 /** All events produced during this run (in order), including any the
  * send-view increment dropped when a mid-turn compaction folded them into
  * the compacted history — the output record is complete regardless of how
  * many compactions fired inside the run. */
  events: readonly Event[];
 /** True if the model emitted at least one tool call this run. */
  hadToolCalls: boolean;
 /** Final assistant text, if any. */
  finalText: string;
 /**
  * True when a finite turn cap was hit (or the sub-agent synthesis bonus
  * turn was used). Callers may ask the user whether to extend the run.
  */
  reachedTurnBudget?: boolean;
}

/** Result of executing one tool call through the host pipeline. */
export interface ToolExecResult {
  content: string;
  isError: boolean;
  /** Server/tool-produced structured payload for programmatic consumers
   * (SDK, nested tools.call). Never enters the model transcript — the model
   * only ever sees `content`. */
  structuredContent?: unknown;
  artifactRef?: string;
  blocks?: import("@codepilot/contracts/blocks.js").ContentBlock[];
  images?: { mediaType: string; base64: string }[];
 /** Set when the user chose "deny & stop": the whole prompt/turn should end
  * cleanly after recording this (denied) result, with no further model turns.
  * The agent loop treats it like a user Stop, but the session is not cleared. */
  aborted?: boolean;
  error?: ToolErrorInfo;
}
