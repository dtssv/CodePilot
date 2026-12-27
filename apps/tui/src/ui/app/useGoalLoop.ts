// Goal-loop control: the host owns pending model-requested loops and round
// driving. The TUI only requests a manual /goal over RPC.

import type { SessionPublic } from "@codepilot/core";
import React from "react";
import { tuiEngineRpc } from "../../engineRpc.js";
import { t } from "../../i18n.js";
import type { SessionController } from "../controller.js";
import type { TuiAction } from "../stateCore.js";

export interface GoalLoopCtx {
  controller: SessionController;
  cwd: string;
  sessionId: string;
  dispatch: React.Dispatch<TuiAction>;
}

export function useGoalLoop(ctx: GoalLoopCtx): {
  recordPendingGoal: (sid: string, req: { objective: string; maxRounds?: number }) => boolean;
  maybeStartGoalLoop: (sess: SessionPublic) => void;
  runGoal: (objective: string) => Promise<void>;
} {
  const { controller, cwd, sessionId, dispatch } = ctx;

  const recordPendingGoal = React.useCallback((_sid: string, _req: { objective: string; maxRounds?: number }): boolean => {
    return true;
  }, []);

  const maybeStartGoalLoop = React.useCallback((_sess: SessionPublic): void => {
    // The protocol server drives pending goal rounds when the live session idles.
  }, []);

  const runGoal = React.useCallback(
    async (objective: string) => {
      dispatch({ type: "set-notice", text: `Goal started: ${objective}` });
      try {
        if (controller.kind === "mock") {
          const r = await controller.runGoal({ objective, cwd });
          dispatch({
            type: "set-notice",
            text: `Goal ${r.status}${r.reason ? `: ${r.reason}` : ""}`,
          });
          return;
        }
        const accepted = await tuiEngineRpc().runGoal(sessionId, objective);
        dispatch({
          type: "set-notice",
          text: accepted.running ? t("Goal running") : t("Goal queued until the current turn finishes"),
        });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Goal failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [controller, cwd, dispatch, sessionId],
  );
  return { recordPendingGoal, maybeStartGoalLoop, runGoal };
}
