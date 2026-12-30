// Derived views over the row list. Pure functions so the presentation rules
// (what collapses into a step group, which files count as deliverables) are
// unit-tested rather than buried in components.

import type { PlanStep } from "@codepilot/core";
import type { MessageRow, Row, ToolRow } from "./rows.js";
import { hasVisibleAssistantContent } from "./stripThinking.js";
import { classifyInterruptedResult } from "./toolResultDisplay.js";

// Tool category/verb labels are shared with the TUI and CLI renderers so the
// three surfaces cannot drift; see toolMeta in @codepilot/protocol.
import { patchTouches, toolCategory } from "@codepilot/protocol/tool-meta";
export {
  CATEGORY_ACTIVE,
  CATEGORY_VERB,
  patchTouches,
  taskFamilyVerb,
  toolActiveVerb,
  toolCategory,
  toolFilePaths,
  toolVerb,
  type PatchTouch,
  type ToolCategory,
} from "@codepilot/protocol/tool-meta";

/** One-line subject: files (with +/− marks for patch ops), command, pattern… */
export function toolTarget(input: unknown, toolName?: string): string {
  if (input === undefined || input === null) return "";
  if (typeof input !== "object") return oneLine(String(input), 160);
  const o = input as Record<string, unknown>;
  // task wait/interrupt: show the session id (no objective on control calls).
  if (toolName === "task" && (o.action === "wait" || o.action === "interrupt") && typeof o.session_id === "string" && o.session_id.trim()) {
    return oneLine(o.session_id, 160);
  }
  // goal: start shows the objective, status shows why the loop ended.
  if (toolName === "goal") {
    for (const key of ["objective", "reason", "status"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim() !== "") return oneLine(v, 160);
    }
  }
  // board: the task title (or id) is what changed, not the tool name.
  if (toolName === "task_board") {
    for (const key of ["title", "id"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim() !== "") return oneLine(v, 160);
    }
  }
  // grep's subject is the pattern; `path` is only a search root and hid the
  // failing regex when both were present (trajectory showed only the cwd).
  const keys =
    toolName === "grep"
      ? ["pattern", "path", "cwd", "query", "command", "file_path", "filePath", "notebook_path", "url", "objective", "description", "ref"]
      : ["command", "path", "file_path", "filePath", "notebook_path", "pattern", "query", "url", "objective", "description", "ref"];
  for (const key of keys) {
    const v = o[key];
    if (typeof v === "string" && v.trim() !== "") return oneLine(v, 160);
  }
  if (typeof o.patch === "string") {
    const touches = patchTouches(o.patch);
    if (touches.length > 0) {
      return oneLine(touches.map((t) => (t.op === "add" ? `+ ${t.path}` : t.op === "delete" ? `− ${t.path}` : t.path)).join(" · "), 160);
    }
  }
  return "";
}

/** One entry in a steps run: a tool call, or the thinking that preceded it.
 * Interleaving matters — the reasoning between two tool batches explains why
 * the next batch exists, so it stays inline at the position it happened. */
export type StepItem = { type: "tool"; tool: ToolRow } | { type: "thinking"; key: string; text: string };

/** Tools of a steps part, in order — the thinking entries are not tools. */
export function stepTools(part: Extract<TurnPart, { kind: "steps" }>): ToolRow[] {
  return part.items.filter((x): x is Extract<StepItem, { type: "tool" }> => x.type === "tool").map((x) => x.tool);
}

/** One piece inside an assistant turn (tools, text, plan, …). */
export type TurnPart =
  | { kind: "message"; msg: MessageRow }
  | { kind: "steer"; msg: MessageRow }
  | { kind: "steps"; items: StepItem[] }
  | { kind: "plan"; steps: PlanStep[]; latest: boolean }
  | {
      kind: "row";
      row: Exclude<Row, { kind: "message" | "tool" | "plan" | "usage" }>;
    };

export type Block =
  | { kind: "message"; key: string; msg: MessageRow; at: number }
  | {
      kind: "row";
      key: string;
      row: Exclude<Row, { kind: "message" | "tool" | "plan" | "usage" }>;
    }
  /** Everything after a user message until the next one — one avatar, one Q&A. */
  | { kind: "assistant_turn"; key: string; parts: TurnPart[] };

/**
 * Turn rows into render blocks: one user bubble per user message; everything
 * until the next user message folds into one `assistant_turn`; consecutive tool
 * rows collapse into a "steps" group; usage rows dropped; latest plan full.
 */

/** Stable identity for a non-message/non-tool row across history prepends.
 * Positional keys would rekey every prepended page, remounting settled blocks
 * and replaying their fade-in animation. */
function plainRowKey(r: Exclude<Row, { kind: "message" } | { kind: "tool" }>): string {
  switch (r.kind) {
    case "usage":
      return `usage-${r.at}-${r.usage.input}-${r.usage.output}`;
    case "plan":
      return `plan-${r.at}`;
    case "compaction":
      return `compaction-${r.at}-${r.summary.length}`;
    case "error":
      return `error-${r.at}-${r.message.length}`;
    case "mode":
      return `mode-${r.at}-${r.mode}`;
    case "system_notice":
      return `notice-${r.id}`;
    case "browser_direct":
      return `browser-${r.at}-${r.command.length}`;
    case "team":
      return `team-${r.at}-${r.team.from}-${r.team.to}-${r.team.text.length}`;
    case "retry":
      return `retry-${r.at}-${r.retry.attempt}`;
    case "attempt":
      return `attempt-${r.at}`;
  }
}

export function groupRows(rows: Row[]): Block[] {
  const blocks: Block[] = [];
  let lastPlanIdx = -1;
  rows.forEach((r, i) => {
    if (r.kind === "plan") lastPlanIdx = i;
  });

  let turnParts: TurnPart[] = [];
  let turnKey = "";

  const flushTurn = (): void => {
    if (turnParts.length === 0) return;
    blocks.push({
      kind: "assistant_turn",
      key: turnKey || `turn-${blocks.length}`,
      parts: turnParts,
    });
    turnParts = [];
    turnKey = "";
  };

  rows.forEach((r, i) => {
    switch (r.kind) {
      case "usage":
        return;
      case "message":
        if (r.msg.role === "user") {
          // Mid-run corrections stay inside the current Q&A — not a new bubble.
          if (r.msg.steer) {
            if (!turnKey) turnKey = `turn-steer-${r.msg.id}`;
            turnParts.push({ kind: "steer", msg: r.msg });
            return;
          }
          flushTurn();
          blocks.push({
            kind: "message",
            key: `m-${r.msg.id}`,
            msg: r.msg,
            at: r.at,
          });
          return;
        }
        // Carrier messages (reasoning + tool calls, no prose) contribute
        // their reasoning as a thinking entry inside the surrounding steps
        // run — interleaved, not as a prose block that splits the run.
        if (!hasVisibleAssistantContent(r.msg.text)) {
          if (!r.msg.reasoning) return;
          if (!turnKey) turnKey = `turn-${r.msg.id}`;
          const item: StepItem = {
            type: "thinking",
            key: r.msg.id,
            text: r.msg.reasoning,
          };
          const prev = turnParts[turnParts.length - 1];
          if (prev && prev.kind === "steps") {
            prev.items.push(item);
          } else {
            turnParts.push({ kind: "steps", items: [item] });
          }
          return;
        }
        if (!turnKey) turnKey = `turn-${r.msg.id}`;
        turnParts.push({ kind: "message", msg: r.msg });
        return;
      case "tool": {
        if (toolCategory(r.tool.name) === "plan") return; // the plan card shows it
        if (!turnKey) turnKey = `turn-s-${r.tool.id}`;
        const prev = turnParts[turnParts.length - 1];
        if (prev && prev.kind === "steps") {
          prev.items.push({ type: "tool", tool: r.tool });
        } else {
          turnParts.push({
            kind: "steps",
            items: [{ type: "tool", tool: r.tool }],
          });
        }
        return;
      }
      case "plan": {
        if (!turnKey) turnKey = `turn-${plainRowKey(r)}`;
        const planPart = {
          kind: "plan" as const,
          steps: r.steps,
          latest: i === lastPlanIdx,
        };
        // Consecutive plan updates supersede each other — a pile of stale
        // progress snapshots is noise. Only the newest survives a run.
        const prev = turnParts[turnParts.length - 1];
        if (prev && prev.kind === "plan") {
          turnParts[turnParts.length - 1] = planPart;
        } else {
          turnParts.push(planPart);
        }
        return;
      }
      case "system_notice":
        // Background sub-agent completion notices render NOTHING: the wake-up
        // reaction turn reports the outcome in prose and the detail lives in the
        // sub-agent view. Other control-plane notices (shell-job completion,
        // sandbox verdicts, loop warnings) stay inside the current turn. They are
        // evidence about the work in flight, not turn boundaries; flushing here
        // would manufacture a fresh assistant avatar after every notification.
        if (r.noticeKind === "background_subagent_completion") return;
        // Shell-job completion notices are the wake-up mechanism leaking into
        // the transcript — the reaction turn reports the outcome in prose.
        // Media completions stay: their notice row is what carries the
        // generated image/video into view.
        if (r.noticeKind === "background_job_completion" && !r.mediaKind) return;
        if (!turnKey) turnKey = `turn-r-${r.id}`;
        turnParts.push({ kind: "row", row: r });
        return;
      default:
        if (!turnKey) turnKey = `turn-${plainRowKey(r)}`;
        turnParts.push({ kind: "row", row: r });
    }
  });
  flushTurn();
  return blocks;
}

/** Input-identity comparison for reuse: a block may be swapped for an older
 * object only when everything it renders from is unchanged. */
function sameTurnParts(a: TurnPart[], b: TurnPart[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.kind !== y.kind) return false;
    switch (x.kind) {
      case "message":
      case "steer":
        if (x.msg !== (y as Extract<TurnPart, { kind: "message" }>).msg) return false;
        break;
      case "steps": {
        const yt = (y as Extract<TurnPart, { kind: "steps" }>).items;
        if (x.items.length !== yt.length) return false;
        for (let t = 0; t < x.items.length; t++) {
          const xi = x.items[t]!;
          const yi = yt[t]!;
          if (xi.type !== yi.type) return false;
          if (xi.type === "tool" && xi.tool !== (yi as Extract<StepItem, { type: "tool" }>).tool) return false;
          if (xi.type === "thinking" && xi.text !== (yi as Extract<StepItem, { type: "thinking" }>).text) return false;
        }
        break;
      }
      case "plan": {
        const yp = y as Extract<TurnPart, { kind: "plan" }>;
        if (x.steps !== yp.steps || x.latest !== yp.latest) return false;
        break;
      }
      case "row":
        if (x.row !== (y as Extract<TurnPart, { kind: "row" }>).row) return false;
        break;
    }
  }
  return true;
}

/**
 * Reuse previous block objects when their inputs are unchanged, so memoized
 * renderers can skip every block except the one actually mutating. Reuse is
 * sound by construction: a block renders only from the inputs compared here,
 * so identical inputs make the old object observationally equivalent.
 */
export function reconcileBlocks(prev: readonly Block[] | undefined, next: Block[]): Block[] {
  if (!prev || prev.length === 0) return next;
  const byKey = new Map<string, Block>();
  for (const b of prev) byKey.set(b.key, b);
  let reused = 0;
  const out = next.map((block) => {
    const old = byKey.get(block.key);
    if (!old || old.kind !== block.kind) return block;
    switch (block.kind) {
      case "message":
        if ((old as Extract<Block, { kind: "message" }>).msg !== block.msg || (old as Extract<Block, { kind: "message" }>).at !== block.at) {
          return block;
        }
        break;
      case "row":
        if ((old as Extract<Block, { kind: "row" }>).row !== block.row) return block;
        break;
      case "assistant_turn":
        if (!sameTurnParts((old as Extract<Block, { kind: "assistant_turn" }>).parts, block.parts)) return block;
        break;
    }
    reused++;
    return old;
  });
  return reused === 0 ? next : out;
}

export interface PlanProgress {
  done: number;
  total: number;
  current?: PlanStep;
}

/** Plan shown in the progress panel. `state.plan` is authoritative when the
 * plan event was in the loaded history; otherwise the latest plan row is. */
export function activePlan(plan: PlanStep[], rows: readonly Row[]): PlanStep[] {
  if (plan.length > 0) return plan;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "plan" && row.steps.length > 0) return row.steps;
  }
  return plan;
}

export function planProgress(steps: PlanStep[]): PlanProgress {
  return {
    done: steps.filter((s) => s.status === "completed").length,
    total: steps.length,
    current: steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending"),
  };
}

export type { TouchedFile } from "@codepilot/filechange/touchedFiles.js";

import { accumulateTouchedFiles, seedTouchedFiles, touchedFilesSorted, type TouchedFileMutation } from "@codepilot/filechange/touchedFiles.js";

/** Files the agent created or edited in the loaded rows, most recent first.
 * Session-authoritative totals come from the resume baseline (server-computed
 * over the full event log); this row-derived projection covers what is loaded
 * — live rows after the baseline merge point. */
export function touchedFiles(rows: Row[], cwd?: string): import("@codepilot/filechange/touchedFiles.js").TouchedFile[] {
  const mutations: TouchedFileMutation[] = [];
  for (const r of rows) {
    if (r.kind !== "tool" || !r.tool.change || r.tool.status === "error") continue;
    mutations.push({ change: r.tool.change, input: r.tool.input, at: r.at });
  }
  const byPath = new Map();
  accumulateTouchedFiles(byPath, mutations, cwd ? { cwd } : undefined);
  return touchedFilesSorted(byPath);
}

/** Session touched-files for display: the authoritative ledger when the
 * server shipped one (whole-session, restart-proof), rows-derived otherwise
 * (older servers — covers only what has loaded). Both paths pass through the
 * canonical path ledger so duplicate spellings of one file collapse. */
export function sessionTouchedFiles(
  authoritative: readonly import("@codepilot/filechange/touchedFiles.js").TouchedFile[] | undefined,
  rows: Row[],
  cwd?: string,
): import("@codepilot/filechange/touchedFiles.js").TouchedFile[] {
  if (authoritative !== undefined) return touchedFilesSorted(seedTouchedFiles(authoritative, cwd ? { cwd } : undefined));
  return touchedFiles(rows, cwd);
}

/** Merge helper for consumers holding the authoritative resume baseline:
 * seed with the baseline, then accumulate the rows' live mutations on top. */
export function touchedFilesMerged(
  baseline: readonly import("@codepilot/filechange/touchedFiles.js").TouchedFile[] | undefined,
  rows: Row[],
  cwd?: string,
): import("@codepilot/filechange/touchedFiles.js").TouchedFile[] {
  const byPath = seedTouchedFiles(baseline ?? [], cwd ? { cwd } : undefined);
  const mutations: TouchedFileMutation[] = [];
  for (const r of rows) {
    if (r.kind !== "tool" || !r.tool.change || r.tool.status === "error") continue;
    mutations.push({ change: r.tool.change, input: r.tool.input, at: r.at });
  }
  accumulateTouchedFiles(byPath, mutations, cwd ? { cwd } : undefined);
  return touchedFilesSorted(byPath);
}

/** Text of the most recent user prompt — what "Retry" resends. */
export function lastUserPrompt(rows: Row[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === "message" && r.msg.role === "user" && !r.msg.steer && r.msg.text.trim() !== "") {
      return r.msg.text;
    }
  }
  return undefined;
}

/** The last running tool, for the "currently doing" line. */
export function currentActivity(rows: Row[]): ToolRow | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === "tool" && r.tool.status === "running") return r.tool;
    if (r.kind === "message" && r.msg.role === "user" && !r.msg.steer) return undefined;
  }
  return undefined;
}

/** True once the transcript ends in an unrecovered error (offer Retry). */
export function endsInError(rows: Row[]): boolean {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === "usage" || r.kind === "mode") continue;
    return r.kind === "error";
  }
  return false;
}

/**
 * TTFT for one assistant message, measured from ITS provider request — not
 * from the turn's user prompt. In a multi-turn run (reply → tools → reply) the
 * second reply would otherwise include every tool call in its "first token"
 * time.
 *
 * Precedence:
 *  1. `requestTiming.ttftMs` from the core `request` event — authoritative, and
 *     the only source that survives replay (stream deltas are not persisted).
 *  2. live `firstTokenAt − requestStartedAt` while streaming.
 *  3. `undefined` — never fall back to the turn total; a missing measurement is
 *     better than a wrong one.
 */
export function assistantTtftMs(msg: MessageRow): number | undefined {
  const recorded = msg.requestTiming?.ttftMs;
  if (recorded !== undefined && Number.isFinite(recorded)) return Math.max(0, recorded);
  if (msg.firstTokenAt !== undefined && msg.requestStartedAt !== undefined) {
    return Math.max(0, msg.firstTokenAt - msg.requestStartedAt);
  }
  return undefined;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s % 60)}s`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Derived token totals for UI: total / input / output / cache / cache %. */
export function deriveUsageMetrics(usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): {
  total: number;
  input: number;
  output: number;
  cache: number;
  cacheRatio: number;
} {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const cache = cacheRead + cacheWrite;
  // UsageInfo normalization makes every lane exclusive: `input` is the
  // full-price uncached portion and cache fields are additive regardless of
  // which wire dialect produced the row.
  const total = input + output + cacheRead + cacheWrite;
  const promptSide = input + cacheRead + cacheWrite;
  const cacheRatio = promptSide > 0 ? cacheRead / promptSide : 0;
  return { total, input, output, cache, cacheRatio };
}

export function formatCacheRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  if (ratio >= 0.999) return "100%";
  if (ratio < 0.01) return `${(ratio * 100).toFixed(1)}%`;
  return `${Math.round(ratio * 100)}%`;
}

export type DateBucket = "Today" | "Yesterday" | "Earlier";

export function dateBucket(ts: number, now = Date.now()): DateBucket {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const t0 = startOfToday.getTime();
  if (ts >= t0) return "Today";
  if (ts >= t0 - 86_400_000) return "Yesterday";
  return "Earlier";
}

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

/** Detect a tail-interrupted transcript: the session's last meaningful
 * activity is tool rows of which at least one was sealed interrupted (the
 * daemon died or the turn was cut) and no user/assistant message followed.
 * Drives the composer-area continue affordance — the user should never have
 * to know that typing anything at all resumes the work. */
export function detectTailInterrupted(rows: Row[]): boolean {
  let sawTool = false;
  let sawInterrupted = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "tool") {
      sawTool = true;
      if (row.tool.status === "error" && classifyInterruptedResult(row.tool.result) !== null) {
        sawInterrupted = true;
      }
      continue;
    }
    if (row.kind === "message") {
      // Any message after the tools — user or assistant — means the turn
      // moved on; the interruption is history, not the tail.
      if (row.msg.text.trim() !== "" || row.msg.role === "user") return false;
    }
    // Other row kinds (retry notices, team rows…) are transparent to the scan.
  }
  return sawTool && sawInterrupted;
}
