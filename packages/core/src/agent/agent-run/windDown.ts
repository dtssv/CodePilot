// Turn-budget wind-down and stall-ladder decisions. Pure logic extracted from
// runAgent verbatim: given the turn counters and ladder thresholds, decide
// whether tools lock this turn, what trailing user copy (if any) forces the
// wrap-up, and which steering notices ride the turn's runtime_context.
// No state of its own — the caller owns the counters.

import {
  evaluateStallLadder,
  shouldEmitConsecutiveFailureNotice,
  subagentConclusionShape,
} from "../agent-convergence.js";
import { BUDGET_HANDOFF_RESUME } from "../agent-resume.js";

export interface WindDownInput {
  turn: number;
  /** Lower of maxTurns/convergence slack; Infinity when unbounded. */
  windDownAt: number;
  remainingNudgeAt: number;
  isSubagent: boolean;
  subagentProfile?: "explore" | "plan" | "worker";
  /** True on the one extra synthesis turn granted to a sub-agent at cap. */
  subagentSynthesisBonus: boolean;
  turnsSinceNoProgress: number;
  turnsSinceNoExploration: number;
  consecutiveFailureTurns: number;
  noProgress: { soft: number; strong: number; lock: number };
  noExploration: { soft: number; strong: number; lock: number };
}

export interface WindDownDecision {
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser: string | undefined;
  budgetWarning: boolean;
  /** Steering notices for the turn's runtime_context (never persisted). */
  notices: string[];
}

export function decideWindDown(input: WindDownInput): WindDownDecision {
  let lockToolsThisTurn = false;
  let wrapUpTrailingUser: string | undefined;
  let budgetWarning = false;
  const notices: string[] = [];

  // Turn-budget wind-down: as the run approaches `windDownAt` (lower of
  // maxTurns and the convergence cap), urge synthesis on the last turns. On
  // the final turn hard-disable tool calls (toolChoice:"none") as a backstop
  // — fires even when maxTurns is unlimited.
  // Soft/strong nudges stay in `<runtime_context>`. Tool-lock wrap-up copy
  // goes as a trailing user message so locking does not rewrite the cached
  // prefix — only the suffix + toolChoice change.
  if (Number.isFinite(input.windDownAt) && input.turn > 0) {
    const remaining = input.windDownAt - input.turn;
    // Tiered fixed copy (no per-turn counters) keeps the trailing
    // runtime_context byte-stable across turns in the same wind-down tier;
    // only the tier transition rewrites the tail.
    if (input.subagentSynthesisBonus || remaining <= 1) {
      lockToolsThisTurn = true;
      budgetWarning = true;
      wrapUpTrailingUser = input.isSubagent
        ? "Turn budget reached. Do NOT call any more tools. Write your structured " +
          `conclusion NOW (${subagentConclusionShape(input.subagentProfile)}). ` +
          "Partial-but-synthesized beats stopping mid-exploration. Note " +
          "anything left unverified."
        : BUDGET_HANDOFF_RESUME;
    } else if (remaining <= input.remainingNudgeAt) {
      budgetWarning = true;
      notices.push(
        "A few turns left in the configured budget. Prefer finishing the current plan " +
          "step's deliverable; if you cannot, prepare an honest handoff of remaining work " +
          "rather than a done summary.",
      );
    }
  }

  // Progress-gated stall ladder via {@link evaluateStallLadder}. Tool lock is
  // opt-in (`noProgressLock > 0`) — peers leave the loop unbounded until the
  // model stops; DoomLoop still catches exact-signature spins. Durable
  // progress resets the streak. Notice text is tier-stable (no stall count)
  // so same-tier turns share a cacheable tail.
  const progressTier = evaluateStallLadder(input.turnsSinceNoProgress, {
    soft: input.noProgress.soft,
    strong: input.noProgress.strong,
    lock: input.noProgress.lock,
  });
  if (!lockToolsThisTurn && progressTier === "lock") {
    lockToolsThisTurn = true;
    wrapUpTrailingUser = input.isSubagent
      ? "You have gone many turns without changing any durable state (no writes, edits, " +
        "or sub-agent conclusions) — you are re-checking in circles. Do NOT call any more " +
        `tools. Write your structured conclusion NOW (${subagentConclusionShape(input.subagentProfile)}) ` +
        "from what you already have. Note anything left unverified instead of looping to verify it."
      : BUDGET_HANDOFF_RESUME;
  } else if (!lockToolsThisTurn && progressTier === "strong") {
    notices.push(
      "You have made no durable progress (no writes, edits, or conclusions) for many turns. " +
        "Pick ONE unfinished plan step (or the user's first open issue), make a concrete edit/write " +
        "or ask if blocked — stop re-checking the same ground and stop fanning tools across every " +
        "open issue in the same turn.",
    );
  } else if (!lockToolsThisTurn && progressTier === "soft") {
    notices.push(
      "You have made no durable progress (no writes or edits) for several turns. If you keep " +
        "reading/re-running commands without acting, you are likely spinning — take a concrete " +
        "action on the current in_progress step (edit, write, or ask) rather than gathering more " +
        "evidence or restating every open issue.",
    );
  }

  // Exploration-stall ladder: read-only investigations. Soft/strong urge
  // synthesis; lock is opt-in (`noExplorationLock > 0`) so a long debug
  // session is not force-stopped. Only fires when the write ladder has not
  // already locked.
  const explorationTier = evaluateStallLadder(input.turnsSinceNoExploration, {
    soft: input.noExploration.soft,
    strong: input.noExploration.strong,
    lock: input.noExploration.lock,
  });
  if (!lockToolsThisTurn && explorationTier === "lock") {
    lockToolsThisTurn = true;
    wrapUpTrailingUser = input.isSubagent
      ? "You have read and searched for many turns. Even if each turn turned up something, " +
        "you are past the point of diminishing returns. Do NOT call any more tools. Write " +
        `your structured conclusion NOW (${subagentConclusionShape(input.subagentProfile)}) ` +
        "from what you already have, and note what is still unverified."
      : BUDGET_HANDOFF_RESUME;
  } else if (!lockToolsThisTurn && explorationTier === "strong") {
    notices.push(
      "You have spent many turns reading and searching. Act on ONE unfinished plan step or " +
        "answer from evidence you already have — do not keep gathering, and do not reopen every " +
        "pending issue in this turn without a concrete next deliverable.",
    );
  } else if (!lockToolsThisTurn && explorationTier === "soft") {
    notices.push(
      "You have been exploring for several turns. Make sure each read is still narrowing the " +
        "current in_progress step; if you are circling across multiple issues, pick one hypothesis " +
        "and edit or ask rather than reading more.",
    );
  }

  // Consecutive-failure notice: orthogonal to the progress ladders above.
  // When several turns in a row land only tool errors, retrying the same way
  // is unlikely to work — so steer toward a DIFFERENT approach or an honest
  // blocker report. Deliberately does NOT lock tools (a different operation
  // may well succeed) and is tier-stable (no count embedded) so same-tier
  // turns share a cacheable tail. Suppressed once the tools are being locked
  // anyway, to avoid piling a second directive on the same turn.
  if (
    !lockToolsThisTurn &&
    shouldEmitConsecutiveFailureNotice(input.consecutiveFailureTurns)
  ) {
    notices.push(
      input.isSubagent
        ? "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
          "to work. Change approach — a different tool, path, or command — or, if you are " +
          "genuinely blocked, stop and report the blocker (### Blocker) with what you tried " +
          "and the exact errors, instead of repeating failing calls."
        : "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
          "to work. Step back and change approach — a different tool, path, or command — or, " +
          "if you are genuinely blocked, tell the user what is blocked, what you tried, and " +
          "the exact errors, rather than repeating failing calls.",
    );
  }

  return { lockToolsThisTurn, wrapUpTrailingUser, budgetWarning, notices };
}
