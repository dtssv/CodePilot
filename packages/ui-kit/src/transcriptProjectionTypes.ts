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
  tools?: string[];
}

export interface TurnBudgetSnapshot {
  turn: number;
  windDownAt: number | null;
  maxTurns: number | null;
  stalledTurns: number;
  warning?: boolean;
}

/** Role/text/streaming facts every client needs for a transcript message. */
export interface MessageSkeleton {
  id: string;
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  streaming: boolean;
  model?: string;
  steer?: boolean;
  /** User-attached media and uploads are transcript facts, not rendering metadata. */
  images?: ImageAttachment[];
  files?: SavedUpload[];
}

/** Lifecycle facts every client needs for one tool invocation. */
export interface ToolSkeleton {
  id: string;
  name: string;
  input: unknown;
  /** "streaming" is the pre-seal generation phase: input is still arriving
   * and nothing has executed. It becomes "running" when the call seals. */
  status: "streaming" | "running" | "ok" | "error";
  result?: string;
  artifactRef?: string;
  images?: ImageAttachment[];
  liveOutput?: { tail: string; truncated: boolean };
  startedAt?: number;
  finishedAt?: number;
  permission?: {
    decision: "allow" | "deny";
    source: string;
    scope: string;
    reason?: string;
  };
  /** Pre-seal input preview plus its parse machinery, present only while the
   * input still streams. Dropped when the sealed input becomes authoritative. */
  inputStream?: import("./toolInputStream.js").ToolInputStreamState;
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
  kind?: "assignment" | "conclusion" | "conflict" | "summary" | "status" | "msg";
}

export interface GoalSkeleton {
  round: number;
  maxRounds?: number;
  status: "running" | "completed" | "blocked" | "round_limit";
  detail?: string;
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
      foldKind?: "summary" | "micro-fold";
      level?: CompactionTranscriptLevel;
      rungs?: CompactionRungTrace[];
      summaryFailure?: CompactionSummaryFailure;
    }
  | { kind: "branch_summary"; summary: string }
  | { kind: "error"; message: string; recoverable: boolean; recoveryHint?: string }
  | { kind: "mode"; mode: string }
  | { kind: "system"; text: string }
  | {
      kind: "system_notice";
      id: string;
      noticeKind: string;
      text: string;
      mediaKind?: "image" | "video";
      mediaPaths?: string[];
      mediaWidth?: number;
      mediaHeight?: number;
    }
  | { kind: "browser_direct"; id?: string; command: string; output: string; ok: boolean }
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
  ignoredSystemNoticeKinds?: readonly string[];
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
  previous?: R;
}

/**
 * Bidirectional materialization seam. `toSkeleton` erases rendering metadata;
 * `fromSkeleton` re-applies it, using `previous` to preserve platform fields
 * that are not part of the wire projection (diffs, content blocks, themes).
 */
export interface TranscriptProjectionAdapter<R, P = undefined> {
  policy: TranscriptProjectionPolicy;
  toSkeleton(row: R): TranscriptRowSkeleton | undefined;
  fromSkeleton(
    skeleton: TranscriptRowSkeleton,
    context: SkeletonRowContext<P, R>,
  ): R | undefined;
}

export type ProjectionNotice =
  | { kind: "stop_continue"; count: number; cap: number; reason: string }
  | { kind: "provider_capability_degraded"; detail: string }
  | { kind: "provider_failover"; from: string; to: string; failureKind: string }
  | { kind: "edit_progress"; path: string; index: number; total: number }
  | { kind: "interrupted_run"; sealedToolCalls: number; names: string[]; totalInvocations: number }
  | { kind: "system_notice"; noticeKind: string }
  | {
      kind: "goal_progress";
      round: number;
      maxRounds?: number;
      status: "running" | "completed" | "blocked" | "round_limit";
      reason?: string;
      blockedReason?: string;
    }
  | { kind: "goal_request"; objective: string }
  | { kind: "mode"; mode: AgentMode }
  | { kind: "model"; model: string; providerId?: string }
  | { kind: "transient_error" };

export interface ProjectionStateEffect {
  status?: "thinking" | "idle" | "compacting" | "waiting_permission";
  activity?: ActivitySnapshot;
  clearActivity?: boolean;
  turnBudget?: TurnBudgetSnapshot;
  clearTurnBudget?: boolean;
  usageDelta?: UsageInfo;
  plan?: PlanStep[];
  followUps?: FollowUpItem[];
  model?: { model: string; providerId?: string };
  agentMode?: AgentMode;
  requestStartedAt?: number;
  rawStatus?: "idle" | "running" | "waiting_permission" | "compacting";
}

export type TranscriptProjectionResult<R> =
  | { handled: false }
  | {
      handled: true;
      rows: R[];
      at: number;
      effect: ProjectionStateEffect;
      notice?: ProjectionNotice;
      message?: MessageSkeleton;
      toolResult?: ToolSkeleton;
      error?: { message: string; recoverable: boolean; transient: boolean };
    };

export interface ProjectTranscriptOptions<P> {
  at?: number;
  replay?: boolean;
  platform?: P;
}
