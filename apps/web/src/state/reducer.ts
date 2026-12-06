// Transcript state machine: protocol events in, rows out.
//
// Kept as a pure reducer (no React, no client) so the interesting behaviour —
// delta accumulation, tool pairing, status transitions, usage totals — is
// testable without a browser. `App.tsx` is a thin `useReducer` over this.

import type { AgentMode, Event, FollowUpItem, PlanStep, UsageInfo } from "@codepilot/core";
import { fileChangeFromToolCall, isFileMutation } from "./diff.js";
import { messageReasoning, messageText, type Row } from "./rows.js";
import type { PendingPermission, PendingQuestion } from "../protocol/client.js";
import { t } from "../i18n.js";

export type UiStatus = "idle" | "thinking" | "waiting_permission" | "waiting_question" | "compacting";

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
  plan: PlanStep[];
  usage: UsageInfo;
  permission?: PendingPermission;
  question?: PendingQuestion;
 /** Banner text for transient notices (mode switches, forks, errors). */
  notice?: string;
 /** Timing of the most recent LLM request (from the core `request` event),
 * surfaced so the UI can show how long the last turn took. */
  lastRequest?: { durationMs: number; ttftMs?: number; inputTokens?: number; outputTokens?: number };
 /** Start of the in-flight provider request — the `since` of the last
  * `activity` phase "model" notice. Live TTFT anchors HERE (this request),
  * not at the turn's user prompt. */
  requestStartedAt?: number;
 /** Timing of the last finished request, held until the assistant message it
  * belongs to lands; then moved onto that row so it survives replay. */
  pendingRequest?: { ttftMs?: number; durationMs?: number };
 /** What the running turn is waiting on right now (model vs tools). */
  activity?: Activity;
 /** Latest per-turn budget snapshot (from `turn_budget`). `windDownAt`/
  * `maxTurns` are null when unlimited; `warning` marks an imminent wind-down.
  * Cleared when a prompt settles. */
  turnBudget?: { turn: number; windDownAt: number | null; maxTurns: number | null; stalledTurns: number; warning?: boolean };
 /** Sub-agents spawned by `task` calls, keyed by the parent tool call id. */
  subagents?: Record<string, SubagentRun[]>;
 /** Every unanswered prompt, across sessions, oldest first. `permission`
 * and `question` are the head of the queue for the session on screen —
 * parallel tool calls raise several at once, and other sessions' prompts
 * wait here until the user switches back to them. */
  pending?: PendingPrompts;
  sessions: { id: string; title: string; updatedAt: number; cwd: string; liveWriterPid?: number }[];
 /** Follow-up prompts waiting while the current run is busy. */
  followUps?: FollowUpItem[];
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

export interface Activity {
  phase: "model" | "tools";
  since: number;
  tools?: string[];
}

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
    }
  | {
      type: "history-prepend";
      events: Event[];
      historyBefore?: number;
      historyTruncated: boolean;
    }
  | { type: "event"; event: Event }
  | { type: "sending" }
  | { type: "permission"; req: PendingPermission }
  | { type: "permission-resolved"; requestId?: string }
  | { type: "question"; req: PendingQuestion }
  | { type: "question-resolved"; requestId?: string }
  | { type: "sessions"; sessions: AppState["sessions"] }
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
  };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "connecting":
      return { ...state, connection: "connecting", connectionError: undefined, reconnectAttempt: undefined };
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
      return { ...state, connection: "connecting", reconnectAttempt: action.attempt };
    case "reconnected":
      return { ...state, connection: "connected", reconnectAttempt: undefined, connectionError: undefined };
    case "session-opened": {
      const base: AppState = {
        ...state,
        sessionId: action.sessionId,
        agentMode: action.agentMode,
        status: "idle",
        activity: undefined,
        turnBudget: undefined,
        rows: [],
        plan: [],
        usage: { input: 0, output: 0 },
        subagents: undefined,
        // Per-session state lives in the single global AppState (not keyed by
        // sessionId), so switching/resuming must clear it here or session A's
        // queued follow-ups / last-request leak into session B's composer.
        // Genuine follow-ups arrive via the replayed `followup` events below.
        followUps: undefined,
        pendingSteers: undefined,
        lastRequest: undefined,
        requestStartedAt: undefined,
        pendingRequest: undefined,
        permission: undefined,
        question: undefined,
        historyBefore: action.historyBefore,
        readOnly: action.readOnly === true,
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
      return showPrompts(replayed, state.pending, false);
    }
    case "history-prepend": {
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
      };
      for (const event of action.events) {
        prefix = applyEvent(prefix, event, true);
      }
      return {
        ...state,
        rows: [...clearTransientRetryRows(prefix.rows), ...state.rows],
        usage: addUsage(prefix.usage, state.usage),
        historyBefore: action.historyTruncated ? action.historyBefore : undefined,
      };
    }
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
      return showPrompts(state, { ...q, permissions: q.permissions.filter((p) => p.requestId !== id) });
    }
    case "question": {
      const q = pendingOf(state);
      const questions = [...q.questions.filter((x) => x.requestId !== action.req.requestId), action.req];
      return showPrompts(state, { ...q, questions });
    }
    case "question-resolved": {
      const id = action.requestId ?? state.question?.requestId;
      const q = pendingOf(state);
      return showPrompts(state, { ...q, questions: q.questions.filter((x) => x.requestId !== id) });
    }
    case "sessions":
      return { ...state, sessions: action.sessions };
    case "notice":
      return { ...state, notice: action.text };
    case "pending-steer": {
      const text = action.text.trim();
      if (!text) return state;
      return { ...state, pendingSteers: [...(state.pendingSteers ?? []), text] };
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
        plan: [],
        usage: { input: 0, output: 0 },
        activity: undefined,
        turnBudget: undefined,
        subagents: undefined,
        followUps: undefined,
        pendingSteers: undefined,
        lastRequest: undefined,
        requestStartedAt: undefined,
        pendingRequest: undefined,
        permission: undefined,
        question: undefined,
        historyBefore: undefined,
        pending,
      };
    }
    case "event":
      return applyEvent(state, action.event);
  }
}

interface PendingPrompts {
  permissions: PendingPermission[];
  questions: PendingQuestion[];
}

function pendingOf(state: AppState): PendingPrompts {
  return state.pending ?? { permissions: [], questions: [] };
}

/** Point `permission` / `question` at the oldest prompt of the session on
 * screen and derive the waiting status from them. `live` is false while a
 * session is being opened: its status then comes from the replayed history.
 * With no session open, never surface a parked prompt (switching workspace
 * mid-run must not pop the previous session's approval dialog). */
function showPrompts(state: AppState, pending: PendingPrompts | undefined, live = true): AppState {
  const q = pending ?? { permissions: [], questions: [] };
  const mine = (sessionId: string): boolean =>
    Boolean(state.sessionId) && sessionId === state.sessionId;
  const permission = q.permissions.find((p) => mine(p.sessionId));
  const question = q.questions.find((x) => mine(x.sessionId));
  const waiting = state.status === "waiting_permission" || state.status === "waiting_question";
  const status = permission
    ? "waiting_permission"
    : question
      ? "waiting_question"
      : live && waiting
        ? "thinking"
        : state.status;
  return { ...state, pending: q, permission, question, status };
}

function applySubagent(state: AppState, e: Extract<Event, { type: "subagent" }>): AppState {
  const runs = [...(state.subagents?.[e.parentToolCallId] ?? [])];
  let i = runs.findIndex((r) => r.index === e.index);
  if (i < 0) {
    runs.push({
      index: e.index,
      objective: e.objective,
      state: "running",
      runSeq: e.runSeq,
      sessionId: e.sessionId,
      background: e.background,
      view: initialState(state.cwd),
    });
    runs.sort((a, b) => a.index - b.index);
    i = runs.findIndex((r) => r.index === e.index);
  }
  const run = runs[i]!;
  runs[i] = {
    ...run,
    runSeq: e.runSeq ?? run.runSeq,
    sessionId: e.sessionId ?? run.sessionId,
    background: e.background ?? run.background,
    state: e.state ?? run.state,
    view: e.event ? applyEvent(run.view, e.event) : run.view,
  };
  return { ...state, subagents: { ...state.subagents, [e.parentToolCallId]: runs } };
}

/**
 * Prepare the working `rows` array: live path copies and strips transient
 * retry/429 banners; replay path mutates the private accumulator in place
 * (skipping per-event copy/filter to avoid O(N²) in `session-opened`).
 */
function workingRows(state: AppState, replay: boolean): Row[] {
  return replay ? state.rows : clearTransientRetryRows([...state.rows]);
}

/**
 * Append a transcript row. Live path copies (immutability for the pure
 * reducer); replay path pushes into the private accumulator in place so a
 * full history fold stays O(N) instead of O(N²).
 */
function appendRow(rows: Row[], row: Row, replay: boolean): Row[] {
  if (replay) {
    rows.push(row);
    return rows;
  }
  return [...rows, row];
}

function applyEvent(state: AppState, e: Event, replay = false): AppState {
 // Prefer the event's own timestamp (persisted by the agent loop) so a
 // replayed session shows original times, not the replay moment. Falls back
 // to now for events without one (status/usage/etc.).
  const at = (e as { ts?: number }).ts ?? Date.now();
  switch (e.type) {
    case "message_delta": {
      if (e.delta.type === "reasoning") {
        // Stream resumed after a transport retry — drop the transient retry
        // banner (e.g. HTTP 429) so it does not linger in the transcript.
        const rows = workingRows(state, replay);
        const idx = findStreamingMessage(rows, e.messageId);
        if (idx >= 0) {
          const row = rows[idx] as Extract<Row, { kind: "message" }>;
          rows[idx] = {
            ...row,
            msg: {
              ...row.msg,
              reasoning: (row.msg.reasoning ?? "") + e.delta.text,
              firstTokenAt: row.msg.firstTokenAt ?? at,
              requestStartedAt: row.msg.requestStartedAt ?? state.requestStartedAt,
            },
          };
        } else {
          rows.push({
            kind: "message",
            at,
            msg: {
              id: e.messageId,
              role: "assistant",
              text: "",
              reasoning: e.delta.text,
              streaming: true,
              firstTokenAt: at,
              requestStartedAt: state.requestStartedAt,
            },
          });
        }
        return { ...state, rows, status: "thinking" };
      }
      if (e.delta.type !== "text") return state; // tool-input JSON is internal
      const rows = workingRows(state, replay);
      const idx = findStreamingMessage(rows, e.messageId);
      if (idx >= 0) {
        const row = rows[idx] as Extract<Row, { kind: "message" }>;
        rows[idx] = {
          ...row,
          msg: {
            ...row.msg,
            text: row.msg.text + e.delta.text,
            firstTokenAt: row.msg.firstTokenAt ?? at,
            requestStartedAt: row.msg.requestStartedAt ?? state.requestStartedAt,
          },
        };
      } else {
        rows.push({
          kind: "message",
          at,
          msg: {
            id: e.messageId,
            role: "assistant",
            text: e.delta.text,
            streaming: true,
            firstTokenAt: at,
            requestStartedAt: state.requestStartedAt,
          },
        });
      }
      return { ...state, rows, status: "thinking" };
    }

    case "message": {
      const text = messageText(e);
      const reasoning = messageReasoning(e);
      const rows = workingRows(state, replay);
      const idx = findStreamingMessage(rows, e.id);
      if (idx >= 0) {
        const row = rows[idx] as Extract<Row, { kind: "message" }>;
        rows[idx] = {
          ...row,
 // The terminal event carries the authoritative text; deltas may have
 // been dropped (reconnect mid-stream), so we replace rather than keep
 // whatever accumulated — unless it is empty (tool-only message).
          msg: {
            ...row.msg,
            text: text || row.msg.text,
            reasoning: reasoning || row.msg.reasoning,
            model: e.model ?? row.msg.model,
            streaming: false,
            ...(e.role === "assistant" && state.pendingRequest
              ? { requestTiming: state.pendingRequest }
              : {}),
          },
        };
      } else if (text !== "" || reasoning !== "" || e.images?.length || e.files?.length) {
        rows.push({
          kind: "message",
          at,
          msg: {
            id: e.id,
            role: e.role,
            text,
            ...(reasoning ? { reasoning } : {}),
            images: e.images,
            files: e.files,
            model: e.model,
            ...(e.steer ? { steer: true } : {}),
            streaming: false,
            ...(e.role === "assistant" && state.pendingRequest
              ? { requestTiming: state.pendingRequest }
              : {}),
          },
        });
      }
      // Applied corrections clear the matching pending chip (FIFO by text)
      // and drop the "will apply after current step" notice.
      let pendingSteers = state.pendingSteers;
      let notice = state.notice;
      if (e.role === "user" && e.steer) {
        if (pendingSteers && pendingSteers.length > 0) {
          const idx = pendingSteers.findIndex((t) => t === text);
          if (idx >= 0) {
            pendingSteers = [...pendingSteers.slice(0, idx), ...pendingSteers.slice(idx + 1)];
            if (pendingSteers.length === 0) pendingSteers = undefined;
          }
        }
        notice = undefined;
      }
      return {
        ...state,
        rows,
        pendingSteers,
        notice,
        model: e.model ?? state.model,
        // Clear per assistant message, not per row: a tool-only message pushes
        // no row, and its timing must not leak onto the next reply.
        ...(e.role === "assistant" ? { pendingRequest: undefined } : {}),
      };
    }

    case "tool_call": {
      // Silent bookkeeping — keep out of the transcript.
      if (e.name === "memory_write") {
        return { ...state, status: "thinking" };
      }
      const toolRow: Row = {
        kind: "tool",
        at,
        tool: {
          id: e.id,
          name: e.name,
          input: e.input,
          status: "running",
          change: isFileMutation(e.name)
            ? fileChangeFromToolCall(e.name, e.input)
            : null,
          startedAt: at,
        },
      };
      const rows = replay ? state.rows : clearTransientRetryRows(state.rows);
      if (replay) rows.push(toolRow);
      return { ...state, status: "thinking", rows: replay ? rows : [...rows, toolRow] };
    }

    case "tool_result": {
      if (e.name === "memory_write") {
        return state;
      }
      // A parent result means every delegated run is done — the terminal
      // subagent event is emitted await-before-result now, but history written
      // before that fix (and any dropped emit) leaves runs frozen on
      // "running" forever without this guard.
      const runsForCall = state.subagents?.[e.toolCallId];
      const closedSubagents =
        runsForCall?.some((r) => r.state === "running")
          ? {
              ...state.subagents,
              [e.toolCallId]: runsForCall.map((r) =>
                r.state === "running" ? { ...r, state: (e.isError ? "failed" : "ok") as SubagentRun["state"] } : r,
              ),
            }
          : state.subagents;
      const rows = workingRows(state, replay);
      const idx = rows.findIndex(
        (r) => r.kind === "tool" && r.tool.id === e.toolCallId,
      );
      if (idx < 0) {
 // A result with no call in view (resumed mid-turn): show it standalone
 // rather than dropping the only record of what happened.
        rows.push({
          kind: "tool",
          at,
          tool: {
            id: e.toolCallId,
            name: e.name,
            input: undefined,
            status: e.isError ? "error" : "ok",
            result: e.content,
            artifactRef: e.artifactRef,
            images: e.images,
          },
        });
        return { ...state, rows, subagents: closedSubagents };
      }
      const row = rows[idx] as Extract<Row, { kind: "tool" }>;
      rows[idx] = {
        ...row,
        tool: {
          ...row.tool,
          status: e.isError ? "error" : "ok",
          result: e.content,
          artifactRef: e.artifactRef,
          images: e.images,
          // The result supersedes the live preview.
          liveOutput: undefined,
          finishedAt: at,
        },
      };
      return { ...state, rows, subagents: closedSubagents };
    }

    case "attempt":
      return {
        ...state,
        rows: [...workingRows(state, replay), { kind: "attempt", at, attempt: e }],
      };

    case "retry": {
 // The discarded attempt's partial text and its never-started tool calls
 // are dropped; the regenerated turn streams in fresh. Core only sends
 // `discardToolCallIds` for calls that never started (retryGate) — a call
 // that ran is sealed with its real result and its row must stay visible.
 // Without `discardMessageId` (sealed attempt) nothing is dropped.
 // Consecutive retries replace each other so the transcript shows one notice.
      const dropTools = new Set(e.discardToolCallIds ?? []);
      const rows = state.rows.filter((r) => {
        if (r.kind === "message" && e.discardMessageId && r.msg.id === e.discardMessageId) return false;
        if (r.kind === "tool" && dropTools.has(r.tool.id)) return false;
        return true;
      });
      while (rows.length > 0 && rows[rows.length - 1]!.kind === "retry") rows.pop();
      rows.push({
        kind: "retry",
        at,
        retry: { attempt: e.attempt, maxAttempts: e.maxAttempts, delayMs: e.delayMs, reason: e.reason },
      });
      return { ...state, rows, status: "thinking" };
    }

    case "plan":
      return {
        ...state,
        plan: e.steps,
        rows: appendRow(state.rows, { kind: "plan", at, steps: e.steps }, replay),
      };

    case "usage":
      return {
        ...state,
        usage: addUsage(state.usage, e.usage),
        rows: appendRow(state.rows, { kind: "usage", at, usage: e.usage }, replay),
      };

    case "compaction":
      return {
        ...state,
        rows: appendRow(
          state.rows,
          { kind: "compaction", at, summary: e.summary, foldKind: e.kind },
          replay,
        ),
      };

    case "error": {
      // Mid-backoff rate-limit noise: keep a short toast, don't sticky-append
      // a red/amber error card that outlives the successful retry.
      if (e.recoverable && isTransientRateLimitMessage(e.message)) {
        return {
          ...state,
          status: state.status === "idle" ? "thinking" : state.status,
          notice: t("Connection hiccup, retrying"),
        };
      }
      return {
        ...state,
        status: e.recoverable ? state.status : "idle",
        rows: appendRow(
          state.rows,
          { kind: "error", at, message: e.message, recoverable: e.recoverable },
          replay,
        ),
      };
    }

    case "activity": {
      const tools = e.tools?.filter((n) => n !== "memory_write");
      return {
        ...state,
        activity: {
          phase: e.phase,
          since: e.since,
          tools: tools && tools.length > 0 ? tools : undefined,
        },
        // A "model" phase starts a provider request: every delta that follows
        // belongs to THIS request, so TTFT is measured from here.
        ...(e.phase === "model" ? { requestStartedAt: e.since } : {}),
      };
    }

    case "turn_budget":
      return {
        ...state,
        turnBudget: {
          turn: e.turn,
          windDownAt: e.windDownAt,
          maxTurns: e.maxTurns,
          stalledTurns: e.stalledTurns,
          ...(e.warning ? { warning: true } : {}),
        },
      };

    case "provider_failover":
      // Observational: the chain switched to a backup provider before any
      // content was produced. Surface it as a transient notice (no sticky row).
      return {
        ...state,
        notice: `${t("Switched provider")}: ${e.from} → ${e.to} (${e.failureKind})`,
      };

    case "stop_continue": {
      const short =
        e.reason.length > 160 ? `${e.reason.slice(0, 157)}…` : e.reason;
      return {
        ...state,
        notice: `${t("Verifying… continuing")} (${e.count}/${e.cap}): ${short}`,
        status: "thinking",
      };
    }

    case "followup":
      return { ...state, followUps: e.items };

    case "status": {
      const rows =
        e.status === "idle"
          ? state.rows.filter((r) => r.kind !== "retry")
          : state.rows;
      return {
        ...state,
        rows,
        activity: e.status === "idle" ? undefined : state.activity,
        turnBudget: e.status === "idle" ? undefined : state.turnBudget,
        status:
          e.status === "idle"
            ? "idle"
            : e.status === "compacting"
              ? "compacting"
              : e.status === "waiting_permission"
                ? "waiting_permission"
                : // "running": don't clobber a dialog that is already up.
                  state.status === "waiting_permission" ||
                    state.status === "waiting_question"
                  ? state.status
                  : "thinking",
      };
    }

    case "mode":
      return {
        ...state,
        agentMode: e.mode,
        notice: `mode → ${e.mode}`,
        rows: appendRow(state.rows, { kind: "mode", at, mode: e.mode }, replay),
      };

    case "model":
      // Update chip state only — no toast. New-session default model events
      // used to cover the composer for the toast duration; the ModelPicker
      // already shows the active model.
      return {
        ...state,
        model: e.model,
        providerId: e.providerId ?? state.providerId,
      };

    case "mode_request":
      // Already user-approved (plan done / suggest_mode PermissionCard). The
      // session applies the switch and emits `mode` → "mode → …"; toasting
      // "agent asked for …" here is redundant and misleading.
      return state;

    case "goal_request":
      return {
        ...state,
        notice: `goal loop requested: ${e.objective}`,
      };

    case "goal_progress": {
      const cap = e.maxRounds ? `/${e.maxRounds}` : "";
      const tail =
        e.status === "running"
          ? "running…"
          : e.status === "completed"
            ? `completed${e.reason ? ` — ${e.reason}` : ""}`
            : e.status === "blocked"
              ? `blocked${e.blockedReason ? ` — ${e.blockedReason}` : ""}`
              : `round limit${e.reason ? ` — ${e.reason}` : ""}`;
      return {
        ...state,
        notice: `goal · round ${e.round}${cap} · ${tail}`,
      };
    }

    case "bash_output": {
 // Live output from a running foreground bash call — wholesale-replace
 // semantics; rows already finished ignore late previews (the result
 // superseded them). Silent no-op when the call is out of view.
      const rows = state.rows.slice();
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (r.kind === "tool" && r.tool.id === e.toolCallId) {
          if (r.tool.status !== "running") return state;
          rows[i] = {
            ...r,
            tool: { ...r.tool, liveOutput: { tail: e.tail, truncated: e.truncated } },
          };
          return { ...state, rows };
        }
      }
      return state;
    }

    case "edit_delta": {
      if (e.total <= 1) return state;
      const name = e.path.split("/").pop() ?? e.path;
      return {
        ...state,
        notice: `editing ${name} · ${e.index + 1}/${e.total}`,
      };
    }

    case "team_message":
      return {
        ...state,
        rows: appendRow(
          state.rows,
          {
            kind: "team",
            at: e.timestamp,
            team: {
              from: e.from,
              to: e.to,
              text: e.content,
              kind: e.kind ?? "msg",
              at: e.timestamp,
            },
          },
          replay,
        ),
      };

    case "subagent":
      return applySubagent(state, e);

    case "request":
 // Per-request timing metadata. Not a transcript row — just record the
 // latest timing for optional display. Never mutates rows.
      return {
        ...state,
        lastRequest: {
          durationMs: e.durationMs,
          ttftMs: e.ttftMs,
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
        },
        // Hold the authoritative timing until the assistant message this
        // request produced lands; the row then owns it (survives replay).
        pendingRequest: { ttftMs: e.ttftMs, durationMs: e.durationMs },
      };

    case "interrupted_run": {
 // A prior run for this session was interrupted (crash / daemon kill) and
 // has been sealed to a clean idle. Advisory only — surface a notice so the
 // user knows they can continue; the transcript already carries the sealed
 // tool results.
      const names = [...new Set([
        ...(e.sealedTools ?? []).map((tool) => tool.name),
        ...(e.sealedNestedInvocations ?? []).map((row) => row.name),
      ])].slice(0, 3);
      const suffix = names.length > 0
        ? `: ${names.join(", ")}${(e.sealedTools?.length ?? 0) + (e.sealedNestedInvocations?.length ?? 0) > 3 ? ", …" : ""}`
        : "";
      const sealed =
        e.sealedToolCalls > 0
          ? ` (sealed ${e.sealedToolCalls} interrupted tool call${e.sealedToolCalls === 1 ? "" : "s"}${suffix})`
          : "";
      return {
        ...state,
        notice: `${t("Previous run was interrupted — you can continue")}${sealed}`,
      };
    }

    case "system_notice": {
 // Durable engine control-plane notice (currently background sub-agent
 // completion). Render as operational evidence, not as user/assistant text.
      if (state.rows.some((r) => r.kind === "system_notice" && r.id === e.id)) return state;
      return {
        ...state,
        rows: [
          ...state.rows,
          {
            kind: "system_notice",
            id: e.id,
            noticeKind: e.kind,
            text: e.text,
            at: e.ts ?? Date.now(),
          },
        ],
        notice: e.kind === "background_subagent_completion"
          ? t("Background sub-agent updated")
          : t("System notice"),
      };
    }

    case "content_replacement":
 // A large payload (tool output / image) was moved to the artifact store,
 // leaving a head+tail stub inline. Durable audit record for fork/GC; the
 // model never sees it and the user has nothing to act on, so render it
 // quietly — the owning tool_result row already shows the stub + ref.
      return state;

    default:
 // Unknown / future event types must never corrupt the store. Returning
 // the state unchanged keeps the reducer total — a missing case used to
 // return undefined, which then crashed the next event at `state.rows`.
      return state;
  }
}

/** Index of the row holding this streaming message, or -1. */
function findStreamingMessage(rows: Row[], id: string): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r && r.kind === "message" && r.msg.id === id) return i;
  }
  return -1;
}

/**
 * Drop retry banners and recoverable rate-limit errors once the turn resumes or
 * finishes. Must strip from anywhere in the list, not just the suffix.
 */
function clearTransientRetryRows(rows: Row[]): Row[] {
  const next = rows.filter((r) => {
    if (r.kind === "retry") return false;
    if (
      r.kind === "error" &&
      r.recoverable &&
      isTransientRateLimitMessage(r.message)
    ) {
      return false;
    }
    return true;
  });
  return next.length === rows.length ? rows : next;
}

/** True for rate-limit / 429 style messages that are expected during backoff. */
export function isTransientRateLimitMessage(message: string): boolean {
  return (
    /\b429\b|rate.?limit|too many requests|sustaining heavy rate-limiting|overloaded|\b529\b|tokens?\s*limit|访问限制|tpm|quota.?exceed/i.test(
      message,
    )
  );
}

export function addUsage(a: UsageInfo, b: UsageInfo): UsageInfo {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: sumOptional(a.cacheRead, b.cacheRead),
    cacheWrite: sumOptional(a.cacheWrite, b.cacheWrite),
    costUSD: sumOptional(a.costUSD, b.costUSD),
  };
}

function sumOptional(a?: number, b?: number): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}