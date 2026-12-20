import type { PermissionRequest } from "./permissions.js";
import type { ProviderName } from "./provider.js";

export interface HookProvenance {
  kind: "config" | "plugin" | "runtime";
  layer?: string;
  name?: string;
  path?: string;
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
  | "Stop";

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
  command?: string;
 /** HTTP endpoint to POST the payload to. Response body = JSON decisions (same
 * schema as `command` stdout). Non-2xx: 4xx → block, else warning. */
  http?: string;
 /** Optional: extra headers for the `http` request. Ignored for `command`. */
  httpHeaders?: Record<string, string>;
 /** Optional: timeout in ms for `http` requests (default 10s). */
  timeout?: number;
 /** MCP tool handler: invoke `<server>:<tool>` with the payload as args; result
 * parsed as JSON decisions. Requires a wired MCP resolver. */
  mcpTool?: string;
 /** Prompt handler: send payload as JSON to the small model; parse its text
 * response as JSON decisions. For NL hook logic. Requires a prompt resolver. */
  prompt?: string;
 /** Effect grading. `blocking` (default) hooks may block, rewrite input, and
 * inject feedback exactly as the event allows. `observer` hooks run for
 * visibility only — the engine neutralizes every effect channel after
 * auditing what the hook actually emitted: a block decision becomes a
 * no-opinion, a rewrite is discarded, a crash or timeout cannot trigger
 * fail-closed. The attempt is surfaced as a warning, never silent — an
 * observer emitting effect decisions is misconfiguration or compromise. */
  mode?: "blocking" | "observer";
 /** Agent handler: spawn a sub-agent with the payload as its objective; its
 * conclusion text is parsed as JSON decisions. Heavier than `prompt` but can
 * read_file to inspect the repo. Mutually exclusive with `command`/`http`.
 * Recursion guard: inside an agent hook's execution — including the whole
 * run of the sub-agent it spawns — agent-type entries never match, so hook
 * chains cannot spawn unbounded nested agents. Other handler types (which
 * cannot spawn agents) fire normally in that context. */
  agent?: string;
  /** When true, a PreToolUse hook that crashes, times out, is untrusted, or
   * returns non-empty invalid JSON blocks the tool instead of failing open.
   * Default false (existing behavior). */
  failClosed?: boolean;
  /** Exact or glob names of environment variables this command hook may
   * receive even when they look like credentials. Credential-shaped names
   * (KEY/SECRET/TOKEN/PASSWORD/…) are stripped from the hook process by
   * default; anything else passes through. */
  envPassthrough?: string[];
  /** Runtime-injected origin metadata used in diagnostics. */
  provenance?: HookProvenance;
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
  failPolicy?: Partial<Record<HookEventName, "open" | "closed">>;
 /** Fires when a session begins or resumes. Matcher: source (startup|resume|clear|compact|fork). */
  SessionStart?: HookEntryConfig[];
 /** Fires once when the session is disposed, before built-ins are torn down.
  * Observational (cannot block); a hook failure never interrupts disposal.
  * Matcher: "*". */
  SessionEnd?: HookEntryConfig[];
  /**
   * Fires once after session built-ins are wired, before SessionStart.
   * Matcher: "*".
   */
  Setup?: HookEntryConfig[];
 /** Fires when the user submits a prompt, before the model sees it. Can block or rewrite. */
  UserPromptSubmit?: HookEntryConfig[];
  PreToolUse?: HookEntryConfig[];
  PostToolUse?: HookEntryConfig[];
  /**
   * Fires after a tool returns an error or throws. Matcher: tool name.
   * May append feedback or replace error text (PostHookResult).
   */
  PostToolUseFailure?: HookEntryConfig[];
  /**
   * Fires immediately before an interactive permission prompt. Matcher: tool name.
   * Observational only.
   */
  PermissionRequest?: HookEntryConfig[];
  /**
   * Fires when a permission check resolves to deny. Matcher: tool name.
   * Observational only (PostPermissionDecision still fires for all outcomes).
   */
  PermissionDenied?: HookEntryConfig[];
  /**
   * Fires after a permission decision is finalized. Matcher: tool name.
   * Observational (cannot block). Payload: decision / reason / scope.
   */
  PostPermissionDecision?: HookEntryConfig[];
 /** Fires before context compaction. Matcher: trigger (manual|auto). Can block. */
  PreCompact?: HookEntryConfig[];
 /** Fires after compaction. Matcher: trigger (manual|auto). Cannot block. */
  PostCompact?: HookEntryConfig[];
  /**
   * Fires when a sub-agent run starts (cwd and tools resolved). Matcher:
   * agent_type (explore|plan|worker|custom).
   */
  SubagentStart?: HookEntryConfig[];
  /**
   * Fires when a sub-agent finishes. Matcher: agent_type (explore|worker|custom).
   * Exit 2 / `decision: block` continues the sub-agent with feedback (capped
   * by `stopHookBlockCap`), same contract as Stop.
   */
  SubagentStop?: HookEntryConfig[];
  /**
   * Fires when a tool writes or edits a file. Matcher: path (regex).
   * Wired by callers that perform the write.
   */
  FileChanged?: HookEntryConfig[];
  /** Fires when the effective working directory changes. Matcher: "*". */
  CwdChanged?: HookEntryConfig[];
  /**
   * Fires when a linked git worktree is created for isolation. Matcher: "*"
   * or branch via matchField.
   */
  WorktreeCreate?: HookEntryConfig[];
 /** Fires once after a parallel tool batch drains, before results return to
  * the model. Observational only — the tools already ran, so nothing can
  * gate; the payload is a batch summary (names, error/abort counts) for
  * audit and monitoring automation. Matcher: regex against the comma-joined
  * tool names in call order. */
  PostToolBatch?: HookEntryConfig[];
 /** Fires when an isolated subagent worktree is torn down at the end of its
  * run — the symmetric lifecycle counterpart of WorktreeCreate. Observational
  * only: removal is cleanup after the work concluded, nothing can gate.
  * Matcher: "*". */
  WorktreeRemove?: HookEntryConfig[];
 /** Fires before a mid-session model switch applies. Decision gate: a block
  * refuses the switch and the session keeps its current model. Fail-closed
  * by default — a policy gate that cannot run must never silently allow.
  * Matcher: regex against the TARGET model name. */
  ModelSwitch?: HookEntryConfig[];
  Notification?: HookEntryConfig[];
  /**
   * Fires when the agent is about to end a turn. Exit 2 / `decision: block`
   * continues the run with the reason as feedback (capped by
   * `stopHookBlockCap`). `stopVerify` runs before these hooks when enabled.
   */
  Stop?: HookEntryConfig[];
}

/** One registered hook entry: config plus runtime-only overrides. */
export interface HookEntry extends HookEntryConfig {
  /** Optional per-event matcher field name override. Normally inferred
   * from the event type. Rarely needed. */
  matchField?: string;
}

/** Decision returned by PreToolUse-style hooks. */
export interface PreHookResult {
  action: "allow" | "block";
  reason?: string;
  /** Rewritten tool input. When present, replaces the original input before
   * execution. Only the first hook's replacement wins; subsequent hooks see
   * the rewritten input. */
  updatedInput?: unknown;
  /** Extra compact instructions a PreCompact hook returned. */
  additionalInstructions?: string;
  warnings: string[];
}
