// Goal-loop trigger supervisor shared by every host that can drive rounds:
// the daemon (server-side live sessions) and the in-process TUI. Owns the
// pending-objective and active-loop bookkeeping plus the idle-trigger
// consume/guard logic; hosts plug in how acceptance, completion, and failure
// are surfaced. Round driving itself stays in `driveGoalRounds`.

import type { GoalRunResult } from "@codepilot/contracts/session.js";
import { createGoalId, driveGoalRounds, type GoalState } from "./goal.js";

/** Host callbacks for surfacing driver state transitions. All optional: a
 * host that only wants the loop mechanics registers nothing. */
export interface GoalLoopHooks {
  onAccepted?(sessionId: string, objective: string, goalId?: string): void;
  onComplete?(sessionId: string, result: GoalRunResult): void;
  onError?(sessionId: string, message: string): void;
}

/** Session surface the driver needs beyond what `driveGoalRounds` consumes:
 * busyness for immediate-start decisions and the progress-emission channel. */
type DrivenSession = Parameters<typeof driveGoalRounds>[0] & {
  turns: {
    isBusy?(): boolean;
  };
  introspection: {
    emitGoalProgress(info: {
      goalId?: string | undefined;
      objective?: string | undefined;
      round: number;
      status: "running" | "completed" | "blocked" | "round_limit";
      maxRounds?: number | undefined;
      maxStalls?: number | undefined;
      stalls?: number | undefined;
      progress?: boolean | undefined;
      reason?: string | undefined;
      blockedReason?: string | undefined;
    }): void | Promise<void>;
  };
};

export interface GoalRequest {
  objective: string;
  maxRounds?: number | undefined;
  maxStalls?: number | undefined;
}

interface PendingGoal extends GoalRequest {
  goalId: string;
  resumeFrom?: { round: number; stalls: number } | undefined;
}

export class GoalLoopDriver {
  private readonly pending = new Map<string, PendingGoal>();
  private readonly active = new Set<string>();
  private readonly activeGoalIds = new Map<string, string>();

  constructor(private readonly hooks: GoalLoopHooks = {}) {}

  /** Record a model-requested goal loop (from the `goal` tool) as pending. Not
   * started here: goal rounds use explicit next-turn queueing, so the driver
   * waits for the triggering turn to settle before `maybeStart` consumes it. */
  record(sessionId: string, req: GoalRequest & { goalId?: string | undefined }): boolean {
    const goalId = req.goalId ?? createGoalId();
    this.pending.set(sessionId, {
      goalId,
      objective: req.objective,
      ...(req.maxRounds ? { maxRounds: req.maxRounds } : {}),
      ...(req.maxStalls !== undefined ? { maxStalls: req.maxStalls } : {}),
    });
    this.hooks.onAccepted?.(sessionId, req.objective, goalId);
    return true;
  }

  /** Queue a goal on a session: start now when idle, else run at the next
   * idle status. A loop already driving keeps running; the pending objective
   * is replaced so the next idle takes the latest ask. */
  queue(session: DrivenSession, req: GoalRequest): { accepted: true; running: boolean } {
    if (this.active.has(session.id)) {
      this.record(session.id, req);
      return { accepted: true, running: true };
    }
    this.record(session.id, req);
    const busy = typeof session.turns.isBusy === "function" && session.turns.isBusy();
    if (!busy) this.maybeStart(session);
    return { accepted: true, running: this.active.has(session.id) };
  }

  /** Resume an unfinished goal from persisted state using its original goal
   * id and counters. Refuses to clobber an already pending/active loop. */
  resume(session: DrivenSession, state: GoalState): boolean {
    if (this.active.has(session.id) || this.pending.has(session.id)) return false;
    this.pending.set(session.id, {
      goalId: state.goalId,
      objective: state.objective,
      ...(state.maxRounds !== undefined ? { maxRounds: state.maxRounds } : {}),
      ...(state.maxStalls !== undefined ? { maxStalls: state.maxStalls } : {}),
      resumeFrom: { round: state.round, stalls: state.stalls },
    });
    const busy = typeof session.turns.isBusy === "function" && session.turns.isBusy();
    if (!busy) this.maybeStart(session);
    return true;
  }

  /** On a turn settling idle: if this session has a pending goal and no loop
   * is driving, consume it and start `driveGoalRounds`. The active guard
   * prevents re-entry — the loop's own prompts produce more idle events. */
  maybeStart(session: DrivenSession): void {
    const sessionId = session.id;
    if (this.active.has(sessionId)) return;
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    this.pending.delete(sessionId);
    this.active.add(sessionId);
    this.activeGoalIds.set(sessionId, pending.goalId);
    void (async () => {
      let outcome: { ok: true; result: GoalRunResult } | { ok: false; message: string } | undefined;
      try {
        const result = await driveGoalRounds(session, {
          objective: pending.objective,
          maxRounds: pending.maxRounds,
          maxStalls: pending.maxStalls,
          goalId: pending.goalId,
          resumeFrom: pending.resumeFrom,
          onCheckpoint: async (info) => {
            const maxRounds = info.maxRounds ?? pending.maxRounds;
            const maxStalls = info.maxStalls ?? pending.maxStalls;
            await session.introspection.emitGoalProgress({
              goalId: info.goalId ?? pending.goalId,
              objective: info.objective ?? pending.objective,
              round: info.round,
              status: info.status,
              ...(maxRounds !== undefined ? { maxRounds } : {}),
              ...(maxStalls !== undefined ? { maxStalls } : {}),
              ...(info.stalls !== undefined ? { stalls: info.stalls } : {}),
              ...(info.progress !== undefined ? { progress: info.progress } : {}),
              ...(info.reason !== undefined ? { reason: info.reason } : {}),
              ...(info.blockedReason !== undefined ? { blockedReason: info.blockedReason } : {}),
            });
          },
        });
        outcome = { ok: true, result };
      } catch (err: unknown) {
        outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
      } finally {
        this.active.delete(sessionId);
        this.activeGoalIds.delete(sessionId);
      }
      if (!outcome) return;
      if (outcome.ok) this.hooks.onComplete?.(sessionId, outcome.result);
      else this.hooks.onError?.(sessionId, outcome.message);
      if (this.pending.has(sessionId)) this.maybeStart(session);
    })();
  }

  /** Drop all driver state for a session. Hosts call this only when the
   * session itself is being disposed, never on a client disconnect. */
  discard(sessionId: string): void {
    this.pending.delete(sessionId);
    this.active.delete(sessionId);
    this.activeGoalIds.delete(sessionId);
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  activeGoalId(sessionId: string): string | undefined {
    return this.activeGoalIds.get(sessionId);
  }

  pendingGoalId(sessionId: string): string | undefined {
    return this.pending.get(sessionId)?.goalId;
  }
}
