/**
 * Reducer core: state shape, action union, and the dispatch root. Split from
 * state/reducer.ts.
 */

import type { AgentMode, Event, FollowUpItem, PlanStep, UsageInfo } from "@codepilot/core";
import { type ActivitySnapshot, addUsageInfo, isTransientRateLimitMessage, type TurnBudgetSnapshot } from "@codepilot/ui-kit";
import type { PendingPermission, PendingQuestion } from "../protocol/client.js";
import type { PendingPrompts } from "./reduceEvents.js";
import { applyEvent, clearTransientRetryRows, mergeConsumedFollowUpIds, pendingOf, showPrompts } from "./reduceEvents.js";
import type { Row } from "./rows.js";
import {
  accumulateTouchedFiles,
  applyWorkspaceFiles,
  mutationsFromEvent,
  seedTouchedFiles,
  touchedFilesSorted,
  type Accumulator,
  type TouchedFile,
  type TouchedFileMutation,
} from "@codepilot/filechange/touchedFiles.js";
import { fileChangeFromToolCall } from "./diff.js";

export type UiStatus = "idle" | "thinking" | "waiting_permission" | "waiting_question" | "compacting";

/** A history page can end between a tool_call and its tool_result. The older
 * page then holds the call (path, input, diff) and the newer page holds a
 * result-only row with no input. One call id is one row: keep the result's
 * outcome and restore the call payload that the split dropped. */
function mergeSplitToolRows(prefix: Row[], tail: Row[]): Row[] {
  const tailAt = new Map<string, number>();
  for (let i = 0; i < tail.length; i++) {
    const row = tail[i]!;
    if (row.kind === "tool") tailAt.set(row.tool.id, i);
  }
  if (tailAt.size === 0) return [...prefix, ...tail];
  const mergedTail = tail.slice();
  const kept: Row[] = [];
  for (const row of prefix) {
    if (row.kind !== "tool") {
      kept.push(row);
      continue;
    }
    const index = tailAt.get(row.tool.id);
    const later = index === undefined ? undefined : mergedTail[index];
    if (index === undefined || later?.kind !== "tool") {
      kept.push(row);
      continue;
    }
    const input = later.tool.input ?? row.tool.input;
    const name = later.tool.name || row.tool.name;
    const finished = later.tool.status !== "running" && later.tool.status !== "streaming";
    mergedTail[index] = {
      kind: "tool",
      at: later.at,
      tool: {
        ...row.tool,
        ...later.tool,
        name,
        input,
        change: later.tool.change ?? row.tool.change ?? (input !== undefined ? fileChangeFromToolCall(name, input) : null),
        startedAt: row.tool.startedAt ?? later.tool.startedAt,
        finishedAt: later.tool.finishedAt ?? row.tool.finishedAt,
        status: finished ? later.tool.status : row.tool.status,
        result: later.tool.result ?? row.tool.result,
        permission: later.tool.permission ?? row.tool.permission,
      },
    };
  }
  return [...kept, ...mergedTail];
}

export interface AppState {
  connection: "disconnected" | "connecting" | "connected";
  /** Attempt counter while automatic reconnect is underway. */
  reconnectAttempt?: number;
  /** Set while disconnected or after a failure. */
  connectionError?: string;
  sessionId?: string;
  cwd: string;
  model?: string;
  /** Named provider preset id when known (cross-vendor picker). */
  providerId?: string;
  agentMode: AgentMode;
  status: UiStatus;
  rows: Row[];
  /** Monotonic revision bumped whenever `rows` changes (including edits or
   * rewinds that preserve row count and tail identity). Context-report
   * refreshes key on this so the gauge cannot serve stale data. */
  rowsRevision?: number;
  plan: PlanStep[];
  usage: UsageInfo;
  /** True when `usage` carries the server's whole-session total (set at
   * session-opened): lazy history prepends must not add to it — their
   * contribution is already inside. Absent/false falls back to accumulation
   * for servers that predate the authoritative total. */
  usageAuthoritative?: boolean;
  /** Session touched-files ledger. Seeded from the server's authoritative
   * whole-session extraction at session-opened (covers turns older than the
   * replay tail — rows alone cannot see them until they lazy-load), then
   * accumulated further as live mutation events arrive. Rows-derived
   * computation remains the fallback for servers that predate the wire field. */
  touchedFiles?: TouchedFile[];
  /** True when touchedFiles carries the server's whole-session ledger —
   * lazy history prepends must not re-accumulate their mutations. */
  filesAuthoritative?: boolean;
  /** Mutable continuation state for live accumulation — monotone by design,
   * shared across state versions without copying (accumulation is additive
   * and the projection recomputes in the same pass that mutates). */
  filesAccumulator?: Map<string, Accumulator>;
  permission?: PendingPermission;
  /** Every unanswered permission for the session on screen, oldest first. */
  permissions?: PendingPermission[];
  question?: PendingQuestion;
  /** Banner text for transient notices (mode switches, forks, errors). */
  notice?: string;
  /** Timing of the most recent LLM request (from the core `request` event),
   * surfaced so the UI can show how long the last turn took. */
  lastRequest?: {
    durationMs: number;
    ttftMs?: number;
    inputTokens?: number;
    outputTokens?: number;
  };
  /** Start of the in-flight provider request — the `since` of the last
   * `activity` phase "model" notice. Live TTFT anchors HERE (this request),
   * not at the turn's user prompt. */
  requestStartedAt?: number;
  /** Timing of the last finished request, held until the assistant message it
   * belongs to lands; then moved onto that row so it survives replay. */
  pendingRequest?: { ttftMs?: number; durationMs?: number };
  /** What the running turn is waiting on right now (model vs tools). */
  activity?: Activity;
  /** Background compaction precompute status, from transient/diagnostic
   * `compaction_diagnostic` events so the gauge can show non-blocking work. */
  backgroundCompaction?: {
    inFlight: boolean;
    state?: "started" | "staged" | "discarded" | "failed" | "native" | undefined;
    reason: string;
    tokensBefore?: number | undefined;
    tokensAfter?: number | undefined;
    durationMs?: number | undefined;
    usage?: UsageInfo | undefined;
    model?: string | undefined;
    at: number;
  };
  /** Latest per-turn budget snapshot (from `turn_budget`). `windDownAt`/
   * `maxTurns` are null when unlimited; `warning` marks an imminent wind-down.
   * Cleared when a prompt settles. */
  turnBudget?: TurnBudgetSnapshot;
  /** Sub-agents spawned by `task` calls, keyed by the parent tool call id. */
  subagents?: Record<string, SubagentRun[]>;
  /** Live plugin-UI panels, keyed by `${plugin}/${panelId}`. Frames arrive
   * through the transient session channel and the late-joiner mirror; they
   * are rendering facts, not transcript facts, so nothing here replays from
   * history — a fresh open re-seeds from the host's mirror instead. */
  pluginUi?: Record<
    string,
    {
      plugin: string;
      panelId: string;
      frame: import("@codepilot/contracts/pluginUi.js").PluginUiFrame;
    }
  >;
  /** Every unanswered prompt, across sessions, oldest first. `permission`
   * and `question` are the head of the queue for the session on screen —
   * parallel tool calls raise several at once, and other sessions' prompts
   * wait here until the user switches back to them. */
  pending?: PendingPrompts;
  sessions: {
    id: string;
    title: string;
    updatedAt: number;
    cwd: string;
    liveWriterPid?: number;
    running?: boolean;
  }[];
  /** Cross-session attention: live sessions blocked on an unanswered
   * permission/question prompt, keyed by session id. */
  waiting: Record<string, ("permission" | "question")[]>;
  /** Follow-up prompts waiting while the current run is busy. */
  followUps?: FollowUpItem[];
  /** Inbox ids whose user message is already in this session. A late queue
   * snapshot must not put those items back on screen after they were sent. */
  consumedFollowUpIds?: string[];
  /** Injects queued via Inject, waiting for the current step to finish. */
  pendingSteers?: string[];
  /** Exclusive index for `session/history` backfill; absent when history is complete. */
  historyBefore?: number;
  /** True while this handle is a read-only snapshot of a lease held elsewhere. */
  readOnly?: boolean;
}

export interface SubagentRun {
  index: number;
  objective: string;
  state: "running" | "ok" | "failed" | "interrupted";
  /** Session-global unique sequence for this dispatch (for a stable `#N`). */
  runSeq?: number;
  /** The sub-agent's stable id (`sub_…`); the handle for continuation. */
  sessionId?: string;
  /** True for a sub-agent dispatched with `run: "background"`. */
  background?: boolean;
  /** The sub-agent's own transcript, reduced like a session. */
  view: AppState;
}

export type Activity = ActivitySnapshot;

export type Action =
  | { type: "connecting" }
  | { type: "connected"; cwd: string; modes: AgentMode[] }
  | { type: "disconnected"; error?: string }
  | { type: "reconnecting"; attempt: number }
  | { type: "reconnected" }
  | {
      type: "session-opened";
      sessionId: string;
      agentMode: AgentMode;
      history?: Event[];
      historyBefore?: number;
      readOnly?: boolean;
      /** Authoritative cumulative usage for the whole session as computed by the
       * server over the full event stream — including chunks that will only
       * lazy-load on scroll. When present it replaces replay accumulation, so the
       * footer total is stable from the first paint instead of growing as the
       * user scrolls up. */
      usageTotal?: UsageInfo;
      filesTouched?: TouchedFile[];
    }
  | {
      type: "history-prepend";
      events: Event[];
      historyBefore?: number;
      historyTruncated: boolean;
      /** When set, drop the update if the user switched away before it landed. */
      sessionId?: string;
    }
  | { type: "event"; event: Event }
  /** Late-joiner seeding: the host's current plugin-UI frame mirror, fetched
   * once per session open (and per reconnect) because frames never persist
   * into the replayable transcript. */
  | {
      type: "plugin-ui-state";
      frames: Array<{
        plugin: string;
        panelId: string;
        frame: import("@codepilot/contracts/pluginUi.js").PluginUiFrame;
      }>;
    }
  /** Batched wire events from the coalescer: one commit for a frame's worth
   * of streaming traffic instead of one per token. Order is preserved —
   * events apply in sequence exactly as they arrived. */
  | { type: "events"; events: Event[] }
  | { type: "sending" }
  | { type: "permission"; req: PendingPermission }
  | { type: "permission-resolved"; requestId?: string }
  | { type: "question"; req: PendingQuestion }
  | { type: "question-resolved"; requestId?: string }
  | { type: "sessions"; sessions: AppState["sessions"] }
  | { type: "waiting"; waiting: AppState["waiting"] }
  | { type: "notice"; text?: string }
  | { type: "pending-steer"; text: string }
  | { type: "agent-mode"; mode: AgentMode }
  | { type: "endpoint"; model: string; providerId?: string }
  | { type: "set-cwd"; cwd: string }
  | { type: "session-closed" };

export function initialState(cwd = "", agentMode: AgentMode = "agent"): AppState {
  return {
    connection: "disconnected",
    cwd,
    agentMode,
    status: "idle",
    rows: [],
    plan: [],
    usage: { input: 0, output: 0 },
    sessions: [],
    waiting: {},
  };
}

type SessionOpenedAction = Extract<Action, { type: "session-opened" }>;
type HistoryPrependAction = Extract<Action, { type: "history-prepend" }>;

function openSession(state: AppState, action: SessionOpenedAction): AppState {
  const base: AppState = {
    ...state,
    sessionId: action.sessionId,
    agentMode: action.agentMode,
    status: "idle",
    activity: undefined,
    backgroundCompaction: undefined,
    turnBudget: undefined,
    rows: [],
    rowsRevision: (state.sessionId === action.sessionId ? (state.rowsRevision ?? 0) : 0) + 1,
    plan: [],
    usage: { input: 0, output: 0 },
    usageAuthoritative: undefined,
    subagents: undefined,
    // Per-session state lives in the single global AppState (not keyed by
    // sessionId), so switching/resuming must clear it here or session A's
    // queued follow-ups / last-request leak into session B's composer.
    // Genuine follow-ups arrive via the replayed `followup` events below.
    followUps: undefined,
    consumedFollowUpIds: undefined,
    pendingSteers: undefined,
    lastRequest: undefined,
    requestStartedAt: undefined,
    pendingRequest: undefined,
    permission: undefined,
    question: undefined,
    pluginUi: undefined,
    touchedFiles: undefined,
    filesAuthoritative: undefined,
    filesAccumulator: undefined,
    historyBefore: action.historyBefore,
    readOnly: action.readOnly === true,
    notice: undefined,
  };
  // Replay runs the same per-event logic (`applyEvent`) with `replay=true`,
  // folding each event into one private `rows` accumulator in place instead of
  // re-copying the whole growing array — O(N) not O(N²). The accumulator is
  // never shared, so in-place mutation is safe; retry-banner cleanup runs once
  // at the end.
  let replayed = base;
  for (const event of action.history ?? []) {
    replayed = applyEvent(replayed, event, true);
  }
  replayed = { ...replayed, rows: clearTransientRetryRows(replayed.rows) };
  if (action.usageTotal !== undefined) {
    // The server total covers the whole stream — replay only folded the tail
    // slice. Overwrite rather than merge, and mark the total authoritative so
    // lazy prepends (scroll-up chunks) stop adding to it: their usage was
    // already counted here.
    replayed = {
      ...replayed,
      usage: action.usageTotal,
      usageAuthoritative: true,
    };
  }
  if (action.filesTouched !== undefined) {
    // The server ledger already counts every mutation in the stream — including
    // the tail slice the replay just folded. Overwrite whatever replay
    // accumulated rather than merging, exactly like the usage total.
    replayed = {
      ...replayed,
      touchedFiles: action.filesTouched,
      filesAuthoritative: true,
      filesAccumulator: seedTouchedFiles(action.filesTouched, { cwd: state.cwd }),
    };
  }
  return showPrompts(replayed, state.pending, false);
}

function prependHistory(state: AppState, action: HistoryPrependAction): AppState {
  // Fold older events into a fresh prefix, then put them ahead of the
  // already-painted tail without replaying the whole transcript.
  // Usage (and similar accumulators) from the prefix MUST be merged —
  // otherwise the footer totals stay stuck on the resume-tail sum.
  let prefix: AppState = {
    ...state,
    rows: [],
    plan: [],
    usage: { input: 0, output: 0 },
    subagents: undefined,
    followUps: undefined,
    consumedFollowUpIds: undefined,
  };
  for (const event of action.events) {
    prefix = applyEvent(prefix, event, true);
  }
  const consumedFollowUpIds = mergeConsumedFollowUpIds(state.consumedFollowUpIds, prefix.consumedFollowUpIds);
  // The resume tail may start after the latest plan event. Older pages
  // carry that plan on their rows; without copying it, the progress panel
  // stays on "Thinking…" while the transcript already shows the marker.
  const plan = state.plan.length > 0 ? state.plan : prefix.plan;
  return {
    ...state,
    plan,
    ...(consumedFollowUpIds ? { consumedFollowUpIds } : {}),
    rows: mergeSplitToolRows(clearTransientRetryRows(prefix.rows), state.rows),
    rowsRevision: (state.rowsRevision ?? 0) + 1,
    usage: state.usageAuthoritative ? state.usage : addUsageInfo(prefix.usage, state.usage),
    historyBefore: action.historyTruncated ? action.historyBefore : undefined,
  };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "connecting":
      return {
        ...state,
        connection: "connecting",
        connectionError: undefined,
        reconnectAttempt: undefined,
      };
    case "connected":
      return {
        ...state,
        connection: "connected",
        connectionError: undefined,
        reconnectAttempt: undefined,
        cwd: action.cwd,
      };
    case "disconnected":
      return {
        ...state,
        connection: "disconnected",
        connectionError: action.error,
        // Keep rows: a dropped socket should not erase the transcript the
        // user is reading. `session/resume` refills it on reconnect.
        status: "idle",
        permission: undefined,
        question: undefined,
        pending: undefined,
      };
    case "reconnecting":
      return {
        ...state,
        connection: "connecting",
        reconnectAttempt: action.attempt,
      };
    case "reconnected":
      return {
        ...state,
        connection: "connected",
        reconnectAttempt: undefined,
        connectionError: undefined,
      };
    case "session-opened":
      return openSession(state, action);
    case "history-prepend":
      if (action.sessionId !== undefined && action.sessionId !== state.sessionId) return state;
      return prependHistory(state, action);
    // The prompt is not added here: `agent.ts` appends the user message as an
    // `event` like everything else, so an optimistic row would double it.
    case "sending":
      return { ...state, status: "thinking", notice: undefined };
    case "permission": {
      const q = pendingOf(state);
      const permissions = [...q.permissions.filter((p) => p.requestId !== action.req.requestId), action.req];
      return showPrompts(state, { ...q, permissions });
    }
    case "permission-resolved": {
      const id = action.requestId ?? state.permission?.requestId;
      const q = pendingOf(state);
      return showPrompts(state, {
        ...q,
        permissions: q.permissions.filter((p) => p.requestId !== id),
      });
    }
    case "question": {
      const q = pendingOf(state);
      const questions = [...q.questions.filter((x) => x.requestId !== action.req.requestId), action.req];
      return showPrompts(state, { ...q, questions });
    }
    case "question-resolved": {
      const id = action.requestId ?? state.question?.requestId;
      const q = pendingOf(state);
      return showPrompts(state, {
        ...q,
        questions: q.questions.filter((x) => x.requestId !== id),
      });
    }
    case "sessions":
      return { ...state, sessions: action.sessions };
    case "waiting":
      return { ...state, waiting: action.waiting };
    case "notice":
      return { ...state, notice: action.text };
    case "pending-steer": {
      const text = action.text.trim();
      if (!text) return state;
      return {
        ...state,
        pendingSteers: [...(state.pendingSteers ?? []), text],
      };
    }
    case "agent-mode":
      return { ...state, agentMode: action.mode };
    case "endpoint":
      return {
        ...state,
        model: action.model,
        providerId: action.providerId ?? state.providerId,
      };
    case "set-cwd":
      return { ...state, cwd: action.cwd };
    case "session-closed": {
      // Drop prompts that belonged to the session we just left; keep any
      // parked prompts from other sessions for when the user returns.
      const closedId = state.sessionId;
      const pending = state.pending
        ? {
            permissions: state.pending.permissions.filter((p) => p.sessionId !== closedId),
            questions: state.pending.questions.filter((x) => x.sessionId !== closedId),
          }
        : undefined;
      return {
        ...state,
        sessionId: undefined,
        model: undefined,
        providerId: undefined,
        status: "idle",
        rows: [],
        rowsRevision: (state.rowsRevision ?? 0) + 1,
        plan: [],
        usage: { input: 0, output: 0 },
        activity: undefined,
        backgroundCompaction: undefined,
        turnBudget: undefined,
        subagents: undefined,
        followUps: undefined,
        consumedFollowUpIds: undefined,
        pendingSteers: undefined,
        lastRequest: undefined,
        requestStartedAt: undefined,
        pendingRequest: undefined,
        permission: undefined,
        question: undefined,
        pluginUi: undefined,
        historyBefore: undefined,
        pending,
      };
    }
    case "plugin-ui-state": {
      const pluginUi: NonNullable<AppState["pluginUi"]> = {};
      for (const { plugin, panelId, frame } of action.frames) {
        pluginUi[`${plugin}/${panelId}`] = { plugin, panelId, frame };
      }
      return { ...state, pluginUi };
    }
    case "event":
      return withLiveFileMutations(applyEvent(state, action.event), [action.event]);
    case "events": {
      let next = state;
      for (const event of action.events) next = applyEvent(next, event);
      return withLiveFileMutations(next, action.events);
    }
  }
}

/** Fold live mutation events into the authoritative touched-files ledger.
 * Only runs when the server seeded the ledger — without it the consumers
 * fall back to rows-derived computation, which already covers live rows.
 * Accumulation is optimistic (counted at tool_call, before the result):
 * write failures are rare and the display stats are advisory; the seeded
 * baseline itself is error-exact. */
function withLiveFileMutations(state: AppState, events: readonly Event[]): AppState {
  if (!state.filesAuthoritative || state.filesAccumulator === undefined) return state;
  let changed = false;
  let ordinal = 0;
  for (const e of events) {
    ordinal += 1;
    const mutations: TouchedFileMutation[] = mutationsFromEvent(e, ordinal);
    if (mutations.length > 0) {
      accumulateTouchedFiles(state.filesAccumulator, mutations, { cwd: state.cwd });
      changed = true;
    }
    if (e.type === "workspace_files") {
      applyWorkspaceFiles(state.filesAccumulator, e.files, ordinal, { cwd: state.cwd });
      changed = true;
    }
  }
  if (!changed) return state;
  return { ...state, touchedFiles: touchedFilesSorted(state.filesAccumulator) };
}

export { addUsageInfo as addUsage, isTransientRateLimitMessage };
