// Turn-budget wind-down and stall-ladder decisions: detectors emit signals,
// one arbiter decides lock/notice. The caller owns the counters.

import { evaluateStallLadder, PLAN_STALL_NOTICE, shouldEmitConsecutiveFailureNotice } from "../agentConvergence.js";
import { BUDGET_HANDOFF_RESUME } from "../agentResume.js";
import { arbitrateStallSignals, type StallSignal } from "./stallArbiter.js";

export interface WindDownInput {
  turn: number;
  /** Lower of maxTurns/convergence slack; Infinity when unbounded. */
  windDownAt: number;
  remainingNudgeAt: number;
  isSubagent: boolean;
  subagentProfile?: "explore" | "plan" | "worker" | undefined;
  /** True on the one extra synthesis turn granted to a sub-agent at cap. */
  subagentSynthesisBonus: boolean;
  turnsSinceNoProgress: number;
  turnsSinceNoExploration: number;
  consecutiveFailureTurns: number;
  noProgress: { soft: number; strong: number; lock: number };
  noExploration: { soft: number; strong: number; lock: number };
  doomLoopNotice?: string | undefined;
  planStalled?: boolean | undefined;
}

interface WindDownDecision {
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser: string | undefined;
  budgetWarning: boolean;
  /** Steering notices for the turn's runtime_context (never persisted). */
  notices: string[];
}

function collectStallSignals(input: WindDownInput): StallSignal[] {
  const signals: StallSignal[] = [];

  if (Number.isFinite(input.windDownAt) && input.turn > 0) {
    const remaining = input.windDownAt - input.turn;
    if (input.subagentSynthesisBonus || remaining <= 1) {
      signals.push({
        kind: "budget_lock",
        lock: true,
        wrapUp: input.isSubagent
          ? "Turn budget reached. Do NOT call any more tools. Write your conclusion " +
            "NOW — what you did, what you found, what is still unverified. " +
            "Partial-but-synthesized beats stopping mid-exploration. Note " +
            "anything left unverified."
          : BUDGET_HANDOFF_RESUME,
      });
    } else if (remaining <= input.remainingNudgeAt) {
      signals.push({
        kind: "budget_warning",
        lock: false,
        notice:
          "A few turns left in the configured budget. Prefer finishing the current plan " +
          "step's deliverable; if you cannot, prepare an honest handoff of remaining work " +
          "rather than a done summary.",
      });
    }
  }

  const progressTier = evaluateStallLadder(input.turnsSinceNoProgress, {
    soft: input.noProgress.soft,
    strong: input.noProgress.strong,
    lock: input.noProgress.lock,
  });
  if (progressTier === "lock") {
    signals.push({
      kind: "progress_lock",
      lock: true,
      wrapUp: input.isSubagent
        ? "You have gone many turns without changing any durable state (no writes, edits, " +
          "or sub-agent conclusions) — you are re-checking in circles. Do NOT call any more " +
          "tools. Write your conclusion NOW from what you already have — what you did, " +
          "what you found. Note anything left unverified instead of looping to verify it."
        : BUDGET_HANDOFF_RESUME,
    });
  } else if (progressTier === "strong") {
    signals.push({
      kind: "progress_strong",
      lock: false,
      notice:
        "You have made no durable progress (no writes, edits, or conclusions) for many turns. " +
        "Pick ONE unfinished plan step (or the user's first open issue), make a concrete edit/write " +
        "or ask if blocked — stop re-checking the same ground and stop fanning tools across every " +
        "open issue in the same turn.",
    });
  } else if (progressTier === "soft") {
    signals.push({
      kind: "progress_soft",
      lock: false,
      notice:
        "You have made no durable progress (no writes or edits) for several turns. If you keep " +
        "reading/re-running commands without acting, you are likely spinning — take a concrete " +
        "action on the current in_progress step (edit, write, or ask) rather than gathering more " +
        "evidence or restating every open issue.",
    });
  }

  const explorationTier = evaluateStallLadder(input.turnsSinceNoExploration, {
    soft: input.noExploration.soft,
    strong: input.noExploration.strong,
    lock: input.noExploration.lock,
  });
  if (explorationTier === "lock") {
    signals.push({
      kind: "exploration_lock",
      lock: true,
      wrapUp: input.isSubagent
        ? "You have read and searched for many turns. Even if each turn turned up something, " +
          "you are past the point of diminishing returns. Do NOT call any more tools. Write " +
          "your conclusion NOW from what you already have — what you did, what you " +
          "found — and note what is still unverified."
        : BUDGET_HANDOFF_RESUME,
    });
  } else if (explorationTier === "strong") {
    signals.push({
      kind: "exploration_strong",
      lock: false,
      notice:
        "You have spent many turns reading and searching. Act on ONE unfinished plan step or " +
        "answer from evidence you already have — do not keep gathering, and do not reopen every " +
        "pending issue in this turn without a concrete next deliverable.",
    });
  } else if (explorationTier === "soft") {
    signals.push({
      kind: "exploration_soft",
      lock: false,
      notice:
        "You have been exploring for several turns. Make sure each read is still narrowing the " +
        "current in_progress step; if you are circling across multiple issues, pick one hypothesis " +
        "and edit or ask rather than reading more.",
    });
  }

  if (input.doomLoopNotice) {
    signals.push({
      kind: "doom_loop",
      lock: false,
      notice: input.doomLoopNotice,
    });
  }

  if (input.planStalled) {
    signals.push({
      kind: "plan_stall",
      lock: false,
      notice: PLAN_STALL_NOTICE,
    });
  }

  if (shouldEmitConsecutiveFailureNotice(input.consecutiveFailureTurns)) {
    signals.push({
      kind: "consecutive_failure",
      lock: false,
      notice: input.isSubagent
        ? "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
          "to work. Change approach — a different tool, path, or command — or, if you are " +
          "genuinely blocked, stop and report the blocker with what you tried " +
          "and the exact errors, instead of repeating failing calls."
        : "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
          "to work. Step back and change approach — a different tool, path, or command — or, " +
          "if you are genuinely blocked, tell the user what is blocked, what you tried, and " +
          "the exact errors, rather than repeating failing calls.",
    });
  }

  return signals;
}

export function decideWindDown(input: WindDownInput): WindDownDecision {
  return arbitrateStallSignals(collectStallSignals(input));
}
