/**
 * Platform-independent transcript projection contracts.
 *
 * The shared engine owns event-fold control flow; hosts own row materialization.
 * These types are the narrow seam between the two.
 */

import type {
  AgentMode,
  CompactionRungTrace,
  CompactionSummaryFailure,
  CompactionTranscriptLevel,
  Event,
  FollowUpItem,
  ImageAttachment,
  PlanStep,
  SavedUpload,
  UsageInfo,
} from "@codepilot/contracts";

export interface ActivitySnapshot {
  phase: "model" | "tools";
  since: number;
  tools?: string[] | undefined;
}

export interface TurnBudgetSnapshot {
  turn: number;
  windDownAt: number | null;
  maxTurns: number | null;
  stalledTurns: number;
  warning?: boolean | undefined;
}

/** Role/text/streaming facts every client needs for a transcript message. */
export interface MessageSkeleton {
  id: string;
  role: "user" | "assistant";
  text: string;
  reasoning?: string | undefined;
  streaming: boolean;
  model?: string | undefined;
  steer?: boolean | undefined;
  /** User-attached media and uploads are transcript facts, not rendering metadata. */
  images?: ImageAttachment[] | undefined;
  files?: SavedUpload[] | undefined;
}

/** Lifecycle facts every client needs for one tool invocation. */
export interface ToolSkeleton {
  id: string;
  name: string;
  input: unknown;
  /** "streaming" is the pre-seal generation phase: input is still arriving
   * and nothing has executed. It becomes "running" when the call seals. */
  status: "streaming" | "running" | "ok" | "error";
  result?: string | undefined;
  artifactRef?: string | undefined;
  images?: ImageAttachment[] | undefined;
  liveOutput?: { tail: string; truncated: boolean } | undefined;
  startedAt?: number | undefined;
  finishedAt?: number | undefined;
  permission?:
    | {
        decision: "allow" | "deny";
        source: string;
        scope: string;
        reason?: string | undefined;
      }
    | undefined;
  /** Pre-seal input preview plus its parse machinery, present only while the
   * input still streams. Dropped when the sealed input becomes authoritative. */
  inputStream?: import("./toolInputStream.js").ToolInputStreamState | undefined;
}

export interface RetrySkeleton {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}

export interface TeamSkeleton {
  from: string;
  to: string;
  text: string;
  kind?: "assignment" | "conclusion" | "conflict" | "summary" | "status" | "msg" | undefined;
}

export interface GoalSkeleton {
  round: number;
  maxRounds?: number | undefined;
  status: "running" | "completed" | "blocked" | "round_limit";
  detail?: string | undefined;
}

/** Canonical row skeleton. Rendering metadata stays in the platform row. */
export type TranscriptRowSkeleton =
  | { kind: "message"; message: MessageSkeleton }
  | { kind: "tool"; tool: ToolSkeleton }
  | { kind: "plan"; steps: PlanStep[] }
  | { kind: "usage"; usage: UsageInfo }
  | {
      kind: "compaction";
      summary: string;
      foldKind?: "summary" | "micro-fold" | undefined;
      level?: CompactionTranscriptLevel | undefined;
      rungs?: CompactionRungTrace[] | undefined;
      summaryFailure?: CompactionSummaryFailure | undefined;
    }
  | { kind: "branch_summary"; summary: string }
  | {
      kind: "error";
      message: string;
      recoverable: boolean;
      recoveryHint?: string | undefined;
    }
  | { kind: "mode"; mode: string }
  | { kind: "system"; text: string }
  | {
      kind: "system_notice";
      id: string;
      noticeKind: string;
      text: string;
      mediaKind?: "image" | "video" | undefined;
      mediaPaths?: string[] | undefined;
      mediaWidth?: number | undefined;
      mediaHeight?: number | undefined;
    }
  | {
      kind: "browser_direct";
      id?: string | undefined;
      command: string;
      output: string;
      ok: boolean;
    }
  | { kind: "team"; team: TeamSkeleton }
  | { kind: "retry"; retry: RetrySkeleton }
  | { kind: "attempt"; attempt: Extract<Event, { type: "attempt" }> }
  | { kind: "goal"; goal: GoalSkeleton };

/** Deliberate presentation-policy differences between terminal and DOM hosts. */
export interface TranscriptProjectionPolicy {
  /** Terminal scrollback can only drop a live suffix; DOM can filter anywhere. */
  cleanupTransient: "suffix" | "everywhere";
  /** Terminal keeps completed plans as history; DOM renders update markers. */
  planRows: "upsert-live" | "append";
  /** Transient rate limits are a live row in the terminal, a toast in the DOM. */
  transientError: "row" | "notice";
  /** Notices a platform intentionally leaves out of its transcript. */
  ignoredSystemNoticeKinds?: readonly string[] | undefined;
  /** Whether endpoint changes also produce a transient host notice. */
  modelNotice: boolean;
  /** Whether an already-approved mode request is mirrored before the mode event. */
  mirrorModeRequest: boolean;
  /** Whether goal progress is a durable transcript row in this host. */
  goalProgressRow: boolean;
}

export interface SkeletonRowContext<P, R> {
  at: number;
  event: Event;
  replay: boolean;
  platform: P | undefined;
  previous?: R | undefined;
}

/**
 * Bidirectional materialization seam. `toSkeleton` erases rendering metadata;
 * `fromSkeleton` re-applies it, using `previous` to preserve platform fields
 * that are not part of the wire projection (diffs, content blocks, themes).
 */
export interface TranscriptProjectionAdapter<R, P = undefined> {
  policy: TranscriptProjectionPolicy;
  toSkeleton(row: R): TranscriptRowSkeleton | undefined;
  fromSkeleton(skeleton: TranscriptRowSkeleton, context: SkeletonRowContext<P, R>): R | undefined;
}

export type ProjectionNotice =
  | { kind: "stop_continue"; count: number; cap: number; reason: string }
  | { kind: "provider_capability_degraded"; detail: string }
  | { kind: "provider_failover"; from: string; to: string; failureKind: string }
  | { kind: "edit_progress"; path: string; index: number; total: number }
  | {
      kind: "interrupted_run";
      sealedToolCalls: number;
      names: string[];
      totalInvocations: number;
    }
  | { kind: "system_notice"; noticeKind: string }
  | {
      kind: "goal_progress";
      round: number;
      maxRounds?: number | undefined;
      status: "running" | "completed" | "blocked" | "round_limit";
      reason?: string | undefined;
      blockedReason?: string | undefined;
    }
  | { kind: "goal_request"; objective: string }
  | { kind: "mode"; mode: AgentMode }
  | { kind: "model"; model: string; providerId?: string | undefined }
  | { kind: "transient_error" };

export interface ProjectionStateEffect {
  status?: "thinking" | "idle" | "compacting" | "waiting_permission" | undefined;
  activity?: ActivitySnapshot | undefined;
  clearActivity?: boolean | undefined;
  turnBudget?: TurnBudgetSnapshot | undefined;
  clearTurnBudget?: boolean | undefined;
  usageDelta?: UsageInfo | undefined;
  plan?: PlanStep[] | undefined;
  followUps?: FollowUpItem[] | undefined;
  model?: { model: string; providerId?: string | undefined } | undefined;
  agentMode?: AgentMode | undefined;
  requestStartedAt?: number | undefined;
  rawStatus?: "idle" | "running" | "waiting_permission" | "compacting" | undefined;
}

export type TranscriptProjectionResult<R> =
  | { handled: false }
  | {
      handled: true;
      rows: R[];
      at: number;
      effect: ProjectionStateEffect;
      notice?: ProjectionNotice | undefined;
      message?: MessageSkeleton | undefined;
      toolResult?: ToolSkeleton | undefined;
      error?: { message: string; recoverable: boolean; transient: boolean } | undefined;
    };

export interface ProjectTranscriptOptions<P> {
  at?: number | undefined;
  replay?: boolean | undefined;
  platform?: P | undefined;
}
