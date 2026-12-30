import type { ProviderFailureKind } from "./provider.js";
import type { ToolErrorInfo, ToolInvocationInfo, UsageInfo } from "./blocks.js";
/**
 * Optional envelope fields stamped onto every persisted session event so
 * transcripts can be audited (cwd / branch / version / parent chain)
 * without bloating the live UI event stream.
 */
export interface EventMeta {
  /** Epoch ms when the event was produced. */
  ts?: number | undefined;
  /** Link id of the previous persisted event (`message.id`, `tool_call.id`, …). */
  parentId?: string | undefined;
  /** Unique node id for the in-file branch tree. Absent on legacy events. */
  nodeId?: string | undefined;
  /** Parent node in the branch tree. Null is an explicit branch root; absent
   * means a legacy linear event or the current leaf supplied by the append path. */
  treeParent?: string | null | undefined;
  /** Workspace cwd at persist time. */
  cwd?: string | undefined;
  /** Current git branch when available. */
  gitBranch?: string | undefined;
  /** `@codepilot/core` version that wrote the event. */
  version?: string | undefined;
  /** On-disk JSONL event schema version (independent of software version). */
  schemaVersion?: number | undefined;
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
  lastSeq?: number | undefined;
  /** sampling = provider stream; tools = barrier / tool execution. */
  phase?: ClaimPhase | undefined;
}

/** Non-sensitive metadata for one tool call sealed during crash recovery.
 * Deliberately omits tool input; id/name/provenance/outcome are enough for a
 * host to explain what may need user verification. */
export interface InterruptedSealedTool {
  toolCallId: string;
  name: string;
  error: ToolErrorInfo;
  invocation?: ToolInvocationInfo | undefined;
}

/** Non-sensitive metadata for a nested invocation sealed during crash recovery.
 * These rows explain what happened inside code_mode/tools.call; they never
 * include nested tool input. */
export interface InterruptedSealedInvocation {
  invocationId: string;
  parentToolCallId?: string | undefined;
  /** Sub-agent session scope for a relayed invocation; undefined = main session. */
  subagentSessionId?: string | undefined;
  /** Session containing the task invocation that spawned the sub-agent scope. */
  subagentParentSessionId?: string | undefined;
  /** Task invocation in the parent session that spawned the sub-agent scope. */
  subagentParentToolCallId?: string | undefined;
  name: string;
  error: ToolErrorInfo;
  invocation?: ToolInvocationInfo | undefined;
}

export interface InterruptedRunInfo {
  sessionId: string;
  /** The claim the interrupted run held, when one was recorded. */
  claim?:
    | {
        executionId: string;
        turn: number;
        model: string;
        startedAt: number;
        lastSeq?: number | undefined;
        phase?: ClaimPhase | undefined;
        fingerprint?: string | undefined;
      }
    | undefined;
  /** How many orphaned tool calls were sealed during recovery. */
  sealedToolCalls: number;
  /** Per-call recovery metadata, capped to identification/outcome/provenance —
   * never tool input. */
  sealedTools?: InterruptedSealedTool[] | undefined;
  /** Nested canonical invocations sealed because their lifecycle was unfinished
   * when the process crashed. */
  sealedNestedInvocations?: InterruptedSealedInvocation[] | undefined;
  /**
   * True when the same fingerprint hit `restartLimit` inside the restart
   * window — auto-resume is suppressed; the host may still offer a manual
   * Continue.
   */
  restartLimited?: boolean | undefined;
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
  subagentSessionId?: string | undefined;
  subagentRunSeq?: number | undefined;
  subagentStatus?: "running" | "ok" | "failed" | "interrupted" | undefined;
  /** Structured correlation for background_job_completion notices carrying
   * generated media: workspace-relative result paths (one per candidate)
   * plus shared pixel dimensions. Input-free lifecycle metadata; the
   * human-readable body stays in text. Clients use these to render inline
   * previews — the bytes are fetched through the workspace file channel,
   * never embedded in the transcript. */
  mediaKind?: "image" | "video" | undefined;
  mediaPaths?: string[] | undefined;
  mediaWidth?: number | undefined;
  mediaHeight?: number | undefined;
}

/** Durable disposition of one provider sampling attempt. Diagnostic control
 * evidence only: the model-visible transcript is sealed separately, so this
 * row carries classifications and counters but never the raw provider error. */
export interface AttemptEvent {
  type: "attempt";
  turn: number;
  attemptIndex: number;
  outcome: "retry" | "sealed" | "aborted" | "error";
  failureKind?: ProviderFailureKind | undefined;
  finishReason?: string | undefined;
  sealedToolCalls?: number | undefined;
  shrinkStep?: "payload" | "overflow" | "media" | undefined;
  usage?:
    | {
        input: number;
        output: number;
        cacheRead?: number | undefined;
        cacheWrite?: number | undefined;
      }
    | undefined;
  ts: number;
}

export type PermissionDecisionAuditSource = "policy" | "rule" | "user" | "classifier" | "mode" | "headless" | "handler-error" | "hook" | "abort";

export type PermissionDecisionAuditScope = "once" | "session" | "project" | "user" | "auto" | "rule" | "policy";

/** What initiated a compaction decision. `precompute` is the turn-boundary
 * background summary; `mid-turn` covers proactive pressure inside a running
 * turn and pre-send near-window recovery; `overflow`/`payload` are reactive
 * provider rejections. */
export type CompactionDiagnosticTrigger = "auto" | "manual" | "precompute" | "mid-turn" | "usage-pressure" | "overflow" | "payload" | "native";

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
  backgroundJobs?:
    | Array<{
        id: string;
        command: string;
        ownerSessionId?: string | undefined;
        startedAt?: string | undefined;
        status: "running";
      }>
    | undefined;
  subagents?:
    | Array<{
        sessionId: string;
        objective: string;
        parentToolCallId?: string | undefined;
        runSeq?: number | undefined;
        startedAt?: number | undefined;
        status: "running";
      }>
    | undefined;
}

/** Structured compaction outcome evidence. Diagnostic control event only:
 * counts, stages, and failure classification, never transcript content. */
export interface CompactionDiagnosticEvent {
  type: "compaction_diagnostic";
  trigger: CompactionDiagnosticTrigger;
  phase: CompactionDiagnosticPhase;
  implementation: CompactionDiagnosticImplementation;
  reason: string;
  tokensBefore?: number | undefined;
  tokensAfter?: number | undefined;
  /** Whether the authoritative live transcript prefix stayed byte-for-byte
   * intact. A background failure can preserve it even when its private
   * working copy was trimmed; an applied compaction cannot. */
  cachePreserved?: boolean | undefined;
  /** Severest transcript level reached when a fallback applied. */
  fallbackLevel?: CompactionTranscriptLevel | undefined;
  summaryFailure?: CompactionSummaryFailure | undefined;
  /** Per-stage trace when the local pipeline produced one, including runs
   * that aborted before a compaction boundary existed. */
  rungs?: CompactionRungTrace[] | undefined;
  /** True when the work ran as background precompute rather than blocking a
   * turn; lets status surfaces distinguish staged work from applied cuts. */
  background?: boolean | undefined;
  /** Lifecycle marker for background work. `started` is emitted transiently
   * (not persisted in history); terminal states are durable. */
  state?: "started" | "staged" | "discarded" | "failed" | "native" | undefined;
  /** Wall-clock duration of the background summariser or endpoint call. */
  durationMs?: number | undefined;
  /** Actual provider-reported usage for the auxiliary compaction call, when
   * the transport returned it. */
  usage?: UsageInfo | undefined;
  /** Model that served the auxiliary compaction call. */
  model?: string | undefined;
}
