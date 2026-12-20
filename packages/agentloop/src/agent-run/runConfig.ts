// Pure resolution of a run's static configuration: turn ceilings, convergence
// thresholds, token budgets, and the compaction policy — everything derivable
// from `deps` alone before the first turn starts. Extracted from the agent
// loop so the loop body only carries mutable per-turn state.

import {
  asSendHardBudget,
  resolveCompactionPolicy,
} from "@codepilot/context/compaction.js";
import {
  capabilitiesForModel,
  estimateTokens,
  lookupContextWindow,
} from "@codepilot/context/tokens.js";
import {
  CONVERGENCE_HARD_SLACK,
  DEFAULT_CONVERGENCE_CAP,
  DEFAULT_REMAINING_NUDGE_AT,
  NO_EXPLORATION_LOCK_TURNS,
  NO_EXPLORATION_SOFT_TURNS,
  NO_EXPLORATION_STRONG_TURNS,
  NO_PROGRESS_LOCK_TURNS,
  NO_PROGRESS_SOFT_TURNS,
  NO_PROGRESS_STRONG_TURNS,
} from "../agent-convergence.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { boundProviderCall, boundWireModel } from "../providerCall.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";

interface ResolvedRunConfig {
  maxTurns: number;
  /** Session cost/token ceilings, Infinity when uncapped. */
  maxCostUSD: number;
  maxTokens: number;
  /** Raw configured ceiling before 0/unset → infinity normalization. */
  configuredMax: number | undefined;
  convergenceCap: number;
  windDownAt: number;
  hardSlack: number;
  noProgressSoft: number;
  noProgressStrong: number;
  noProgressLock: number;
  noExplorationSoft: number;
  noExplorationStrong: number;
  noExplorationLock: number;
  remainingNudgeAt: number;
  agentMode: AgentMode;
  turnRetries: number;
  contextWindow: number;
  hardBudget: number;
  autoTrigger: number;
  policy: ReturnType<typeof resolveCompactionPolicy>;
  contextBudget: number | undefined;
  maxUnfoldedToolResults: number | undefined;
  foldStubMemo: AgentDeps["foldedToolResultStubs"];
  planStallTurns: number;
}

export function resolveRunConfig(deps: AgentDeps): ResolvedRunConfig {
  // Unset / 0 → unlimited. Abnormal loops are handled by DoomLoopDetector +
  // cancel, not by a small turn ceiling.
  const configuredMax = deps.maxTurns ?? deps.config.maxTurns;
  const maxTurns =
    configuredMax === undefined || configuredMax === 0 ? Number.POSITIVE_INFINITY : configuredMax;
  const rawCostCap = deps.config.maxCostUSD;
  const maxCostUSD = rawCostCap === undefined || rawCostCap === 0 ? Number.POSITIVE_INFINITY : rawCostCap;
  const rawTokenCap = deps.config.maxTotalTokens;
  const maxTokens = rawTokenCap === undefined || rawTokenCap === 0 ? Number.POSITIVE_INFINITY : rawTokenCap;
  // Soft convergence ceiling (opt-in). Default DEFAULT_CONVERGENCE_CAP is 0
  // (off) — the loop stays unbounded by default. Set convergence.cap to wind down
  // and disable tools on the final turn. Precedence: deps → convergence.cap →
  // convergenceCap → DEFAULT_CONVERGENCE_CAP.
  const cv = deps.config.convergence;
  // Resolve unset → DEFAULT (0 = off). Explicit 0 and DEFAULT both mean
  // unlimited — never leave a numeric 0 in `windDownAt` (that would lock
  // tools on turn 0).
  const resolvedConvergenceCap =
    deps.convergenceCap ?? cv?.cap ?? deps.config.convergenceCap ?? DEFAULT_CONVERGENCE_CAP;
  const convergenceCap =
    resolvedConvergenceCap === 0 ? Number.POSITIVE_INFINITY : resolvedConvergenceCap;
  // The turn at which wind-down (honest handoff + toolChoice:"none") begins.
  // Whichever ceiling is lower governs; both can be unlimited.
  const windDownAt = Math.min(maxTurns, convergenceCap);
  // Resolved convergence / no-progress thresholds (config overlaid on the
  // built-in constants).
  const hardSlack = cv?.hardSlack ?? CONVERGENCE_HARD_SLACK;
  const noProgressSoft = cv?.noProgressSoft ?? NO_PROGRESS_SOFT_TURNS;
  const noProgressStrong = cv?.noProgressStrong ?? NO_PROGRESS_STRONG_TURNS;
  // 0 = off (default): soft/strong nudges only until explicitly enabled.
  const noProgressLock = cv?.noProgressLock ?? NO_PROGRESS_LOCK_TURNS;
  const noExplorationSoft = cv?.noExplorationSoft ?? NO_EXPLORATION_SOFT_TURNS;
  const noExplorationStrong = cv?.noExplorationStrong ?? NO_EXPLORATION_STRONG_TURNS;
  const noExplorationLock = cv?.noExplorationLock ?? NO_EXPLORATION_LOCK_TURNS;
  const remainingNudgeAt = cv?.remainingNudgeAt ?? DEFAULT_REMAINING_NUDGE_AT;
  const agentMode: AgentMode = deps.agentMode ?? "agent";
  // Plan mode exists to produce a plan, not to execute — so nudge it toward
  // synthesis sooner (3 stalled turns) than a full agent run (4). Chat mode
  // has no plan to stall on.
  const planStallTurns = agentMode === "plan" ? 3 : 4;

  const turnRetries = deps.config.turnRetries ?? 2;
  // Context limits follow the physical model the virtual selection dispatches
  // to — routing is deterministic per effort, so one resolution covers the run.
  const preparedCall = boundProviderCall(deps, deps.provider);
  const wireModel = boundWireModel(deps, deps.provider);
  const configuredCapabilities = preparedCall ? undefined : capabilitiesForModel(deps.config, wireModel);
  const modelWindow = lookupContextWindow(
    wireModel,
    undefined,
    configuredCapabilities,
  );
  const contextWindow = deps.config.contextWindow ?? preparedCall?.contextWindow ?? modelWindow.contextWindow;
  const maxOutputTokens = preparedCall?.defaults.maxOutputTokens ?? modelWindow.maxOutputTokens;
  const systemReserve =
    estimateTokens(deps.systemPrompt?.staticPrefix ?? "") +
    estimateTokens(deps.systemPrompt?.stableContext ?? deps.systemPrompt?.dynamicSuffix ?? "") +
    estimateTokens(deps.systemPrompt?.volatileSuffix ?? "");
  const outputReserve = Math.max(
    1_024,
    deps.config.maxTokens ?? maxOutputTokens ?? 8_192,
  );
  // Hard send ceiling: configured window minus system prompt + output headroom.
  // Bounds a SINGLE request's prompt only — never use this as the history
  // compaction trigger (provider usage already includes the system prompt).
  const hardBudget = asSendHardBudget(
    Math.max(4_000, contextWindow - systemReserve - outputReserve - 1_024),
  );
  // Same policy as session `maybeCompact`. `hardTrigger` is branded separately
  // from `hardBudget` so a send ceiling cannot be min()'d into the compact gate.
  const policy = resolveCompactionPolicy({
    window: contextWindow,
    thresholdFraction: deps.config.compactionThreshold,
    maxTokens: deps.config.maxTokens,
    maxOutputTokens,
    ...(configuredCapabilities?.autoCompactScope?.triggerTokens !== undefined
      ? { triggerTokens: configuredCapabilities.autoCompactScope.triggerTokens }
      : {}),
  });
  // Unknown window: no finite estimate-based trigger exists — the generic
  // fallback sizes output headroom but must never compress a window nobody
  // stated (a 1M model would compact at the 200k default). Reactive forced
  // compaction after a provider rejection is unaffected.
  const knownWindow =
    (typeof deps.config.contextWindow === "number" && deps.config.contextWindow > 0) ||
    (preparedCall ? preparedCall.contextWindow != null : configuredCapabilities?.contextWindow != null);
  const autoTrigger = knownWindow
    ? policy.hardTrigger
    : (Number.MAX_SAFE_INTEGER as typeof policy.hardTrigger);
  // Soft escalate (`maxContextTokens`) and count-fold
  // (`maxToolResultsInContext`) are opt-in: both rewrite mid-history and bust
  // the prompt-cache prefix. Default rewrites nothing but a hard trim / summary.
  const softConfigured = deps.config.maxContextTokens;
  const contextBudget =
    softConfigured !== undefined && softConfigured > 0
      ? Math.max(8_000, Math.min(hardBudget, softConfigured))
      : undefined;
  const maxUnfoldedToolResults = deps.config.maxToolResultsInContext;

  return {
    maxTurns,
    maxCostUSD,
    maxTokens,
    configuredMax,
    convergenceCap,
    windDownAt,
    hardSlack,
    noProgressSoft,
    noProgressStrong,
    noProgressLock,
    noExplorationSoft,
    noExplorationStrong,
    noExplorationLock,
    remainingNudgeAt,
    agentMode,
    turnRetries,
    contextWindow,
    hardBudget,
    autoTrigger,
    policy,
    contextBudget,
    maxUnfoldedToolResults,
    foldStubMemo: deps.foldedToolResultStubs,
    planStallTurns,
  };
}
