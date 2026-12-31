// Per-step send-view preparation. Everything between
// "status: running" and the consistency check: mid-turn compaction, send
// budgets, fold/trim view construction, seal-shrink repayment, near-window
// compaction retry, and the provider-only resume nudge.
//
// Pure function over the transcript state: compaction transitions are returned
// as data (`compactedHistory`) for the caller to apply to RunTranscriptState;
// nothing passed in is mutated. The pending provider-only resume nudge is
// consumed at most once (reported, not cleared here).

import { estimateEventTokens } from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens } from "@codepilot/context/tokens.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps, AgentRunInput } from "@codepilot/kernel/agentTypes.js";
import { resolveReasoningReplayPolicy } from "@codepilot/providers/activeProvider.js";
import { buildProviderMessages, type ProviderViewOptions } from "../agentMessages.js";
import { boundProviderProvenance, boundWireModel } from "../providerCall.js";
import { computeSendBudgets, runMidTurnCompaction } from "./compactionGate.js";
import type { SealState } from "./stepDecision.js";

interface PrepareSendViewInput {
  deps: AgentDeps;
  /** Read-only transcript view: never mutated — compaction transitions are
   * reported back in the result instead. */
  history: readonly Event[];
  produced: readonly Event[];
  userText: string;
  userImages: AgentRunInput["images"];
  lastInputTokens: number;
  pendingProviderResume: string | null;
  autoTrigger: number;
  contextWindow: number;
  hardBudget: number;
  policy: {
    calibrationRatio: number;
    hardTrimRatio: number;
    providerInputRatio: number;
  };
  sealLadder: SealState;
}

interface SendViewPreparation {
  providerMessages: ProviderMessage[];
  /** Trailing provider-only messages not present in the event log. */
  providerOnlyTrailing: number;
  sendHardBudget: number;
  /** Reset to 0 when compaction fired this step; unchanged otherwise. */
  lastInputTokens: number;
  /** True when the resume nudge was consumed into the trailing messages. */
  consumedPendingResume: boolean;
  /** Provider-only transforms used to build `providerMessages`; the
   * consistency gate applies the same transforms to its reconstruction. */
  providerViewOptions: ProviderViewOptions;
  /** Compaction transition to apply to the transcript state (mid-turn or
   * near-window): the compacted transcript replaces the history prefix and
   * the produced increment folds into the eviction record. Absent when no
   * compaction fired this step. */
  compactedHistory?: Event[] | undefined;
}

export async function prepareSendView(args: PrepareSendViewInput): Promise<SendViewPreparation> {
  const { deps, userImages, sealLadder } = args;
  const userText = args.userText;
  let lastInputTokens = args.lastInputTokens;
  let history: readonly Event[] = args.history;
  let produced: readonly Event[] = args.produced;
  let compactedHistory: Event[] | undefined;
  const reasoningReplay = resolveReasoningReplayPolicy(deps.provider, capabilitiesForModel(deps.config, boundWireModel(deps, deps.provider))?.reasoningReplay);
  const nativeMode = deps.nativeCompaction === true;

  // Estimate once for both the mid-turn pressure check and the send budget;
  // only compaction changes the history and forces a re-estimate below.
  let estLive = estimateEventTokens([...history, ...produced], estimateTokens, reasoningReplay);
  // Mid-run: summary-compact if the live transcript still presses the window.
  // Native server-side compaction owns prefix rewriting while enabled.
  const midTurn = nativeMode
    ? null
    : await runMidTurnCompaction({
        ...(deps.compactNow ? { compactNow: deps.compactNow } : {}),
        autoCompactEnabled: deps.config.autoCompact !== false,
        history,
        produced,
        lastInputTokens,
        hardTrigger: args.autoTrigger,
        contextWindow: args.contextWindow,
        reasoningReplay,
        transcriptTokens: estLive,
      });
  if (midTurn) {
    history = midTurn.history;
    produced = [];
    compactedHistory = midTurn.history;
    lastInputTokens = 0;
    // Hard trim must account for estimator lag vs gateway tokenizers.
    // Re-estimate after compaction so calibration reflects the new history.
    estLive = estimateEventTokens([...history, ...produced], estimateTokens, reasoningReplay);
  }

  const budgets = computeSendBudgets({
    estLive,
    lastInputTokens,
    hardBudget: args.hardBudget,
    contextWindow: args.contextWindow,
    calibrationRatio: args.policy.calibrationRatio,
    hardTrimRatio: args.policy.hardTrimRatio,
    providerInputRatio: args.policy.providerInputRatio,
  });
  const sendHardBudget = budgets.sendHardBudget;
  const trimBudget = budgets.trimBudget;
  const nearWindow = budgets.nearWindow;
  // Prefer summary compaction over silent mid-history hard-trim when the
  // send view would otherwise rewrite already-cached tool_result bodies.
  let attemptedCompact = false;
  const provenance = boundProviderProvenance(deps, deps.provider);
  const mediaBounds = deps.mediaLimits?.bounds();
  const modelCapabilities = capabilitiesForModel(deps.config, boundWireModel(deps, deps.provider));
  const mediaPolicy = {
    ...(modelCapabilities?.modalities ? { modalities: modelCapabilities.modalities } : {}),
    provider: deps.provider.name,
  };
  const baseViewOptions: ProviderViewOptions = {
    model: provenance.model,
    reasoningReplay,
    mediaPolicy,
    ...(mediaBounds ? { mediaBounds } : {}),
    ...(provenance.provider ? { provider: provenance.provider } : {}),
    ...(provenance.endpoint ? { endpoint: provenance.endpoint } : {}),
  };
  const buildSendView = (budget: number | undefined) =>
    buildProviderMessages(history, produced, userText, userImages, {
      ...baseViewOptions,
      ...(budget !== undefined ? { hardBudget: budget } : {}),
    });
  let providerMessages = nativeMode ? buildSendView(undefined) : buildSendView(trimBudget);
  let providerViewOptions = baseViewOptions;
  // Spend a shrink owed by a sealed size rejection: the follow-up request
  // must be smaller than the one the provider just refused.
  const sealShrinkStep = sealLadder.takeShrinkStep();
  if (sealShrinkStep) {
    const { kind, step } = sealShrinkStep;
    const hardBudgetStep = Math.max(3_000, Math.floor(sendHardBudget * step));
    const latestMediaBounds = deps.mediaLimits?.bounds();
    providerViewOptions = {
      ...baseViewOptions,
      ...(latestMediaBounds ? { mediaBounds: latestMediaBounds } : {}),
      ...(kind === "payload" ? { dropImages: true } : {}),
    };
    providerMessages = buildProviderMessages(history, produced, userText, userImages, {
      ...providerViewOptions,
      hardBudget: hardBudgetStep,
    });
  }
  if (!nativeMode && nearWindow && !attemptedCompact && deps.compactNow && deps.config.autoCompact !== false) {
    // The send-view build above did not mutate the event arrays; reuse its
    // estimate instead of re-scanning the full transcript for the same number.
    if (estLive > trimBudget) {
      attemptedCompact = true;
      try {
        const next = await deps.compactNow({ trigger: "usage-pressure" });
        if (next) {
          history = next;
          produced = [];
          compactedHistory = next;
          lastInputTokens = 0;
          providerViewOptions = baseViewOptions;
          providerMessages = buildSendView(Math.max(sendHardBudget, estimateEventTokens([...history, ...produced], estimateTokens, reasoningReplay) + 1_024));
        }
      } catch {
        /* hard-trim path below still applies */
      }
    }
  }

  // Count of trailing provider-only messages appended below that are
  // intentionally NOT in the event log (resume nudges). The consistency
  // check must skip these — otherwise it reports a false "Role mismatch"
  // because the logged tail ends at the real assistant message while the
  // provider tail ends with this extra `user` nudge.
  let providerOnlyTrailing = 0;
  let consumedPendingResume = false;
  if (args.pendingProviderResume) {
    // Provider-only: transcript keeps the real assistant text; this nudge
    // is not a user message and must not look like one on replay.
    providerMessages.push({
      role: "user",
      content: [{ type: "text", text: args.pendingProviderResume }],
    });
    providerOnlyTrailing++;
    consumedPendingResume = true;
  }

  return {
    providerMessages,
    providerOnlyTrailing,
    sendHardBudget,
    lastInputTokens,
    consumedPendingResume,
    providerViewOptions,
    ...(compactedHistory ? { compactedHistory } : {}),
  };
}
