import type { PermissionResolution, PlanStep, QuestionAnswers } from "@codepilot/core";
import type { PendingPermission, PendingQuestion } from "../../protocol/client.js";
import type { Activity, SubagentRun, UiStatus } from "../../state/reducer.js";
import type { Row } from "../../state/rows.js";

export type Density = "comfortable" | "compact";

export interface TranscriptProps {
  rows: Row[];
  status: UiStatus;
  permission?: PendingPermission;
  /** All unanswered permissions for this session; cards can be decided independently. */
  permissions?: PendingPermission[];
  question?: PendingQuestion;
  activity?: Activity;
  density?: Density;
  /** Current plan steps, used to show "step N/M: <title>" live while tools run
   * so the user sees progress between plan_update events. */
  plan?: PlanStep[];
  /** Render the latest plan as a full card (off when a side panel shows it). */
  planInline?: boolean;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
  onAnswer(answers: QuestionAnswers): void;
  onRetry(): void;
  /** Sub-agents spawned by `task` calls, keyed by the parent tool call id. */
  subagents?: Record<string, SubagentRun[]>;
  /** Open a workspace path in the in-app preview (or host editor). An optional
   * `line` is honored by the IDE-host path (embedded); the in-app preview
   * ignores it. */
  onOpenPath?: (path: string, line?: number) => void;
  /** Fetch a workspace-relative image as a data URL — powers inline media
   * completion cards. Absent in hosts without workspace file access. */
  fetchWorkspaceImage?: (path: string) => Promise<{ mediaType: string; base64: string } | null>;
  /** Fetch an offloaded history image by content id for lazy rendering. */
  fetchHistoryMedia?: (mediaId: string) => Promise<{ mediaType: string; base64: string } | null>;
  /** Prove a referenced path resolves to an existing file — gates the
   * clickable affordance so links cannot lead to ENOENT. */
  resolveWorkspacePath?: (path: string) => Promise<{ exists: boolean; path: string; absolute: string } | null>;
  /** Open a host native before↔after diff for an edit/write tool step (IDE). */
  onOpenDiff?: (toolCallId: string) => void;
  /** Insert a code block into the IDE editor (embedded only). When set, code
   * blocks show an "Insert" action; returns false if the host declined. */
  onInsertCode?: (text: string) => boolean;
  /** Quote selected transcript text into the composer. */
  onAddToChat?: (text: string) => void;
  /** Create a new session from the given user message and switch into it.
   * The original session stays untouched. Absent where this is unsupported. */
  onForkUserMessage?: (messageId: string) => void;
  /** Edit a sent user message: fork the session so the copy ends right
   * before that message, then refill the composer with the original text.
   * The original session stays untouched; sending replaces the prompt in
   * the copy. Absent where forking is unsupported. */
  onEditUserMessage?: (messageId: string, text: string) => void;
  /** Revert the file edits of the latest turn (snapshot undo). The button
   * anchors to the last real user message — the only spot where "undo this
   * turn" is an honest description of what the machinery pops. */
  onUndoUserTurn?: () => void;
  /** The scroll container that wraps this transcript. When provided, drilling
   * into a sub-agent and back restores each view's own scroll position instead
   * of leaking the sub-agent's scroll offset onto the main task view. */
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  /** Active session — scopes sub-agent scroll restore so A→B does not leak. */
  sessionId?: string;
  /** Mount the full transcript (find bar open) instead of the recent tail. */
  revealAll?: boolean;
}

export interface SubagentNav {
  runs: Record<string, SubagentRun[]>;
  open(toolCallId: string, index: number): void;
}
