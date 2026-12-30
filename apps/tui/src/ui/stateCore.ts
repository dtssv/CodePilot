/**
 * TUI state types, initial state, and pure exported helpers. Split from
 * ui/state.ts.
 */

import {
  type AgentMode,
  type ContentBlock,
  type Event,
  type FollowUpItem,
  type PermissionMode,
  type PermissionProfile,
  type PlanStep,
  type QuestionRequest,
  type ReasoningEffort,
  type UsageInfo,
} from "@codepilot/core";
import {
  type ActivitySnapshot,
  addUsageInfo,
  isTransientRateLimitMessage,
  type MessageSkeleton,
  type TerminalPlainTranscriptRow,
  type TurnBudgetSnapshot,
} from "@codepilot/ui-kit";
import { t } from "../i18n.js";
import { type ToolCategory, toolTarget } from "./theme.js";

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

/** Per-message render state. */
export interface MessageRow extends MessageSkeleton {
  /** Final content blocks if the full `message` event has arrived. */
  blocks?: ContentBlock[];
}

/** A tool invocation row (call + result). */
export interface ToolRow {
  id: string;
  name: string;
  /** Brief, formatted summary of the input. */
  inputSummary: string;
  category: ToolCategory;
  /** Path, command, pattern… shown next to the step verb. */
  target: string;
  /** Lines added/removed, for edits and writes. */
  added?: number;
  removed?: number;
  startedAt?: number;
  finishedAt?: number;
  /** Full result text (may be large — UI can collapse). */
  resultText?: string;
  resultIsError?: boolean;
  artifactRef?: string;
  /** Permission adjudication wire fact. Terminal rendering does not annotate it yet. */
  permission?: {
    decision: "allow" | "deny";
    source: string;
    scope: string;
    reason?: string;
  };
  /** "streaming" is the pre-seal generation phase: input still arriving,
   * nothing executed. It becomes "running" when the call seals. */
  status: "streaming" | "running" | "ok" | "error";
  /** Live output preview streamed by `bash_output` events while the tool runs
   * (foreground bash only). Replaced wholesale per emission; cleared when the
   * authoritative tool_result lands. */
  liveOutput?: { tail: string; truncated: boolean };
  /** Pre-seal input preview plus parse machinery; dropped at the seal. */
  inputStream?: import("@codepilot/ui-kit").ToolInputStreamState;
  /** Raw tool input, for the detail viewer. */
  input?: unknown;
  /** Sub-agents dispatched by this call (task / spawn_agent), by fan-out index. */
  subagents?: SubagentRun[];
}

/** One sub-agent run nested under the tool call that dispatched it. */
export interface SubagentRun {
  index: number;
  objective: string;
  sessionId?: string;
  runSeq?: number;
  background?: boolean;
  state: "running" | "ok" | "failed" | "interrupted";
  steps: ToolRow[];
  /** Latest assistant text from the sub-agent (its conclusion once finished). */
  text: string;
  startedAt?: number;
  finishedAt?: number;
}

/** UI status derived from core status events + our own knowledge. */
export type UiStatus = "idle" | "thinking" | "executing" | "compacting" | "waiting_permission" | "waiting_question";

/** A pending permission request the user must resolve. */
export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: unknown;
  reason: string;
  /** Live-disk before/after preview for write/edit/apply_patch. */
  preview?: string;
  /** Domain-gated network call (web_fetch / web_search): option 2 allows this
   * host for the session, option 3 also saves `rule` to the project config. */
  networkDomain?: {
    host: string;
    hosts: string[];
    kind: "fetch" | "search" | "bash";
    rule: string;
  };
  /** Out-of-sandbox write: the always buttons mean "grant this folder". */
  sandboxExpand?: { path: string };
  /** Jail-drop escalation: always means a session-scoped unsandboxed rule. */
  sandboxEscalation?: true;
  /** Concrete fence an escalation retry widens. */
  sandboxEscalationScope?: import("@codepilot/core").SandboxEscalationScope;
  /** Server-computed always-grant shape: exactly the rules it records, or
   * absent when no grant can settle this ask — buttons hidden, not no-op. */
  alwaysProposal?: {
    rules: string[];
    exact?: boolean;
    triggers?: string[];
    why?: string;
  };
  /** Decision-time shared permission/sandbox explanation. */
  profile?: PermissionProfile;
  /** Server-computed deciding cause (rule/floor/boundary + rule scope) —
   * the approval card's "why triggered" answer, rendered through the shared
   * ui-kit explanation line. */
  provenance?: import("@codepilot/core").PolicyProvenance;
  pluginName?: string;
}

export interface TuiState {
  sessionId: string | undefined;
  cwd: string;
  model: string | undefined;
  /** Named provider preset id when known. */
  providerId?: string;
  /** Thinking intensity in force for the current model (`undefined` = provider
   * default, i.e. the picker's "off" tier). */
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  /** Collaboration mode (which tools the model can call). */
  agentMode: AgentMode;
  status: UiStatus;
  /** Rendered in order. May be a message, tool row, plan row, or system note. */
  rows: Row[];
  /** The most recent plan (from a `plan` event). */
  plan: PlanStep[] | undefined;
  /** Cumulative token usage + cost. */
  usage: UsageInfo;
  /** Input box value (controlled by InputBox). */
  input: string;
  /** Pending permission request, if any. */
  permission: PendingPermission | undefined;
  /** Pending structured question request (ask_user_question / plan_done). */
  question: QuestionRequest | undefined;
  /** Requests raised while another one is on screen (parallel tool calls). */
  queuedPermissions?: PendingPermission[];
  queuedQuestions?: QuestionRequest[];
  /** Follow-up prompts queued server-side while a run is busy. Mirrored from
   * `followup` events (the event carries the full current queue each time). */
  followUps: FollowUpItem[];
  /** True while a prompt is in flight (between prompt and the next status:idle). */
  busy: boolean;
  /** Last system message, used for ephemeral notices. */
  notice: string | undefined;
  /** Session list (populated by /sessions). */
  sessions: { id: string; title: string; updatedAt: number; cwd: string }[];
  /** What the running turn is waiting on right now (model vs tools). */
  activity?: ActivitySnapshot;
  /** Latest per-turn budget snapshot (from `turn_budget`), for the status line.
   * `windDownAt`/`maxTurns` are null when unlimited; `warning` marks an imminent
   * wind-down. Cleared when a prompt settles. */
  turnBudget?: TurnBudgetSnapshot;
  /** Background compaction status from `compaction_diagnostic` events. */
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
}

export type Row =
  | { kind: "user"; id: string; text: string; steer?: boolean }
  | { kind: "assistant"; msg: MessageRow }
  | { kind: "tool"; tool: ToolRow }
  | TerminalPlainTranscriptRow
  | {
      kind: "user-bash";
      bashId?: string;
      running: boolean;
      command: string;
      output: string;
      exitCode: number | null;
      cancelled: boolean;
      truncated: boolean;
      excluded: boolean;
      at: number;
    }
  | {
      kind: "browser-direct";
      command: string;
      output: string;
      ok: boolean;
      at: number;
    };

export type TuiAction =
  | {
      type: "init";
      sessionId: string | undefined;
      cwd: string;
      model: string | undefined;
      permissionMode: TuiState["permissionMode"];
      agentMode: AgentMode;
      reasoningEffort?: ReasoningEffort;
    }
  | { type: "event"; event: Event }
  /** Batched wire events from the coalescer: one commit for a frame's worth
   * of streaming traffic instead of one per token; order preserved. */
  | { type: "events"; events: Event[]; replay?: boolean }
  | { type: "set-input"; value: string }
  | { type: "permission-pending"; req: PendingPermission }
  | { type: "permission-resolve"; requestId?: string }
  | { type: "question-pending"; req: QuestionRequest }
  | { type: "question-resolve"; requestId?: string }
  | { type: "set-status"; status: UiStatus }
  | { type: "set-busy"; busy: boolean }
  | { type: "set-notice"; text: string | undefined }
  | { type: "set-plan"; plan: PlanStep[] }
  | {
      type: "set-model";
      model: string | undefined;
      providerId?: string;
      /** Thinking intensity for the newly selected model; `undefined` = unset. */
      reasoningEffort?: ReasoningEffort;
    }
  | { type: "set-mode"; mode: TuiState["permissionMode"] }
  | { type: "set-agent-mode"; mode: AgentMode }
  | { type: "set-sessions"; sessions: TuiState["sessions"] }
  | { type: "clear" }
  | { type: "exit" };

const emptyUsage: UsageInfo = { input: 0, output: 0 };

export function initialState(opts: {
  sessionId: string | undefined;
  cwd: string;
  model: string | undefined;
  permissionMode: TuiState["permissionMode"];
  agentMode: AgentMode;
  reasoningEffort?: ReasoningEffort;
}): TuiState {
  return {
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    model: opts.model,
    permissionMode: opts.permissionMode,
    agentMode: opts.agentMode,
    reasoningEffort: opts.reasoningEffort,
    status: "idle",
    rows: [],
    plan: undefined,
    usage: { ...emptyUsage },
    input: "",
    permission: undefined,
    question: undefined,
    followUps: [],
    busy: false,
    notice: undefined,
    sessions: [],
  };
}

/** The collaboration-mode cycle for Shift+Tab, mirroring the other clients'
 * mode switch. Advances Agent → Plan → Ask → Agent. */
export const AGENT_MODE_CYCLE: readonly AgentMode[] = ["agent", "plan", "chat"];

/** Next collaboration mode in the Shift+Tab cycle. */
export function nextAgentMode(mode: AgentMode): AgentMode {
  const i = AGENT_MODE_CYCLE.indexOf(mode);
  return AGENT_MODE_CYCLE[(i + 1) % AGENT_MODE_CYCLE.length] ?? "agent";
}

export { addUsageInfo as addUsage };

/** Render a small, single-line summary of a tool input. */
export function summarizeInput(_name: string, input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return truncate(input, 80);
  if (typeof input !== "object") return truncate(String(input), 80);
  // Prefer the human-facing subject (paths / command) over raw field dumps —
  // especially apply_patch, whose only field is a long `patch` body.
  const subject = toolTarget(input);
  if (subject) return truncate(subject, 120);
  // Pick a few well-known fields first, then fall back to all primitives.
  const obj = input as Record<string, unknown>;
  const preferredKeys = ["file_path", "path", "command", "cmd", "pattern", "query", "url", "title", "objective", "content"];
  const parts: string[] = [];
  for (const k of preferredKeys) {
    if (typeof obj[k] === "string" || typeof obj[k] === "number") {
      parts.push(`${k}=${truncate(String(obj[k]), 60)}`);
    }
  }
  if (parts.length === 0) {
    for (const [k, v] of Object.entries(obj)) {
      if (parts.length >= 3) break;
      if (k === "patch") continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        parts.push(`${k}=${truncate(String(v), 40)}`);
      }
    }
  }
  if (parts.length === 0) {
    try {
      return truncate(JSON.stringify(input), 80);
    } catch {
      return t("(unserializable input)");
    }
  }
  return parts.join(" ");
}

/** Stable identity for a row, used as the `<Static>` key once it is printed. */
/**
 * The prompt eligible for cancel-time reclaim, if any. Cancelling a turn
 * before the model produced anything — no assistant text, no tool call, no
 * plan — means the prompt was never really answered, so the user can take it
 * back into the composer and rephrase instead of leaving a dead bubble in
 * the transcript. Steering messages are excluded: they ride an in-flight
 * turn, which by definition already produced the activity they steer.
 */
export function reclaimablePrompt(rows: readonly Row[]): { id: string; text: string } | undefined {
  let lastUser = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === "user" && !r.steer) {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return undefined;
  const produced = rows.slice(lastUser + 1).some((r) => r.kind === "assistant" || r.kind === "tool" || r.kind === "plan");
  if (produced) return undefined;
  const row = rows[lastUser] as Extract<Row, { kind: "user" }>;
  return { id: row.id, text: row.text };
}

/** Whether a batch of wire events leaves the session idle: the LAST status
 * event in the batch decides, because an idle marker followed by more work
 * means the session is busy again. Non-status events carry no information
 * either way. Busy is only ever cleared here — it is set by user actions —
 * so a batch without any status event must report not-idle regardless. */
export function batchEndsIdle(events: readonly Event[]): boolean {
  let idle = false;
  for (const ev of events) {
    if (ev.type === "status") idle = ev.status === "idle";
  }
  return idle;
}

/** Stable base key of a row before duplicate suffixes are applied. */
export function rowKeyBase(r: Row): string {
  return r.kind === "user"
    ? `u:${r.id}`
    : r.kind === "assistant"
      ? `a:${r.msg.id}`
      : r.kind === "tool"
        ? `t:${r.tool.id}`
        : // A goal row is updated in place each round; key it by status so the
          // finished state prints as a new item.
          r.kind === "goal"
          ? `goal:${r.status}`
          : `${r.kind}:${"at" in r ? r.at : 0}`;
}

export function rowKeys(rows: readonly Row[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = rowKeyBase(r);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

/** Whether a row is final (safe to treat as settled while a turn is busy). */
export function isRowSettled(r: Row, index: number, rowCount: number): boolean {
  // The prompt's bubble is re-sent with its final content right after it
  // appears, so hold it back until something follows it.
  if (r.kind === "user" && index === rowCount - 1) return false;
  if (r.kind === "assistant" && r.msg.streaming) return false;
  if (r.kind === "tool" && r.tool.status === "running") return false;
  if (r.kind === "retry") return false;
  if (r.kind === "error" && r.recoverable && isTransientRateLimitMessage(r.message)) return false;
  return true;
}

/**
 * How many leading rows are final and can be printed once into terminal
 * scrollback. Streaming messages, running tools and transient retry banners
 * are still changing, so the prefix stops at the first of them; once the turn
 * is idle everything left is final.
 */
export function settledCount(rows: readonly Row[], busy: boolean): number {
  if (!busy) return rows.length;
  for (let i = 0; i < rows.length; i++) {
    if (!isRowSettled(rows[i]!, i, rows.length)) return i;
  }
  return rows.length;
}
