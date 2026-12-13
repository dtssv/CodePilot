// Goal-loop trigger supervisor shared by every host that can drive rounds:
// the daemon (server-side live sessions) and the in-process TUI. Owns the
// pending-objective and active-loop bookkeeping plus the idle-trigger
// consume/guard logic; hosts plug in how acceptance, completion, and failure
// are surfaced. Round driving itself stays in `driveGoalRounds`.

import type { GoalRunResult } from "@codepilot/contracts/session.js";
import { driveGoalRounds } from "./goal.js";

/** Host callbacks for surfacing driver state transitions. All optional: a
 * host that only wants the loop mechanics registers nothing. */
export interface GoalLoopHooks {
  onAccepted?(sessionId: string, objective: string): void;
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
      round: number;
      status: "running" | "completed" | "blocked" | "round_limit";
      maxRounds?: number;
      reason?: string;
      blockedReason?: string;
    }): void;
  };
};

export interface GoalRequest {
  objective: string;
  maxRounds?: number;
}

export class GoalLoopDriver {
  private readonly pending = new Map<string, GoalRequest>();
  private readonly active = new Set<string>();

  constructor(private readonly hooks: GoalLoopHooks = {}) {}

  /** Record a model-requested goal loop (from `start_goal`) as pending. Not
   * started here: goal rounds use explicit next-turn queueing, so the driver
   * waits for the triggering turn to settle before `maybeStart` consumes it. */
  record(sessionId: string, req: GoalRequest): boolean {
    this.pending.set(sessionId, {
      objective: req.objective,
      ...(req.maxRounds ? { maxRounds: req.maxRounds } : {}),
    });
    this.hooks.onAccepted?.(sessionId, req.objective);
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

  /** On a turn settling idle: if this session has a pending goal and no loop
   * is driving, consume it and start `driveGoalRounds`. The active set guards
   * re-entry — the loop's own prompts produce more idle events. */
  maybeStart(session: DrivenSession): void {
    const sessionId = session.id;
    if (this.active.has(sessionId)) return;
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    this.pending.delete(sessionId);
    this.active.add(sessionId);
    void driveGoalRounds(session, {
      objective: pending.objective,
      maxRounds: pending.maxRounds,
      onCheckpoint: (info) =>
        session.introspection.emitGoalProgress({
          round: info.round,
          status: info.status,
          maxRounds: pending.maxRounds,
          reason: info.reason,
          blockedReason: info.blockedReason,
        }),
    })
      .then((result) => {
        this.hooks.onComplete?.(sessionId, result);
      })
      .catch((err: unknown) => {
        this.hooks.onError?.(sessionId, err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        this.active.delete(sessionId);
      });
  }

  /** Drop all driver state for a session whose holder detached. Mirrors the
   * previous bare-map ownership: a loop already driving keeps running, but
   * the guard is forgotten with the holder. */
  discard(sessionId: string): void {
    this.pending.delete(sessionId);
    this.active.delete(sessionId);
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }
}
