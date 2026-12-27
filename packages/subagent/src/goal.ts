// Long-horizon goal mode: drive the agent until it reports done, blocked, or
// hits maxRounds. The session owns plan + memory state; the goal loop keeps
// prompting with a structured per-round nudge. Each goal gets persistent
// identity; its per-round state is appended to the session checkpoint file and
// as structured goal_progress events on the session JSONL for replay.

/** Narrow session surface the goal loop needs. Consumer-held interface: the
 * composition root passes a real session; subagent never imports session modules. */
interface GoalSession {
  readonly id: string;
  readonly cwd: string;
  turns: {
    prompt(
      text: string,
      images?: unknown,
      files?: unknown,
      opts?: {
        delivery?: import("@codepilot/contracts/session.js").PromptDelivery | undefined;
      },
    ): Promise<unknown>;
  };
  lifecycle: {
    waitUntilIdle(): Promise<void>;
    dispose(): Promise<void>;
  };
  history: {
    getEvents(): import("@codepilot/contracts/events.js").Event[];
    /** Full persisted branch when available (untrimmed by compaction), so
     * replay of goal events is not cut off by a compaction summary. */
    getHistory?(): import("@codepilot/contracts/events.js").Event[];
  };
  meta: {
    getConfig(): { specDirectory?: string | undefined };
  };
}

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import type { GoalRunOptions, GoalRunResult } from "@codepilot/contracts/session.js";
import {
  appendCheckpointRound,
  checkpointPath,
  lastCheckpointRoundForGoal,
  lastCheckpointStatusForGoal,
  readCheckpoint,
} from "@codepilot/session-store/checkpointFile.js";
import { listSpecFeatures } from "@codepilot/workspace/specs.js";
import { DEFAULT_MODEL_GOAL_ROUNDS } from "./subagentPrimitives.js";

/**
 * The two goal-completion markers the loop scans the final assistant text
 * for. They are part of the public prompt contract — see `goalPromptBody`.
 */
export const COMPLETION_MARKERS = [/<goal_status>completed<\/goal_status>/i, /<goal_status>blocked<\/goal_status>/i] as const;

const DEFAULT_MAX_ROUNDS = DEFAULT_MODEL_GOAL_ROUNDS;

/** Consecutive no-progress rounds after which the loop forces `blocked`. A
 * round counts as progress when it wrote/edited a file, ran a shell command
 * that succeeded, advanced a plan step to `completed`, or produced a non-empty
 * reply. Without this, an agent that keeps thinking but never acts can burn
 * every round up to the cap. */
const DEFAULT_MAX_STALLS = 3;

/** Tools whose successful call counts as forward progress in a goal round. */
const PROGRESS_WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "notebook_edit"]);
const PROGRESS_SHELL_TOOLS = new Set(["bash", "shell"]);

/** Status a goal round/checkpoint can report. */
export type GoalProgressStatus = "running" | "completed" | "blocked" | "round_limit";

/** Structured data passed to `onCheckpoint` for each round lifecycle update.
 * `progress`/`stalls` are filled after the round is judged; `objective` and
 * limits ride along so hosts can persist a self-contained goal_progress event
 * that replays without consulting the checkpoint file. */
export interface GoalCheckpointInfo {
  goalId: string;
  objective: string;
  round: number;
  status: GoalProgressStatus;
  maxRounds: number;
  maxStalls: number;
  stalls: number;
  progress?: boolean | undefined;
  reason?: string | undefined;
  blockedReason?: string | undefined;
  path: string;
}

/** Replayable state of one goal, reconstructed from persisted events. */
export interface GoalState {
  goalId: string;
  objective: string;
  maxRounds?: number | undefined;
  maxStalls?: number | undefined;
  round: number;
  status: GoalProgressStatus;
  stalls: number;
  progress?: boolean | undefined;
  reason?: string | undefined;
  blockedReason?: string | undefined;
}

/** Generate a persistent id for a new goal loop. */
export function createGoalId(): string {
  return `goal_${randomUUID()}`;
}

/**
 * Rebuild the state of every goal recorded in a session event log, in first-
 * appearance order. Rounds/stalls are keyed by goalId, so a previous goal
 * (completed, blocked, or crashed mid-run) cannot leak its counters into a
 * newer objective.
 */
export function reconstructGoalStates(events: readonly Event[]): GoalState[] {
  const byId = new Map<string, GoalState>();
  let latestId: string | undefined;
  const ensure = (goalId: string): GoalState => {
    let state = byId.get(goalId);
    if (!state) {
      state = { goalId, objective: "", round: 0, status: "running", stalls: 0 };
      byId.set(goalId, state);
    }
    latestId = goalId;
    return state;
  };
  for (const e of events) {
    if (e.type === "goal_request") {
      if (!e.goalId) continue;
      const state = ensure(e.goalId);
      state.objective = e.objective;
      if (e.maxRounds !== undefined) state.maxRounds = e.maxRounds;
      continue;
    }
    if (e.type === "goal_progress") {
      if (!e.goalId) continue;
      const state = ensure(e.goalId);
      if (e.objective !== undefined && e.objective.length > 0) state.objective = e.objective;
      if (e.maxRounds !== undefined) state.maxRounds = e.maxRounds;
      if (e.maxStalls !== undefined) state.maxStalls = e.maxStalls;
      state.round = Math.max(state.round, e.round);
      state.status = e.status;
      if (e.stalls !== undefined) state.stalls = e.stalls;
      if (e.progress !== undefined) state.progress = e.progress;
      if (e.reason !== undefined) state.reason = e.reason;
      else if (e.status === "running") state.reason = undefined;
      if (e.blockedReason !== undefined) state.blockedReason = e.blockedReason;
      else if (e.status === "running") state.blockedReason = undefined;
      continue;
    }
    if (e.type === "goal_status") {
      const target = e.goalId ? byId.get(e.goalId) : latestId ? byId.get(latestId) : undefined;
      if (!target || target.status !== "running") continue;
      target.status = e.status;
      target.reason = e.reason;
    }
  }
  return [...byId.values()];
}

/** Latest goal with a matching id (or the most recently updated goal). */
export function reconstructGoalState(events: readonly Event[], goalId?: string): GoalState | undefined {
  const states = reconstructGoalStates(events);
  if (goalId !== undefined) return states.find((s) => s.goalId === goalId);
  return states.at(-1);
}

/**
 * Extension surface for `runGoal`. GoalRunOptions (in types.ts) is fixed;
 * this shape extends it with host callbacks and resumable goal identity.
 */
interface GoalRunOptionsEx extends GoalRunOptions {
  /** Persistent id for this goal run. When omitted a fresh id is minted, so a
   * new goal always starts at round 1 with zero stalls. */
  goalId?: string | undefined;
  /** Prior round/stall counters for resuming the same goal after a restart. */
  resumeFrom?: { round: number; stalls: number } | undefined;
  onCheckpoint?: ((info: GoalCheckpointInfo) => void | Promise<void>) | undefined;
  /** Fired once per no-progress round with the current consecutive-stall count
   * and the configured limit, so a host can surface "idle" progress. The loop
   * forces `blocked` when the count reaches the limit. */
  onStall?: ((info: { round: number; stalls: number; limit: number }) => void | Promise<void>) | undefined;
}

/**
 * The body of the per-round nudge the goal loop injects into the session.
 * It is exported so that callers (and tests) can introspect or override it.
 */
export const goalPromptBody = `You are running in a long-horizon goal loop. Each round you receive the same OBJECTIVE plus a short status line. Follow this protocol every turn:

1. Read the current plan (the system prompt's <plan> block) to see where you left off.
2. Identify the next step whose status is \`pending\` or whose status is \`in_progress\` from a prior round. Mark it \`in_progress\` via \`plan\` (\`action: "update"\`).
3. Execute that step using the available tools. Read files, make edits, run commands, call sub-agents — whatever the step needs.
4. Verify the step's deliverable (run a test, a build, a lint, or the acceptance check the OBJECTIVE implies). Do not mark a step \`completed\` until verification passes. Do not emit \`completed\` for the whole OBJECTIVE until a verify step has succeeded.
5. Update the plan: mark the just-finished step \`completed\`, advance the cursor.
6. Decide whether the OBJECTIVE is fully satisfied:
   - If YES, call \`goal\` with \`action: "status", status: "completed"\` (and a one-line reason). As a fallback you may instead end your turn with EXACTLY this line and nothing else after it:
     <goal_status>completed</goal_status>
   - If NO, but you are blocked on something that cannot be resolved in this loop (missing credentials, an external service, an ambiguity that only the user can resolve), call \`goal\` with \`action: "status", status: "blocked"\` and a one-line reason — or, as a fallback, end your turn with:
     <goal_status>blocked</goal_status>
     <goal_blocked_reason>one short sentence explaining the blocker</goal_blocked_reason>
   - Otherwise, do not report a status. The loop will keep prompting you.

Additional rules:
- Keep plans lean (3-8 steps). If a plan grows past that, collapse completed clusters.
- Do not call \`memory_write\` unless the user explicitly asked you to remember something this turn. Do not persist one-off procedures or push to user/global scope on your own.
- Do not commit, push, or perform other destructive operations unless the user explicitly asked.
- Prefer \`task\` for parallel exploration; do not serialise independent reads.
- If a step has been \`in_progress\` for more than two rounds without progress, stop and report \`blocked\` as in step 6. Do not invent a plan-step blocked status — omit the step or leave it pending.

The loop will continue until you report a status or it hits the round cap.`;

/**
 * Extra goal-loop guidance injected only when this project has a spec folder.
 * Kept separate from `goalPromptBody` so non-spec projects never see it.
 */
const goalSpecClause = `\n\nThis project has a spec (a \`.codepilot/specs/<feature>/\` folder with requirements/design/tasks). Treat the acceptance criteria (\`AC-x.y\`) and each task's \`verify:<command> → AC-x.y\` line as the source of truth for "done": run the named verify command and treat an \`AC\` as satisfied only when its command passes. Do not emit \`completed\` for the OBJECTIVE while any acceptance criterion is still unmet.`;

export async function runGoal(opts: GoalRunOptionsEx, createSessionFn: (opts: GoalRunOptionsEx) => Promise<GoalSession>): Promise<GoalRunResult> {
  const session = await createSessionFn(opts);
  try {
    return await driveGoalRounds(session, opts);
  } finally {
    await session.lifecycle.dispose();
    // Job teardown for the goal's cwd is the caller's responsibility — the
    // composition root owns the job registry, subagent must not import it.
  }
}

/**
 * Drive the goal loop over an already-created session, without creating or
 * disposing it. `runGoal` owns the session lifecycle; a host escalating the
 * current session can call this directly — the caller owns the lifecycle.
 */
export async function driveGoalRounds(
  session: GoalSession,
  opts: Pick<GoalRunOptionsEx, "objective" | "maxRounds" | "maxStalls" | "goalId" | "resumeFrom" | "onRound" | "onCheckpoint" | "onStall">,
): Promise<GoalRunResult & { goalId: string }> {
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const maxStalls = opts.maxStalls ?? DEFAULT_MAX_STALLS;
  const goalId = opts.goalId ?? createGoalId();
  const sessionId = session.id;
  const cwd = session.cwd;
  const checkpoint = checkpointPath(cwd, sessionId);

  // Scope round and stall counters to this goal id. A new goal always starts
  // at round 1 even if an earlier goal on this session crashed mid-run; only
  // an explicit resume of the same goal carries its prior counters forward.
  let priorRound = 0;
  let priorStalls = 0;
  if (opts.resumeFrom) {
    priorRound = Math.max(0, opts.resumeFrom.round);
    priorStalls = Math.max(0, opts.resumeFrom.stalls);
  } else {
    const persisted = session.history.getHistory?.() ?? session.history.getEvents();
    const priorState = reconstructGoalState(persisted, goalId);
    if (priorState && priorState.status === "running") {
      priorRound = priorState.round;
      priorStalls = priorState.stalls;
    } else {
      // Legacy checkpoint fallback: only rounds tagged with this goal id count.
      const checkpointText = await readCheckpoint(cwd, sessionId).catch(() => null);
      if (checkpointText && lastCheckpointStatusForGoal(checkpointText, goalId) === "running") {
        priorRound = lastCheckpointRoundForGoal(checkpointText, goalId);
      }
    }
  }

  let round = priorRound;
  let status: "completed" | "blocked" | "round_limit" = "round_limit";
  let reason: string | undefined;
  let blockedReason: string | undefined;
  let stalls = priorStalls;
  let lastProgress: boolean | undefined;
  // Lazy spec awareness: only when this project actually has spec artifacts do
  // we bind the goal loop's "done" to acceptance criteria. No specs → [] → the
  // extra clause is never injected, so non-spec projects are unaffected.
  const hasSpec = await listSpecFeatures(cwd, {
    specDirectory: session.meta.getConfig().specDirectory,
  })
    .then((f) => f.length > 0)
    .catch(() => false);

  // Helper: persist the checkpoint block and notify the host callback. The
  // callback receives enough structured detail (goalId, objective, limits,
  // stalls, progress) for the session to append a replayable goal_progress
  // event to the JSONL.
  const fireCheckpoint = async (
    roundIndex: number,
    s: GoalProgressStatus,
    r: string | undefined,
    br: string | undefined,
    extra: { progress?: boolean | undefined; stalls?: number | undefined } = {},
    writeFile = true,
  ): Promise<void> => {
    if (writeFile) {
      try {
        await appendCheckpointRound(cwd, sessionId, roundIndex, s, r, br, goalId);
      } catch (err) {
        process.stderr.write(`[goal] checkpoint append failed: ${(err as Error).message}\n`);
      }
    }
    if (opts.onCheckpoint) {
      try {
        await opts.onCheckpoint({
          goalId,
          objective: opts.objective,
          round: roundIndex,
          status: s,
          maxRounds,
          maxStalls,
          stalls: extra.stalls ?? stalls,
          ...(extra.progress !== undefined ? { progress: extra.progress } : {}),
          reason: r,
          blockedReason: br,
          path: checkpoint,
        });
      } catch {
        /* listener errors are not fatal */
      }
    }
  };

  for (let candidate = priorRound + 1; candidate <= maxRounds; candidate++) {
    round = candidate;
    opts.onRound?.(round, "running");
    await fireCheckpoint(round, "running", undefined, undefined);
    // Watermark the transcript so we can judge THIS round's progress from only
    // the events it appends (writes, successful shell, plan advancement).
    const eventsBefore = session.history.getEvents();
    const beforeCount = eventsBefore.length;
    const completedBefore = completedStepCount(eventsBefore);
    const userText = renderRoundPrompt(round, opts.objective, hasSpec);
    const delivery = await session.turns.prompt(userText, undefined, undefined, { delivery: "queue" });
    // Goal rounds are next-turn work, not mid-run corrections, so they use the
    // explicit queue lane. Wait for it to drain before reading the result,
    // else we'd scan stale output and spin.
    if (delivery === "queued") {
      await session.lifecycle.waitUntilIdle();
    }

    const events = session.history.getEvents();
    const roundEvents = events.slice(beforeCount);
    const lastAssistant = lastAssistantText(events);
    // Dual-channel completion. Trust the structured `goal_status` tool event
    // (format-drift-proof) first; fall back to scanning the assistant text for
    // the `<goal_status>` markers. The last signal this round wins if both are
    // present (the tool already carries its own reason).
    const structured = lastStructuredStatus(roundEvents);
    const found = structured?.status ?? (lastAssistant ? scanForStatus(lastAssistant) : null);
    const madeProgress = roundMadeProgress(roundEvents, completedBefore);
    lastProgress = madeProgress;
    if (found === "completed") {
      status = "completed";
      reason = structured?.reason ?? extractCompletedReason(lastAssistant) ?? "model reported completed";
      await fireCheckpoint(round, "completed", reason, undefined, { progress: madeProgress, stalls });
      break;
    }
    if (found === "blocked") {
      status = "blocked";
      blockedReason = structured?.reason ?? extractBlockedReason(lastAssistant);
      reason = blockedReason ?? "model reported blocked";
      await fireCheckpoint(round, "blocked", reason, blockedReason, { progress: madeProgress, stalls });
      break;
    }

    // No status marker this round: judge progress. A productive round (a write,
    // a successful shell command, a plan step advanced, or a non-empty reply)
    // resets the stall counter; an idle round increments it. After maxStalls
    // consecutive idle rounds, force `blocked` rather than silently burning the
    // remaining rounds — the loop is making no headway on its own.
    if (maxStalls > 0) {
      if (madeProgress) {
        stalls = 0;
      } else {
        stalls++;
        if (opts.onStall) {
          try {
            await opts.onStall({ round, stalls, limit: maxStalls });
          } catch {
            /* listener errors are not fatal */
          }
        }
        if (stalls >= maxStalls) {
          status = "blocked";
          blockedReason =
            `no observable progress for ${stalls} consecutive rounds ` +
            `(no file writes, successful shell, or plan advancement) — stopping ` +
            `rather than burning the remaining rounds`;
          reason = blockedReason;
          await fireCheckpoint(round, "blocked", reason, blockedReason, { progress: madeProgress, stalls });
          break;
        }
      }
    }
    // Persist this round's judged progress/stalls as structured progress so
    // replay reconstructs the counter even without the checkpoint file.
    await fireCheckpoint(round, "running", undefined, undefined, { progress: madeProgress, stalls }, false);
  }

  if (status === "round_limit") {
    reason = `reached maxRounds=${maxRounds} without a status marker`;
    await fireCheckpoint(Math.max(1, round), "round_limit", reason, undefined, {
      ...(lastProgress !== undefined ? { progress: lastProgress } : {}),
      stalls,
    });
  }
  const result: GoalRunResult & { goalId: string } = { status, reason, goalId };
  if (blockedReason) {
    (result as GoalRunResult & { blockedReason?: string | undefined; goalId: string }).blockedReason = blockedReason;
  }
  return result;
}

/** Build the user-text for a given round. Round 1 frames the work; later rounds re-anchor it. */
function renderRoundPrompt(round: number, objective: string, hasSpec = false): string {
  // The spec clause is appended only when this project has spec artifacts, so
  // non-spec runs see exactly the original prompt body.
  const body = hasSpec ? `${goalPromptBody}${goalSpecClause}` : goalPromptBody;
  if (round === 1) {
    return `OBJECTIVE:
${objective}

${body}

This is round 1 of the goal loop. Begin by reading the current plan (likely empty) and either:
- call \`plan\` with \`action: "update"\` to create a first plan, or
- if the task is trivial enough to handle inline (a one-line fix, a single command), do it now and end with \`<goal_status>completed</goal_status>\`.`;
  }
  return `OBJECTIVE (unchanged across rounds):
${objective}

Round ${round} reminder:
${body}

Resume where you left off. If the previous turn ended without a status marker, it means there is still work to do.`;
}

/**
 * Did this round make observable progress? True when the round's events include
 * a successful write/edit tool call, a successful shell command, or the plan's
 * completed-step count rose. Text-only or empty rounds are NOT progress.
 */
function roundMadeProgress(roundEvents: Event[], completedBefore: number): boolean {
  const callNames = new Map<string, string>();
  let maxCompleted = completedBefore;
  for (const e of roundEvents) {
    if (e.type === "tool_call") {
      callNames.set(e.id, e.name);
    } else if (e.type === "tool_result") {
      if (e.isError) continue;
      const name = e.name ?? callNames.get(e.toolCallId) ?? "";
      if (PROGRESS_WRITE_TOOLS.has(name) || PROGRESS_SHELL_TOOLS.has(name)) {
        return true;
      }
    } else if (e.type === "plan") {
      const completed = e.steps.filter((s) => s.status === "completed").length;
      if (completed > maxCompleted) maxCompleted = completed;
    }
  }
  return maxCompleted > completedBefore;
}

/** Completed-step count of the most recent `plan` event, or 0 when none. */
function completedStepCount(events: Event[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "plan") {
      return e.steps.filter((s) => s.status === "completed").length;
    }
  }
  return 0;
}

/** The most recent structured `goal_status` event in this round's events, or
 * null when none. Preferred over scanning assistant text for the markers. */
function lastStructuredStatus(roundEvents: Event[]): { status: "completed" | "blocked"; reason?: string | undefined } | null {
  for (let i = roundEvents.length - 1; i >= 0; i--) {
    const e = roundEvents[i]!;
    if (e.type === "goal_status") {
      return { status: e.status, reason: e.reason };
    }
  }
  return null;
}

function lastAssistantText(events: Event[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant") {
      return e.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("\n");
    }
  }
  return "";
}

function scanForStatus(text: string): "completed" | "blocked" | null {
  for (const re of COMPLETION_MARKERS) {
    const m = re.exec(text);
    if (!m) continue;
    if (m[0].toLowerCase().includes("completed")) return "completed";
    if (m[0].toLowerCase().includes("blocked")) return "blocked";
  }
  return null;
}

function extractBlockedReason(text: string): string | undefined {
  const m = /<goal_blocked_reason>([\s\S]*?)<\/goal_blocked_reason>/i.exec(text);
  if (m && m[1]) return m[1].trim();
  // Fallback: text after the blocked marker, first non-empty line.
  const fb = /<goal_status>blocked<\/goal_status>([\s\S]*)/i.exec(text);
  if (fb && fb[1]) {
    const first = fb[1]
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (first) return first;
  }
  return undefined;
}

function extractCompletedReason(text: string): string | undefined {
  const m = /<goal_completed_summary>([\s\S]*?)<\/goal_completed_summary>/i.exec(text);
  if (m && m[1]) return m[1].trim();
  return undefined;
}
