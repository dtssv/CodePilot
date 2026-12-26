import type { ProviderFailureKind } from "./provider.js";
import type { InputFitResolution } from "./chatProvider.js";
import type { ContentBlock, ImageAttachment, MessageDelta, PlanStep, SavedUpload, ToolErrorInfo, ToolInvocationInfo, UsageInfo } from "./blocks.js";
import type { HookEventName, HookExecutionOutcome, HookProvenance } from "./hooks.js";
import type { AgentMode } from "./modes.js";
import type { PolicyProvenance, PreflightPolicyMatrixStep } from "./permissions.js";
import type { UsageEvent } from "./usage.js";
import type { FollowUpItem } from "./followUps.js";
/**
 * Optional envelope fields stamped onto every persisted session event so
 * transcripts can be audited (cwd / branch / version / parent chain)
 * without bloating the live UI event stream.
 */
export interface EventMeta {
  /** Epoch ms when the event was produced. */
  ts?: number;
  /** Link id of the previous persisted event (`message.id`, `tool_call.id`, …). */
  parentId?: string;
 /** Unique node id for the in-file branch tree. Absent on legacy events. */
  nodeId?: string;
 /** Parent node in the branch tree. Null is an explicit branch root; absent
  * means a legacy linear event or the current leaf supplied by the append path. */
  treeParent?: string | null;
  /** Workspace cwd at persist time. */
  cwd?: string;
  /** Current git branch when available. */
  gitBranch?: string;
  /** `@codepilot/core` version that wrote the event. */
  version?: string;
  /** On-disk JSONL event schema version (independent of software version). */
  schemaVersion?: number;
}

/** Outcome of sealing a crash-interrupted run: which execution was cut off and
 * how many orphaned tool calls were closed. Carried by the `interrupted_run`
 * event and returned by the boot-time recovery sweep. */
/** Where a durable-execution claim was when the process died. */
type ClaimPhase = "sampling" | "tools";

export interface ExecutionClaim {
  /** Unique id for this execution attempt (one per prompt/turn start). */
  executionId: string;
  /** 1-based turn/prompt counter within the session. */
  turn: number;
  /** Model id driving the run. */
  model: string;
  /** Fingerprint of the history the run started from (event count +
   * last link id), so a resumer can tell the transcript apart. */
  fingerprint: string;
  /** Epoch ms when the claim was taken. */
  startedAt: number;
  /** Last persisted event index (0-based) when the claim was written/updated. */
  lastSeq?: number;
  /** sampling = provider stream; tools = barrier / tool execution. */
  phase?: ClaimPhase;
}

/** Non-sensitive metadata for one tool call sealed during crash recovery.
 * Deliberately omits tool input; id/name/provenance/outcome are enough for a
 * host to explain what may need user verification. */
export interface InterruptedSealedTool {
  toolCallId: string;
  name: string;
  error: ToolErrorInfo;
  invocation?: ToolInvocationInfo;
}

/** Non-sensitive metadata for a nested invocation sealed during crash recovery.
 * These rows explain what happened inside code_mode/tools.call; they never
 * include nested tool input. */
export interface InterruptedSealedInvocation {
  invocationId: string;
  parentToolCallId?: string;
  /** Sub-agent session scope for a relayed invocation; undefined = main session. */
  subagentSessionId?: string;
  /** Session containing the task invocation that spawned the sub-agent scope. */
  subagentParentSessionId?: string;
  /** Task invocation in the parent session that spawned the sub-agent scope. */
  subagentParentToolCallId?: string;
  name: string;
  error: ToolErrorInfo;
  invocation?: ToolInvocationInfo;
}

export interface InterruptedRunInfo {
  sessionId: string;
  /** The claim the interrupted run held, when one was recorded. */
  claim?: {
    executionId: string;
    turn: number;
    model: string;
    startedAt: number;
    lastSeq?: number;
    phase?: ClaimPhase;
    fingerprint?: string;
  };
  /** How many orphaned tool calls were sealed during recovery. */
  sealedToolCalls: number;
  /** Per-call recovery metadata, capped to identification/outcome/provenance —
   * never tool input. */
  sealedTools?: InterruptedSealedTool[];
  /** Nested canonical invocations sealed because their lifecycle was unfinished
   * when the process crashed. */
  sealedNestedInvocations?: InterruptedSealedInvocation[];
  /**
   * True when the same fingerprint hit `restartLimit` inside the restart
   * window — auto-resume is suppressed; the host may still offer a manual
   * Continue.
   */
  restartLimited?: boolean;
}

/** Durable engine-generated control notice. Never a transcript user/assistant
 * message; successful provider request rows carrying its id are the delivery
 * receipt. */
export interface SystemNoticeEvent {
  type: "system_notice";
  id: string;
  kind: string;
  text: string;
  /** Structured correlation for background_subagent_completion notices.
   * Input-free lifecycle metadata; the human-readable body stays in text. */
  subagentSessionId?: string;
  subagentRunSeq?: number;
  subagentStatus?: "running" | "ok" | "failed" | "interrupted";
  /** Structured correlation for background_job_completion notices carrying
   * generated media: workspace-relative result paths (one per candidate)
   * plus shared pixel dimensions. Input-free lifecycle metadata; the
   * human-readable body stays in text. Clients use these to render inline
   * previews — the bytes are fetched through the workspace file channel,
   * never embedded in the transcript. */
  mediaKind?: "image" | "video";
  mediaPaths?: string[];
  mediaWidth?: number;
  mediaHeight?: number;
}

/** Durable disposition of one provider sampling attempt. Diagnostic control
 * evidence only: the model-visible transcript is sealed separately, so this
 * row carries classifications and counters but never the raw provider error. */
export interface AttemptEvent {
  type: "attempt";
  turn: number;
  attemptIndex: number;
  outcome: "retry" | "sealed" | "aborted" | "error";
  failureKind?: ProviderFailureKind;
  finishReason?: string;
  sealedToolCalls?: number;
  shrinkStep?: "payload" | "overflow";
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  ts: number;
}

export type PermissionDecisionAuditSource =
  | "policy"
  | "rule"
  | "user"
  | "classifier"
  | "mode"
  | "headless"
  | "handler-error"
  | "hook"
  | "abort";

export type PermissionDecisionAuditScope = "once" | "session" | "project" | "user" | "auto" | "rule" | "policy";

/** What initiated a compaction decision. `precompute` is the turn-boundary
 * background summary; `mid-turn` covers proactive pressure inside a running
 * turn and pre-send near-window recovery; `overflow`/`payload` are reactive
 * provider rejections. */
export type CompactionDiagnosticTrigger =
  | "auto"
  | "manual"
  | "precompute"
  | "mid-turn"
  | "usage-pressure"
  | "overflow"
  | "payload"
  | "native";

/** Pipeline stage a compaction diagnostic is primarily about. */
export type CompactionDiagnosticPhase = "prune" | "summarize" | "hard-trim" | "budget-reset" | "adoption" | "unknown";

/** Which implementation acted. Local implementations rewrite the session-owned
 * transcript projection; provider-native compaction is adopted from server-side
 * context management. */
export type CompactionDiagnosticImplementation = "local-summary" | "local-prune" | "local-reset" | "provider-native";

export type CompactionTranscriptLevel = "verbatim" | "fold" | "summarize" | "hard-trim";

export interface CompactionSummaryFailure {
  cause: "error" | "degenerate";
  detail: string;
  outcome: "aborted" | "hard-trim-fallback";
}

export interface CompactionRungTrace {
  rung: "prune" | "summarize" | "hard-trim" | "budget-reset";
  fired: boolean;
  reason: string;
  tokensBefore: number;
  tokensAfter: number;
}

/** Replayable manifest of side-effect owners still running when a compaction
 * checkpoint is written. Text is capped and secret-redacted by the producer;
 * the boundary stores identifiers and intent, never output logs. */
export interface CompactionActiveWork {
  backgroundJobs?: Array<{
    id: string;
    command: string;
    ownerSessionId?: string;
    startedAt?: string;
    status: "running";
  }>;
  subagents?: Array<{
    sessionId: string;
    objective: string;
    parentToolCallId?: string;
    runSeq?: number;
    startedAt?: number;
    status: "running";
  }>;
}

/** Structured compaction outcome evidence. Diagnostic control event only:
 * counts, stages, and failure classification, never transcript content. */
export interface CompactionDiagnosticEvent {
  type: "compaction_diagnostic";
  trigger: CompactionDiagnosticTrigger;
  phase: CompactionDiagnosticPhase;
  implementation: CompactionDiagnosticImplementation;
  reason: string;
  tokensBefore?: number;
  tokensAfter?: number;
  /** Whether the authoritative live transcript prefix stayed byte-for-byte
   * intact. A background failure can preserve it even when its private
   * working copy was trimmed; an applied compaction cannot. */
  cachePreserved?: boolean;
  /** Severest transcript level reached when a fallback applied. */
  fallbackLevel?: CompactionTranscriptLevel;
  summaryFailure?: CompactionSummaryFailure;
  /** Per-stage trace when the local pipeline produced one, including runs
   * that aborted before a compaction boundary existed. */
  rungs?: CompactionRungTrace[];
}
