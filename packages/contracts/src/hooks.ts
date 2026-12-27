export interface HookProvenance {
  kind: "config" | "plugin" | "runtime";
  layer?: string | undefined;
  name?: string | undefined;
  path?: string | undefined;
}

export type HookEventName =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PermissionRequest"
  | "PermissionDenied"
  | "PostPermissionDecision"
  | "UserPromptSubmit"
  | "PreCompact"
  | "PostCompact"
  | "SessionStart"
  | "SessionEnd"
  | "Setup"
  | "SubagentStart"
  | "SubagentStop"
  | "FileChanged"
  | "CwdChanged"
  | "WorktreeCreate"
  | "WorktreeRemove"
  | "PostToolBatch"
  | "ModelSwitch"
  | "Notification"
  | "PermissionCheck"
  | "SystemPromptSection"
  | "TurnError"
  | "Stop";

/** Events whose hooks RETURN a decision the engine adopts. Kept type-distinct
 * from notification events so a notification-grade hook cannot believe it
 * adjudicates: notification hooks observe; adjudication hooks decide.
 * UserPromptSubmit rewrites the prompt (a decision); PermissionCheck
 * adjudicates a permission ask. */
export type AdjudicationEventName = "PermissionCheck" | "SystemPromptSection" | "UserPromptSubmit" | "TurnError";

/** Execution tier of a hook entry. `managed` entries run first and their
 * decisions form a strictness floor for every lower tier: user/builtin hooks
 * may keep or tighten a managed verdict, never loosen it. Tiers are derived
 * from provenance (managed config layer = managed, plugin-shipped = builtin,
 * everything else = user); an explicit `tier` may only de-escalate. */
export type HookTier = "managed" | "user" | "builtin";

/** Wire input for the PermissionCheck adjudication event. Fired only when the
 * engine's internal evaluation already resolved to a non-hard ask — allow,
 * deny, and hard-floor asks never enter the chain. */
export interface PermissionCheckHookInput {
  event: "PermissionCheck";
  tool: string;
  input: unknown;
  primaryArg?: string | undefined;
  cwd: string;
  internalDecision: "ask";
  internalReason: string;
  /** Machine-readable provenance of the internal ask (rule/boundary/mode…). */
  provenanceKind: string;
}

/** Wire output one PermissionCheck hook may return. `ask` (or no output at
 * all) leaves the adjudication unchanged; `deny` and `allow` settle it. */
export interface PermissionCheckHookOutput {
  decision: "allow" | "ask" | "deny";
  reason?: string | undefined;
}

/** Wire input for the SystemPromptSection adjudication event. Fired once per
 * materialized section while the static prefix is assembled. `text` is the
 * section's CURRENT text — as rewritten by earlier hooks in the same chain —
 * so a hook always adjudicates what the next one will see. */
export interface SystemPromptSectionHookInput {
  event: "SystemPromptSection";
  /** Registered section name (e.g. "safety", "tools"). Matcher target. */
  section: string;
  order: number;
  text: string;
  /** Tool names exposed this session — the same surface requires-filtering
   * uses, so hooks can tell whether the section will render at all. */
  toolNames: string[];
  cwd: string;
}

/** Wire output one SystemPromptSection hook may return. `{"text": "..."}`
 * replaces the section text for every downstream consumer; `{"text": null}`
 * (or empty string) deletes the section outright. No output = no opinion.
 * Deletion is tier-final: once a tier boundary passes with the section
 * deleted, lower tiers cannot resurrect it — removal of policy text is the
 * operation that must survive user-tier disagreement, while replacement
 * text stays freely rewritable (every rewrite is audited). */
export interface SystemPromptSectionHookOutput {
  text?: string | null | undefined;
}

/** Wire input for the TurnError adjudication event. Fired when a provider
 * turn fails and the kernel has computed its default recovery; the chain
 * adjudicates whether the turn retries or ends. `kernelDecision` is the
 * baseline entering the chain: hooks may override end to retry within the
 * kernel's retry envelope, and may always tighten retry to end. */
export interface TurnErrorHookInput {
  event: "TurnError";
  /** Kernel failure classification (payload_too_large / context_overflow /
   * invalid_reasoning / content_policy / transient / fatal); the matcher
   * target, so rate-limit hooks need not fire on hard errors. */
  failureKind: string;
  /** Excerpt of the provider error the kernel classified. */
  error: string;
  /** 1-based attempt that just failed. */
  attempt: number;
  /** Configured per-turn retry cap the kernel enforces without hooks. */
  turnRetries: number;
  kernelDecision: "end" | "retry";
  kernelDelayMs: number;
  cwd: string;
}

/** Wire output one TurnError hook may return. `decision` settles the
 * adjudication; absent/invalid output is no opinion. `delayMs` may only
 * raise the running delay — a hook offering a shorter one is clamped, since
 * hurried retries are the aggressive direction. Overriding end to retry is
 * bounded by the kernel's hard extra-retry ceiling, and is refused outright
 * for content_policy failures — retrying re-sends the very content the
 * provider flagged. */
export interface TurnErrorHookOutput {
  decision?: "end" | "retry" | undefined;
  delayMs?: number | undefined;
  reason?: string | undefined;
}

export type HookExecutionOutcome = "ok" | "blocked" | "error" | "timeout" | "untrusted";

/** A user-configured lifecycle hook. */
export interface HookEntryConfig {
  /** Regex matched against the tool name ("*" = all); for
   * SessionStart/PreCompact/PostCompact/SubagentStop, the event discriminator. */
  matcher: string;
  /** Shell command; JSON payload on stdin. Exit 2 blocks (where the event
   * supports blocking); stdout JSON `{"decision":"block","reason":...}` blocks;
   * PostToolUse may emit `{"feedback":...}`; PreToolUse may emit
   * `{"updatedInput":{...}}`. Mutually exclusive with the other handlers. */
  command?: string | undefined;
  /** HTTP endpoint to POST the payload to. Response body = JSON decisions (same
   * schema as `command` stdout). Non-2xx: 4xx → block, else warning. */
  http?: string | undefined;
  /** Optional: extra headers for the `http` request. Ignored for `command`. */
  httpHeaders?: Record<string, string> | undefined;
  /** Optional: timeout in ms for `http` requests (default 10s). */
  timeout?: number | undefined;
  /** MCP tool handler: invoke `<server>:<tool>` with the payload as args; result
   * parsed as JSON decisions. Requires a wired MCP resolver. */
  mcpTool?: string | undefined;
  /** Prompt handler: send payload as JSON to the small model; parse its text
   * response as JSON decisions. For NL hook logic. Requires a prompt resolver. */
  prompt?: string | undefined;
  /** Effect grading. `blocking` (default) hooks may block, rewrite input, and
   * inject feedback exactly as the event allows. `observer` hooks run for
   * visibility only — the engine neutralizes every effect channel after
   * auditing what the hook actually emitted: a block decision becomes a
   * no-opinion, a rewrite is discarded, a crash or timeout cannot trigger
   * fail-closed. The attempt is surfaced as a warning, never silent — an
   * observer emitting effect decisions is misconfiguration or compromise. */
  mode?: "blocking" | "observer" | undefined;
  /** Execution tier override. May only DE-escalate the tier derived from
   * provenance — a user hook cannot promote itself into the managed tier,
   * or managed-tier floors would be user-rewritable, defeating the point
   * of having floors. */
  tier?: HookTier | undefined;
  /** Agent handler: spawn a sub-agent with the payload as its objective; its
   * conclusion text is parsed as JSON decisions. Heavier than `prompt` but can
   * read_file to inspect the repo. Mutually exclusive with `command`/`http`.
   * Recursion guard: inside an agent hook's execution — including the whole
   * run of the sub-agent it spawns — agent-type entries never match, so hook
   * chains cannot spawn unbounded nested agents. Other handler types (which
   * cannot spawn agents) fire normally in that context. */
  agent?: string | undefined;
  /** When true, a PreToolUse hook that crashes, times out, is untrusted, or
   * returns non-empty invalid JSON blocks the tool instead of failing open.
   * Default false (existing behavior). */
  failClosed?: boolean | undefined;
  /** Exact or glob names of environment variables this command hook may
   * receive even when they look like credentials. Credential-shaped names
   * (KEY/SECRET/TOKEN/PASSWORD/…) are stripped from the hook process by
   * default; anything else passes through. */
  envPassthrough?: string[] | undefined;
  /** Runtime-injected origin metadata used in diagnostics. */
  provenance?: HookProvenance | undefined;
}

/** Lifecycle hooks configuration. See hooks.ts. */
export interface HooksConfig {
  /** Fail-open/fail-closed policy per hook event, applied when a hook crashes,
   * times out, is untrusted, or returns invalid JSON. `"closed"` means the
   * failure BLOCKS (the safe direction for decision gates); `"open"` means it
   * only warns. Resolution per hook: the hook's own `failClosed` flag wins;
   * otherwise this event default; otherwise FAIL-CLOSED — decision gates are
   * security boundaries, so leniency must be a declared decision, never an
   * accident of omission. (Exception: Stop-family gates stay fail-open —
   * there closure would force continuation, the unsafe direction.) Meaningful only for
   * decision-capable events (PreToolUse, UserPromptSubmit, PreCompact, Stop) —
   * observational events (PostToolUse, notifications) never block regardless. */
  failPolicy?: Partial<Record<HookEventName, "open" | "closed">> | undefined;
  /** Fires when a session begins or resumes. Matcher: source (startup|resume|clear|compact|fork). */
  SessionStart?: HookEntryConfig[] | undefined;
  /** Fires once when the session is disposed, before built-ins are torn down.
   * Observational (cannot block); a hook failure never interrupts disposal.
   * Matcher: "*". */
  SessionEnd?: HookEntryConfig[] | undefined;
  /**
   * Fires once after session built-ins are wired, before SessionStart.
   * Matcher: "*".
   */
  Setup?: HookEntryConfig[] | undefined;
  /** Fires when the user submits a prompt, before the model sees it. Can block or rewrite. */
  UserPromptSubmit?: HookEntryConfig[] | undefined;
  /** Fires when the permission engine's internal evaluation settles on a
   * non-hard ask, before mode/classifier/prompt processing. Matcher: tool
   * name. Hooks return `{"decision":"allow"|"ask"|"deny","reason":...}` —
   * an adjudication event: the chain's verdict replaces the internal ask. */
  PermissionCheck?: HookEntryConfig[] | undefined;
  /** Fires once per materialized system-prompt section while the static prefix
   * assembles. Matcher: section name. Hooks return `{"text": "..."}` to replace
   * the section or `{"text": null}` to delete it — an adjudication event: the
   * chain's output is what the model actually reads. Rewrites only reach
   * registered sections; contributing NEW sections goes through the plugin
   * registration surface so the two surfaces audit separately. */
  SystemPromptSection?: HookEntryConfig[] | undefined;
  PreToolUse?: HookEntryConfig[] | undefined;
  PostToolUse?: HookEntryConfig[] | undefined;
  /**
   * Fires after a tool returns an error or throws. Matcher: tool name.
   * May append feedback or replace error text (PostHookResult).
   */
  PostToolUseFailure?: HookEntryConfig[] | undefined;
  /**
   * Fires immediately before an interactive permission prompt. Matcher: tool name.
   * Observational only.
   */
  PermissionRequest?: HookEntryConfig[] | undefined;
  /**
   * Fires when a permission check resolves to deny. Matcher: tool name.
   * Observational only (PostPermissionDecision still fires for all outcomes).
   */
  PermissionDenied?: HookEntryConfig[] | undefined;
  /**
   * Fires after a permission decision is finalized. Matcher: tool name.
   * Observational (cannot block). Payload: decision / reason / scope.
   */
  PostPermissionDecision?: HookEntryConfig[] | undefined;
  /** Fires before context compaction. Matcher: trigger (manual|auto). Can block. */
  PreCompact?: HookEntryConfig[] | undefined;
  /** Fires after compaction. Matcher: trigger (manual|auto). Cannot block. */
  PostCompact?: HookEntryConfig[] | undefined;
  /**
   * Fires when a sub-agent run starts (cwd and tools resolved). Matcher:
   * agent_type (explore|plan|worker|custom).
   */
  SubagentStart?: HookEntryConfig[] | undefined;
  /**
   * Fires when a sub-agent finishes. Matcher: agent_type (explore|worker|custom).
   * Exit 2 / `decision: block` continues the sub-agent with feedback (capped
   * by `stopHookBlockCap`), same contract as Stop.
   */
  SubagentStop?: HookEntryConfig[] | undefined;
  /**
   * Fires when a tool writes or edits a file. Matcher: path (regex).
   * Wired by callers that perform the write.
   */
  FileChanged?: HookEntryConfig[] | undefined;
  /** Fires when the effective working directory changes. Matcher: "*". */
  CwdChanged?: HookEntryConfig[] | undefined;
  /**
   * Fires when a linked git worktree is created for isolation. Matcher: "*"
   * or branch via matchField.
   */
  WorktreeCreate?: HookEntryConfig[] | undefined;
  /** Fires once after a parallel tool batch drains, before results return to
   * the model. Observational only — the tools already ran, so nothing can
   * gate; the payload is a batch summary (names, error/abort counts) for
   * audit and monitoring automation. Matcher: regex against the comma-joined
   * tool names in call order. */
  PostToolBatch?: HookEntryConfig[] | undefined;
  /** Fires when an isolated subagent worktree is torn down at the end of its
   * run — the symmetric lifecycle counterpart of WorktreeCreate. Observational
   * only: removal is cleanup after the work concluded, nothing can gate.
   * Matcher: "*". */
  WorktreeRemove?: HookEntryConfig[] | undefined;
  /** Fires before a mid-session model switch applies. Decision gate: a block
   * refuses the switch and the session keeps its current model. Fail-closed
   * by default — a policy gate that cannot run must never silently allow.
   * Matcher: regex against the TARGET model name. */
  ModelSwitch?: HookEntryConfig[] | undefined;
  /** Fires when a provider turn fails and the kernel has computed its default
   * recovery. Adjudication chain: hooks may tighten retry to end (always) or
   * loosen end to retry (within the kernel's hard extra-retry ceiling;
   * refused for content_policy failures). Delays are monotone upward.
   * Matcher: regex against the failure kind (transient / fatal / …). */
  TurnError?: HookEntryConfig[] | undefined;
  Notification?: HookEntryConfig[] | undefined;
  /**
   * Fires when the agent is about to end a turn. Exit 2 / `decision: block`
   * continues the run with the reason as feedback (capped by
   * `stopHookBlockCap`). `stopVerify` runs before these hooks when enabled.
   */
  Stop?: HookEntryConfig[] | undefined;
}

/** One registered hook entry: config plus runtime-only overrides. */
export interface HookEntry extends HookEntryConfig {
  /** Optional per-event matcher field name override. Normally inferred
   * from the event type. Rarely needed. */
  matchField?: string | undefined;
}

/** Decision returned by PreToolUse-style hooks. */
export interface PreHookResult {
  action: "allow" | "block";
  reason?: string | undefined;
  /** Rewritten tool input. When present, replaces the original input before
   * execution. Only the first hook's replacement wins; subsequent hooks see
   * the rewritten input. */
  updatedInput?: unknown | undefined;
  /** Extra compact instructions a PreCompact hook returned. */
  additionalInstructions?: string | undefined;
  warnings: string[];
}
