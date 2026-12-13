// Goal-loop control extracted from App.tsx: recording model-requested goal
// loops, starting them when the session goes idle, and the manual /goal
// entry point. One concept: the lifecycle of an autonomous goal loop.
// useCallback dependency arrays are verbatim from App.tsx — closure
// semantics unchanged by construction.

import React from "react";
import { GoalLoopDriver, type SessionPublic } from "@codepilot/core";
import type { SessionController } from "../controller.js";
import type { TuiAction } from "../stateCore.js";

export interface GoalLoopCtx {
  controller: SessionController;
  cwd: string;
  dispatch: React.Dispatch<TuiAction>;
}

export function useGoalLoop(ctx: GoalLoopCtx): {
  recordPendingGoal: (sid: string, req: { objective: string; maxRounds?: number }) => boolean;
  maybeStartGoalLoop: (sess: SessionPublic) => void;
  runGoal: (objective: string) => Promise<void>;
} {
  const { controller, cwd, dispatch } = ctx;
  const driverRef = React.useRef<GoalLoopDriver | null>(null);
  if (!driverRef.current) {
    driverRef.current = new GoalLoopDriver({
      onAccepted: (_sid, objective) =>
        dispatch({ type: "set-notice", text: `Goal loop requested: ${objective}` }),
      onComplete: (_sid, r) =>
        dispatch({
          type: "set-notice",
          text: `Goal ${r.status}${r.reason ? `: ${r.reason}` : ""}`,
        }),
      onError: (_sid, message) =>
        dispatch({ type: "set-notice", text: `Goal failed: ${message}` }),
    });
  }

 // Record a model-requested goal loop (from `start_goal`). Not started here:
 // Goal loops use explicit next-turn queueing, so we wait for the triggering turn
 // to settle. Returning true tells the tool the host accepted.
  const recordPendingGoal = React.useCallback(
    (sid: string, req: { objective: string; maxRounds?: number }): boolean => {
      return driverRef.current!.record(sid, req);
    },
    [],
  );


 // consume it and drive rounds. The loop's own prompts produce more idle
 // On idle: if this session has a pending goal and no loop is already driving,
 // consume it and drive rounds. The loop's own prompts produce more idle
 // events, but `activeGoalLoops` guards re-entry so we drive one loop at a time.
  const maybeStartGoalLoop = React.useCallback(
    (sess: SessionPublic): void => {
      driverRef.current!.maybeStart(sess);
    },
    [],
  );

  const runGoal = React.useCallback(
    async (objective: string) => {
      dispatch({ type: "set-notice", text: `Goal started: ${objective}` });
      try {
        if (controller.kind === "remote") {
          dispatch({ type: "set-notice", text: "Goals run in-process only — start the TUI with --local." });
          return;
        }
        const r =
          controller.kind === "mock"
            ? await controller.runGoal({ objective, cwd })
            : await controller.core
            .runGoal({ objective, cwd }, controller.core.createSession)
            .finally(() => controller.core.killAllJobs().catch(() => {}));
        dispatch({
          type: "set-notice",
          text: `Goal ${r.status}${r.reason ? `: ${r.reason}` : ""}`,
        });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Goal failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [controller, cwd],
  );
  return { recordPendingGoal, maybeStartGoalLoop, runGoal };
}
