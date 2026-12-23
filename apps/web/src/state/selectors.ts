// Derived views over the row list. Pure functions so the presentation rules
// (what collapses into a step group, which files count as deliverables) are
// unit-tested rather than buried in components.

import type { PlanStep } from "@codepilot/core";
import type { MessageRow, Row, ToolRow } from "./rows.js";
import { hasVisibleAssistantContent } from "./stripThinking.js";

// Tool category/verb labels are shared with the TUI and CLI renderers so the
// three surfaces cannot drift; see toolMeta in @codepilot/protocol.
import { patchTouches, toolCategory, toolFilePaths } from "@codepilot/protocol/tool-meta";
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
  if (
    toolName === "task" &&
    (o.action === "wait" || o.action === "interrupt") &&
    typeof o.session_id === "string" &&
    o.session_id.trim()
  ) {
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
      return oneLine(
        touches
          .map((t) => (t.op === "add" ? `+ ${t.path}` : t.op === "delete" ? `− ${t.path}` : t.path))
          .join(" · "),
        160,
      );
    }
  }
  return "";
}

/** One piece inside an assistant turn (tools, text, plan, …). */
export type TurnPart =
  | { kind: "message"; msg: MessageRow }
  | { kind: "steer"; msg: MessageRow }
  | { kind: "steps"; tools: ToolRow[] }
  | { kind: "plan"; steps: PlanStep[]; latest: boolean }
  | { kind: "row"; row: Exclude<Row, { kind: "message" | "tool" | "plan" | "usage" }> };

export type Block =
  | { kind: "message"; key: string; msg: MessageRow }
  | { kind: "row"; key: string; row: Exclude<Row, { kind: "message" | "tool" | "plan" | "usage" }> }
 /** Everything after a user message until the next one — one avatar, one Q&A. */
  | { kind: "assistant_turn"; key: string; parts: TurnPart[] };

/**
 * Turn rows into render blocks: one user bubble per user message; everything
 * until the next user message folds into one `assistant_turn`; consecutive tool
 * rows collapse into a "steps" group; usage rows dropped; latest plan full.
 */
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
          blocks.push({ kind: "message", key: `m-${r.msg.id}`, msg: r.msg });
          return;
        }
        if (!hasVisibleAssistantContent(r.msg.text)) return;
        if (!turnKey) turnKey = `turn-${r.msg.id}`;
        turnParts.push({ kind: "message", msg: r.msg });
        return;
      case "tool": {
        if (toolCategory(r.tool.name) === "plan") return; // the plan card shows it
        if (!turnKey) turnKey = `turn-s-${r.tool.id}`;
        const prev = turnParts[turnParts.length - 1];
        if (prev && prev.kind === "steps") {
          prev.tools.push(r.tool);
        } else {
          turnParts.push({ kind: "steps", tools: [r.tool] });
        }
        return;
      }
      case "plan":
        if (!turnKey) turnKey = `turn-p-${i}`;
        turnParts.push({ kind: "plan", steps: r.steps, latest: i === lastPlanIdx });
        return;
      case "system_notice":
 // Background sub-agent completion notices render NOTHING: the wake-up
 // reaction turn reports the outcome in prose and the detail lives in the
 // sub-agent view. Other control-plane notices (shell-job completion,
 // sandbox verdicts, loop warnings) stay inside the current turn. They are
 // evidence about the work in flight, not turn boundaries — flushing here
 // used to manufacture a fresh assistant avatar after every notification.
        if (r.noticeKind === "background_subagent_completion") return;
        if (!turnKey) turnKey = `turn-r-${r.id}`;
        turnParts.push({ kind: "row", row: r });
        return;
      default:
        if (!turnKey) turnKey = `turn-${r.kind}-${i}`;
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
        const yt = (y as Extract<TurnPart, { kind: "steps" }>).tools;
        if (x.tools.length !== yt.length) return false;
        for (let t = 0; t < x.tools.length; t++) {
          if (x.tools[t] !== yt[t]) return false;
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
        if ((old as Extract<Block, { kind: "message" }>).msg !== block.msg) return block;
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

export function planProgress(steps: PlanStep[]): PlanProgress {
  return {
    done: steps.filter((s) => s.status === "completed").length,
    total: steps.length,
    current: steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending"),
  };
}

export interface TouchedFile {
  path: string;
  kind: "written" | "edited";
 /** How many successful mutations touched it. */
  edits: number;
 /** Lines this run put in the file (whole-file count when a full write is
  * known, otherwise the accumulated edit blocks). */
  added: number;
  removed: number;
  lastAt: number;
}

/** Files the agent created or edited, most recent first. */
export function touchedFiles(rows: Row[]): TouchedFile[] {
  // A path can be mutated repeatedly in one run (write → edit → edit …).
  // Summing each call's raw block counts inflates the stat: a full write
  // already describes the whole file, and an edit reports its whole
  // search/replace blocks. Keep one accumulator per path — a full write sets
  // the line count, later edits move it by their net delta.
  const byPath = new Map<string, Accumulator>();
  for (const r of rows) {
    if (r.kind !== "tool" || !r.tool.change || r.tool.status === "error") continue;
    const c = r.tool.change;
    // Composite changes (merged nested-write manifests) carry exact per-file
    // attribution because the row input cannot expand them; direct mutations
    // expand from input headers instead — apply_patch may touch many files —
    // with the even-split approximation, never the joined display path.
    const expansion: Array<{ path: string; added: number; removed: number; wholeFile: boolean }> =
      c.files ??
      (() => {
        const paths = toolFilePaths(r.tool.input);
        const list = paths.length > 0 ? paths : [c.path];
        const perFileAdded = list.length > 0 ? Math.round(c.added / list.length) : c.added;
        const perFileRemoved = list.length > 0 ? Math.round(c.removed / list.length) : c.removed;
        // An append carries only the appended body, so it is not a whole-file
        // snapshot even though the tool reports the write operation.
        const wholeFile = c.operation === "write" && !isAppendWrite(r.tool.input);
        return list.map((path) => ({
          path,
          added: perFileAdded,
          removed: perFileRemoved,
          wholeFile,
        }));
      })();
    for (const { path, added: fileAdded, removed: fileRemoved, wholeFile } of expansion) {
      const netDelta = fileAdded - fileRemoved;
      const prev = byPath.get(path);
      const acc: Accumulator = prev ?? {
        path,
        kind: wholeFile ? "written" : "edited",
        edits: 0,
        added: 0,
        removed: 0,
        lastAt: 0,
        wholeFile: false,
      };
      acc.edits += 1;
      acc.lastAt = r.at;
      if (wholeFile) {
        acc.kind = "written";
        acc.wholeFile = true;
        acc.added = fileAdded;
        acc.removed = 0;
      } else if (acc.wholeFile) {
        // File size is known: report its current line count, not a second
        // copy of the edited blocks.
        acc.added = Math.max(0, acc.added + netDelta);
      } else {
        acc.added += fileAdded;
        acc.removed += fileRemoved;
      }
      if (!prev) byPath.set(path, acc);
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastAt - a.lastAt)
    .map(({ path, kind, edits, added, removed, lastAt }) => ({
      path,
      kind,
      edits,
      added,
      removed,
      lastAt,
    }));
}

/** Touched file plus the "whole content is known" flag (internal only). */
type Accumulator = TouchedFile & { wholeFile: boolean };

/** `write_file` with `append: true` adds lines instead of defining the body. */
function isAppendWrite(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as Record<string, unknown>).append === true
  );
}

/** Text of the most recent user prompt — what "Retry" resends. */
export function lastUserPrompt(rows: Row[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (
      r.kind === "message" &&
      r.msg.role === "user" &&
      !r.msg.steer &&
      r.msg.text.trim() !== ""
    ) {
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
export function deriveUsageMetrics(usage: {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}): {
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
  // OpenAI-style: cached_tokens ⊆ prompt_tokens. Anthropic-style: cache
  // fields are additive (cacheRead can exceed the non-cached input).
  const inclusive = cacheWrite === 0 && cacheRead > 0 && cacheRead <= input;
  const total = inclusive ? input + output : input + output + cacheRead + cacheWrite;
  const promptSide = inclusive ? input : input + cacheRead + cacheWrite;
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
