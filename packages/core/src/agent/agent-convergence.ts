// Convergence / stall ceilings, exploration evidence, and per-turn live context
// (plan block + progress ledger + system notices).

import type { Event } from "../types.js";
import { extractPlan } from "../compaction/compaction.js";
import { renderPlanBlock } from "../systemPrompt/index.js";
import { signature as toolSignature } from "./doomLoop.js";
import type { ToolExecResult } from "./agent-tools.js";

/** Sub-agent prompt profile — kept local to avoid importing AgentDeps from
 * agent.ts (which would cycle: agent → convergence → agent). */
type SubagentProfile = "explore" | "plan" | "worker";

/** Conclusion section headers for sub-agent wind-down / stall locks. Plan
 * specialists must not be told to emit Findings. */
export function subagentConclusionShape(profile?: SubagentProfile): string {
  if (profile === "plan") {
    return "### Plan / ### Critical files / ### Risks / ### Open questions, or ### Blocker";
  }
  return "### Findings / ### Key references / ### Recommendations, or ### Blocker";
}

/** Soft convergence ceiling fallback when neither maxTurns nor
 * config.convergenceCap is set. **0 = off** (
 * default: unbounded until the model stops or the user aborts). Set
 * `convergence.cap` / `convergenceCap` explicitly when a backstop is wanted
 * (e.g. unattended CI). DoomLoopDetector still catches exact-signature spins. */
export const DEFAULT_CONVERGENCE_CAP = 0;
/** Turns of slack between where wind-down starts (tools disabled + synthesis
 * urge) and the absolute hard break. Gives the model room to actually write its
 * answer after tools are locked, while still guaranteeing termination if a
 * provider ignores `toolChoice:"none"`. */
export const CONVERGENCE_HARD_SLACK = 3;
/** Turns before the governing ceiling at which the "turns left" nudge fires
 * (and a `turn_budget` warning is surfaced to the host). */
export const DEFAULT_REMAINING_NUDGE_AT = 2;

/** Progress-gated stall ladder. Catches models calling read-only/variant tools
 * turn after turn without changing durable state (textually different, so the
 * doom loop / plan-stall don't fire). Default is **nudge-only** (soft → strong);
 * lock (toolChoice:"none") is opt-in via `convergence.noProgressLock` — peers
 * leave the loop unbounded until the model stops. A later turn with real
 * progress resets the streak. */
/** Soft/strong fire earlier than before so read-only spin gets steered sooner;
 * lock stays opt-in (0) so peers' "leave the loop unbounded" default holds. */
export const NO_PROGRESS_SOFT_TURNS = 5;
export const NO_PROGRESS_STRONG_TURNS = 8;
/** 0 = off (default). Set `convergence.noProgressLock` to enable a soft land. */
export const NO_PROGRESS_LOCK_TURNS = 0;

/** Exploration-stall ladder — the read-only analogue of the no-progress ladder,
 * for investigations (debugging, code reading) that legitimately never write.
 * Soft/strong nudges urge synthesis / one deliverable; lock is opt-in
 * (`convergence.noExplorationLock`, default 0) so a long investigation is not
 * force-stopped the way peers leave it running. */
export const NO_EXPLORATION_SOFT_TURNS = 8;
export const NO_EXPLORATION_STRONG_TURNS = 12;
/** 0 = off (default). Set `convergence.noExplorationLock` to enable a soft land. */
export const NO_EXPLORATION_LOCK_TURNS = 0;

/** Consecutive all-error turns before the failure notice fires. Orthogonal to
 * the progress ladders: it catches a run whose attempts keep erroring (not a
 * slow-progress spin), and steers toward a different approach or an honest
 * blocker report. Mirrors the common "3 consecutive execution failures is a
 * blocker" heuristic; it nudges rather than locks, since a different operation
 * may still succeed. */
export const CONSECUTIVE_FAILURE_NOTICE_TURNS = 3;

/** Stall tier returned by {@link evaluateStallLadder}. */
export type StallTier = "none" | "soft" | "strong" | "lock";

/** What resets a stall streak. */
export type StallResetOn =
  | "durable_progress"
  | "new_evidence"
  | "any_success";

/**
 * Declarative stall ladder. Thresholds of `0` disable that tier (lock defaults
 * stay off). Soft/strong copy is tier-stable (no embedded streak count) so
 * same-tier turns share a cacheable prompt tail.
 */
export interface StallLadderDef {
  name: "no_progress" | "no_exploration";
  soft: number;
  strong: number;
  /** 0 = lock disabled (default for progress/exploration). */
  lock: number;
  resetOn: StallResetOn;
}

/** Built-in soft→strong→(opt-in)lock ladders. Consecutive tool-error streaks
 * are a separate notice (see {@link shouldEmitConsecutiveFailureNotice}), not
 * a third ladder with fake strong/lock tiers. */
export const STALL_LADDERS: readonly StallLadderDef[] = [
  {
    name: "no_progress",
    soft: NO_PROGRESS_SOFT_TURNS,
    strong: NO_PROGRESS_STRONG_TURNS,
    lock: NO_PROGRESS_LOCK_TURNS,
    resetOn: "durable_progress",
  },
  {
    name: "no_exploration",
    soft: NO_EXPLORATION_SOFT_TURNS,
    strong: NO_EXPLORATION_STRONG_TURNS,
    lock: NO_EXPLORATION_LOCK_TURNS,
    resetOn: "new_evidence",
  },
] as const;

/** True when a streak of all-error turns should surface a change-approach notice. */
export function shouldEmitConsecutiveFailureNotice(streak: number): boolean {
  return streak >= CONSECUTIVE_FAILURE_NOTICE_TURNS;
}

/** Pick the highest applicable tier for a streak. Lock requires `lock > 0`. */
export function evaluateStallLadder(
  streak: number,
  ladder: Pick<StallLadderDef, "soft" | "strong" | "lock">,
): StallTier {
  if (ladder.lock > 0 && streak >= ladder.lock) return "lock";
  if (Number.isFinite(ladder.strong) && streak >= ladder.strong) return "strong";
  if (streak >= ladder.soft) return "soft";
  return "none";
}

/** Read-only tools whose repeated calls are evaluated for "new evidence". A
 * fresh read / first-seen grep hit / not-before-run command resets the
 * exploration streak; a cached-replay read or a re-hit of known paths does not.
 * `bash`/`lsp_navigate` are read-ish here only for the evidence signal — they
 * are NOT treated as durable progress. */
export const EXPLORATION_READ_TOOLS = new Set([
  "read_file",
  "grep",
  "glob",
  "ls",
  "bash",
  "lsp_navigate",
]);

export const DURABLE_PROGRESS_TOOLS = new Set(["task", "memory_write"]);

/**
 * Whether a successful read-only tool result is NEW evidence (fresh ground) vs
 * a repeat of what the investigation already saw. Drives the exploration-stall
 * track so a genuine debug session (which never writes) is not wound down while
 * it keeps turning up new facts, yet a model re-reading the same files/windows
 * in circles still converges.
 *
 * - read_file / grep / glob / ls (dedupable): the tool layer serves a repeated
 *   identical call from the dedup cache and stamps a `[dedup:` prefix, so a
 *   result WITHOUT that prefix is a first-time read → new evidence. A varied
 *   call (new pattern / new window past the overlap threshold) also misses the
 *   cache and so counts, which is correct — it is a new probe.
 * - bash / lsp_navigate (not dedupable): judged by command signature — a repeat
 *   with identical args is not new evidence; a non-empty first run is. Mutating
 *   the set is the caller's job (so a repeat within the SAME turn still counts
 *   once), hence `seen` is passed in.
 * - Empty output is never new evidence.
 */
export function isNewReadEvidence(
  toolName: string,
  result: ToolExecResult,
  seenReadCommandSigs: Set<string>,
  input: unknown,
): boolean {
  if (result.isError) return false;
  if (!EXPLORATION_READ_TOOLS.has(toolName)) return false;
  const body = result.content ?? "";
  if (body.trim() === "") return false;
  // Dedupable reads: a cache replay prefix means we have seen this exact ground.
  if (toolName === "read_file" || toolName === "grep" || toolName === "glob" || toolName === "ls") {
    return !body.startsWith("[dedup:");
  }
  // bash / lsp_navigate: signature-based first-run check.
  const sig = toolSignature(toolName, input);
  if (seenReadCommandSigs.has(sig)) return false;
  seenReadCommandSigs.add(sig);
  return true;
}

export const PLAN_STALL_NOTICE = `<plan_stall>
You've called tools for several turns without advancing your plan. Check whether the current step's deliverable already exists — if so, mark it completed via \`plan\` now; otherwise finish only that step or report the blocker instead of looping on minor tweaks.
</plan_stall>`;

const LEDGER_MAX_LINES = 40;

/**
 * Recent user turns whose tool activity stays in the progress ledger.
 * Caps how far back a follow-up can see without letting a long session drown
 * the block (line cap still applies inside {@link buildProgressLedger}).
 */
export const LEDGER_USER_TURN_WINDOW = 3;

const ENGINE_NOTICE_PREFIXES = [
  "<undo_notice>",
  "<redo_notice>",
  "<system_notice>",
  "<stop_hook_continue",
] as const;

/**
 * Slice `events` to the last {@link LEDGER_USER_TURN_WINDOW} real user turns
 * (plus everything after that start). Engine-injected user bubbles do not
 * open a new window.
 */
export function windowEventsForProgressLedger(
  events: readonly Event[],
  turnWindow: number = LEDGER_USER_TURN_WINDOW,
): readonly Event[] {
  if (turnWindow <= 0 || events.length === 0) return events;
  const userAt: number[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type !== "message" || e.role !== "user") continue;
    const text = e.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    if (ENGINE_NOTICE_PREFIXES.some((p) => text.startsWith(p))) continue;
    userAt.push(i);
  }
  if (userAt.length <= turnWindow) return events;
  return events.slice(userAt[userAt.length - turnWindow]!);
}

/**
 * Per-turn context the model needs fresh every turn: the CURRENT plan and a
 * ledger of calls already made (old tool output gets folded away during long
 * runs). `systemNotices` are engine-generated, out-of-band, never spoofable.
 *
 * `all` should already include this-run `produced` events. The ledger is
 * session-windowed (recent user turns), not this-run-only — otherwise a
 * follow-up question starts with an empty "do not repeat" signal while the
 * static evidence rule still demands cites.
 */
export function buildLiveContext(
  all: readonly Event[],
  _produced: readonly Event[],
  opts: { planStalled?: boolean; systemNotices?: string[]; relevantMemories?: string } = {},
): string {
  const parts: string[] = [];
  const planBlock = renderPlanBlock(extractPlan(all));
  if (planBlock) parts.push(planBlock);
  const ledger = buildProgressLedger(windowEventsForProgressLedger(all));
  if (ledger) parts.push(ledger);
  if (opts.planStalled) parts.push(PLAN_STALL_NOTICE);
  if (opts.relevantMemories && opts.relevantMemories.trim().length > 0) {
    parts.push(opts.relevantMemories.trim());
  }
  for (const notice of opts.systemNotices ?? []) {
    parts.push(`<system_notice>\n${notice}\n</system_notice>`);
  }
  return parts.join("\n\n");
}

export function buildProgressLedger(events: readonly Event[]): string {
  const results = new Map<string, { isError: boolean }>();
  for (const e of events) {
    if (e.type === "tool_result") results.set(e.toolCallId, { isError: e.isError === true });
  }
  const rows = new Map<string, { count: number; ok: number; failed: number }>();
  for (const e of events) {
    if (e.type !== "tool_call" || e.name === "plan") continue;
    const r = results.get(e.id);
    if (!r) continue;
    const key = describeCall(e.name, e.input);
    const row = rows.get(key) ?? { count: 0, ok: 0, failed: 0 };
    row.count++;
    if (r.isError) row.failed++;
    else row.ok++;
    rows.delete(key); // re-insert so the most recent calls sort last
    rows.set(key, row);
  }
  if (rows.size === 0) return "";
  const lines = [...rows.entries()].slice(-LEDGER_MAX_LINES).map(([key, row]) => {
    const status = row.failed === 0 ? "ok" : row.ok === 0 ? "failed" : `${row.ok} ok / ${row.failed} failed`;
    return `- ${key} — ${status}${row.count > 1 ? ` (×${row.count})` : ""}`;
  });
  const omitted = rows.size > LEDGER_MAX_LINES ? `\n(${rows.size - LEDGER_MAX_LINES} earlier calls omitted)` : "";
  return `<progress>
Tool calls already made in this session (recent turns); their results are in the conversation above (possibly folded). Prefer building on them. Re-run a call only when its inputs or the files it depends on may have changed.${omitted}
${lines.join("\n")}
</progress>`;
}

function describeCall(name: string, input: unknown): string {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  for (const k of ["command", "path", "file_path", "pattern", "url", "query", "objective", "description", "ref"]) {
    const v = o[k];
    if (typeof v === "string" && v.trim() !== "") {
      const one = v.replace(/\s+/g, " ").trim();
      return `${name} ${one.length > 90 ? `${one.slice(0, 90)}…` : one}`;
    }
  }
  return name;
}
