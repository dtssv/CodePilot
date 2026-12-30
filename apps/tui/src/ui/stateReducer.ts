/**
 * The TUI reducer. Local UI actions remain here; wire-event transcript folding
 * goes through the shared projection engine, with terminal-specific policy and
 * materialization isolated in `transcriptProjection.ts`.
 */

import { type Event, type PlanStep } from "@codepilot/core";
import { projectTranscriptEvent, projectTranscriptIntoState, upsertSubagentRun, type ProjectionNoticeCopy } from "@codepilot/ui-kit";
import { contentText } from "@codepilot/ui-kit";
import { initialState } from "./stateCore.js";
import type { Row, SubagentRun, ToolRow, TuiAction, TuiState } from "./stateCore.js";
import { tuiTranscriptProjection } from "./transcriptProjection.js";

function projectInnerToolSteps(steps: ToolRow[], event: Event): ToolRow[] {
  const rows: Row[] = steps.map((tool) => ({ kind: "tool", tool }));
  const projected = projectTranscriptEvent(rows, event, tuiTranscriptProjection);
  if (!projected.handled) return steps;
  return projected.rows.flatMap((row) => (row.kind === "tool" ? [row.tool] : []));
}

function projectSubagentInner(run: SubagentRun, inner: Event): SubagentRun {
  if (inner.type === "message_delta" && inner.delta.type === "text" && inner.delta.text) {
    return { ...run, text: (run.text ?? "") + inner.delta.text };
  }
  if (inner.type === "message" && inner.role === "assistant") {
    const text = contentText(inner.content).trim();
    return {
      ...run,
      text: text || run.text,
      steps: projectInnerToolSteps(run.steps, inner),
    };
  }
  if (
    inner.type === "tool_call" ||
    inner.type === "tool_result" ||
    inner.type === "bash_output" ||
    inner.type === "permission_decision" ||
    inner.type === "retry"
  ) {
    return { ...run, steps: projectInnerToolSteps(run.steps, inner) };
  }
  return run;
}

/** Fold one `subagent` event into the dispatching tool row. */
function applySubagent(tool: ToolRow, ev: Extract<Event, { type: "subagent" }>): ToolRow {
  const runs = upsertSubagentRun(tool.subagents ?? [], ev, {
    createRun: () => ({
      index: ev.index,
      objective: ev.objective,
      state: "running",
      steps: [],
      text: "",
      startedAt: ev.ts ?? Date.now(),
    }),
    mergeRunMetadata: (run, event) => (event.state && event.state !== "running" ? { ...run, finishedAt: event.ts ?? Date.now() } : run),
    projectInnerEvent: projectSubagentInner,
  });
  return { ...tool, subagents: runs };
}

/** Insert or update the plan row for local UI actions. Wire `plan` events use
 * the shared projection, which applies the same live-row/complete-history rule. */
function upsertPlanRow(rows: readonly Row[], plan: PlanStep[], at: number): Row[] {
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.kind === "plan") {
      idx = i;
      break;
    }
  }
  if (idx >= 0) {
    const row = rows[idx]!;
    const done = row.kind === "plan" && row.plan.length > 0 && row.plan.every((s) => s.status !== "pending" && s.status !== "in_progress");
    if (!done) {
      const next = rows.slice();
      next[idx] = { kind: "plan", plan, at };
      return next;
    }
  }
  return [...rows, { kind: "plan", plan, at }];
}

const tuiNoticeCopy: ProjectionNoticeCopy = {
  providerCapabilityDegraded: "Provider capability degraded",
  switchedProvider: "Switched provider",
  verifyingContinuing: "Verifying… continuing",
  previousRunInterrupted: "Previous run was interrupted — you can continue",
  backgroundSubagentUpdated: "Background sub-agent updated",
  systemNotice: "System notice",
  mode: (mode) => `Collaboration mode: ${mode}`,
  model: (model, providerId) => (providerId ? `Model → ${providerId} · ${model}` : `Model → ${model}`),
  goalPrefix: "Goal",
  editPrefix: "Editing",
  interruptedToolNoun: "tool call",
  stopReasonMax: 120,
};

function applyWireEvent(state: TuiState, ev: Event, replay = false): TuiState {
  if (ev.type === "compaction_diagnostic" && (ev.background === true || ev.state !== undefined || ev.trigger === "precompute")) {
    if (replay) return state;
    return {
      ...state,
      backgroundCompaction: {
        inFlight: ev.state === "started",
        ...(ev.state !== undefined ? { state: ev.state } : {}),
        reason: ev.reason,
        ...(ev.tokensBefore !== undefined ? { tokensBefore: ev.tokensBefore } : {}),
        ...(ev.tokensAfter !== undefined ? { tokensAfter: ev.tokensAfter } : {}),
        ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
        ...(ev.usage !== undefined ? { usage: ev.usage } : {}),
        ...(ev.model !== undefined ? { model: ev.model } : {}),
        at: ev.ts ?? Date.now(),
      },
    };
  }
  if (ev.type === "user_bash_output") {
    // Ephemeral streaming chunk: upsert the live row keyed by execution id.
    // The durable user_bash replaces it on completion — same id.
    const idx = state.rows.findIndex((r) => r.kind === "user-bash" && r.bashId === ev.id);
    if (idx >= 0) {
      const row = state.rows[idx]!;
      if (row.kind !== "user-bash") return state;
      const output = (row.output + ev.delta).slice(-48000);
      const rows = [...state.rows];
      rows[idx] = { ...row, output };
      return { ...state, rows };
    }
    return {
      ...state,
      rows: [
        ...state.rows,
        {
          kind: "user-bash",
          bashId: ev.id,
          running: true,
          command: ev.command,
          output: ev.delta,
          exitCode: null,
          cancelled: false,
          truncated: false,
          excluded: false,
          at: Date.now(),
        },
      ],
    };
  }

  if (ev.type === "browser_direct") {
    return {
      ...state,
      rows: [
        ...state.rows,
        {
          kind: "browser-direct" as const,
          command: ev.command,
          output: ev.output,
          ok: ev.ok,
          at: Date.now(),
        },
      ],
    };
  }

  if (ev.type === "user_bash") {
    const finalRow = {
      kind: "user-bash" as const,
      bashId: ev.id,
      running: false,
      command: ev.command,
      output: ev.output,
      exitCode: ev.exitCode,
      cancelled: ev.cancelled,
      truncated: ev.truncated,
      excluded: ev.excludeFromContext === true,
      at: Date.now(),
    };
    const idx = ev.id === undefined ? -1 : state.rows.findIndex((r) => r.kind === "user-bash" && r.bashId === ev.id);
    if (idx >= 0) {
      const rows = [...state.rows];
      rows[idx] = finalRow;
      return { ...state, rows };
    }
    return { ...state, rows: [...state.rows, finalRow] };
  }

  if (ev.type === "subagent") {
    const at = state.rows.findIndex((r) => r.kind === "tool" && r.tool.id === ev.parentToolCallId);
    let rows = state.rows;
    if (at >= 0) {
      rows = state.rows.slice();
      rows[at] = {
        kind: "tool",
        tool: applySubagent((rows[at] as Extract<Row, { kind: "tool" }>).tool, ev),
      };
    }
    if (ev.event?.type !== "tool_call") return rows === state.rows ? state : { ...state, rows };
    const seq = ev.runSeq ?? ev.index + 1;
    const idShort = ev.sessionId ? ` ${ev.sessionId.slice(-6)}` : "";
    return {
      ...state,
      rows,
      activity: {
        phase: "tools",
        since: state.activity?.since ?? Date.now(),
        tools: [`task #${seq}${idShort} → ${ev.event.name}`],
      },
    };
  }

  const hostProjection = projectTranscriptIntoState(state, ev, tuiTranscriptProjection, tuiNoticeCopy, {
    replay,
  });
  if (!hostProjection) return state;
  const next = hostProjection.state;

  if (ev.type === "status" && ev.status === "running") {
    next.status = state.status === "waiting_permission" ? state.status : "thinking";
  }
  if (ev.type === "tool_result" && next.status !== "idle") {
    next.status = state.busy ? "thinking" : state.status;
  }
  if (ev.type === "permission_decision" && ev.requestId) {
    const requestId = ev.requestId;
    const queued = next.queuedPermissions ?? [];
    if (next.permission?.requestId === requestId) {
      const [following, ...rest] = queued;
      next.permission = following;
      next.queuedPermissions = rest.length > 0 ? rest : undefined;
      if (!following && next.status === "waiting_permission") next.status = "thinking";
    } else if (queued.some((p) => p.requestId === requestId)) {
      const remaining = queued.filter((p) => p.requestId !== requestId);
      next.queuedPermissions = remaining.length > 0 ? remaining : undefined;
    }
  }
  return next;
}

export function reducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "init":
      return {
        ...state,
        sessionId: action.sessionId,
        cwd: action.cwd,
        model: action.model,
        permissionMode: action.permissionMode,
        agentMode: action.agentMode,
        reasoningEffort: action.reasoningEffort,
        backgroundCompaction: undefined,
      };
    case "set-input":
      return { ...state, input: action.value };
    case "set-status":
      return { ...state, status: action.status };
    case "set-busy":
      return { ...state, busy: action.busy };
    case "set-notice":
      return { ...state, notice: action.text };
    case "set-plan":
      return {
        ...state,
        plan: action.plan,
        rows: upsertPlanRow(state.rows, action.plan, Date.now()),
      };
    case "set-model":
      return {
        ...state,
        model: action.model,
        providerId: action.providerId ?? state.providerId,
        reasoningEffort: action.reasoningEffort,
      };
    case "set-mode":
      return { ...state, permissionMode: action.mode };
    case "set-agent-mode":
      return { ...state, agentMode: action.mode };
    case "set-sessions":
      return { ...state, sessions: action.sessions };
    case "permission-pending":
      if (state.permission && state.permission.requestId !== action.req.requestId) {
        const queued = (state.queuedPermissions ?? []).filter((p) => p.requestId !== action.req.requestId);
        return { ...state, queuedPermissions: [...queued, action.req] };
      }
      return { ...state, permission: action.req, status: "waiting_permission" };
    case "permission-resolve": {
      const queued = state.queuedPermissions ?? [];
      if (action.requestId && state.permission?.requestId !== action.requestId) {
        return {
          ...state,
          queuedPermissions: queued.filter((p) => p.requestId !== action.requestId),
        };
      }
      const [next, ...rest] = queued;
      return next
        ? {
            ...state,
            permission: next,
            queuedPermissions: rest,
            status: "waiting_permission",
          }
        : { ...state, permission: undefined, queuedPermissions: undefined };
    }
    case "question-pending":
      if (state.question && state.question.requestId !== action.req.requestId) {
        const queued = (state.queuedQuestions ?? []).filter((q) => q.requestId !== action.req.requestId);
        return { ...state, queuedQuestions: [...queued, action.req] };
      }
      return { ...state, question: action.req, status: "waiting_question" };
    case "question-resolve": {
      const queued = state.queuedQuestions ?? [];
      if (action.requestId && state.question?.requestId !== action.requestId) {
        return {
          ...state,
          queuedQuestions: queued.filter((q) => q.requestId !== action.requestId),
        };
      }
      const [next, ...rest] = queued;
      return next
        ? {
            ...state,
            question: next,
            queuedQuestions: rest,
            status: "waiting_question",
          }
        : { ...state, question: undefined, queuedQuestions: undefined };
    }
    case "clear":
      return { ...initialState(state), input: state.input };
    case "exit":
      return state;
    case "event":
      return applyWireEvent(state, action.event);
    case "events": {
      let next = state;
      const replay = action.replay === true;
      for (const event of action.events) next = applyWireEvent(next, event, replay);
      return next;
    }
    default:
      return state;
  }
}
