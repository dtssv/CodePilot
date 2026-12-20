// Per-step send-view preparation. Everything between
// "status: running" and the consistency check: mid-turn compaction, send
// budgets, fold/trim view construction, seal-shrink repayment, near-window
// compaction retry, and the provider-only resume nudge.
//
// Pure function over the transcript state: compaction transitions are returned
// as data (`compactedHistory`) for the caller to apply to RunTranscriptState;
// nothing passed in is mutated. The pending provider-only resume nudge is
// consumed at most once (reported, not cleared here).

import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps, AgentRunInput } from "@codepilot/agentkernel/types.js";
import { buildProviderMessages } from "../agent-messages.js";
import { estimateEventTokens } from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import { runMidTurnCompaction, computeSendBudgets } from "./compactionGate.js";
import type { SealLadder } from "./sealLadder.js";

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
  policy: { calibrationRatio: number; hardTrimRatio: number; providerInputRatio: number };
  contextBudget: number | undefined;
  maxUnfoldedToolResults: number | undefined;
  foldStubMemo?: AgentDeps["foldedToolResultStubs"];
  sealLadder: SealLadder;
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
  /** Compaction transition to apply to the transcript state (mid-turn or
   * near-window): the compacted transcript replaces the history prefix and
   * the produced increment folds into the eviction record. Absent when no
   * compaction fired this step. */
  compactedHistory?: Event[];
}

export async function prepareSendView(args: PrepareSendViewInput): Promise<SendViewPreparation> {
  const { deps, userImages, sealLadder } = args;
  const userText = args.userText;
  let lastInputTokens = args.lastInputTokens;
  let history: readonly Event[] = args.history;
  let produced: readonly Event[] = args.produced;
  let compactedHistory: Event[] | undefined;

  // Mid-run: prune old tool bodies first (cheap when under trigger), then
  // summary-compact if the live transcript still presses the window.
  const midTurn = await runMidTurnCompaction({
    ...(deps.pruneNow ? { pruneNow: deps.pruneNow } : {}),
    ...(deps.compactNow ? { compactNow: deps.compactNow } : {}),
    autoCompactEnabled: deps.config.autoCompact !== false,
    history,
    produced,
    lastInputTokens,
    hardTrigger: args.autoTrigger,
    contextWindow: args.contextWindow,
  });
  if (midTurn) {
    history = midTurn.history;
    produced = [];
    compactedHistory = midTurn.history;
    lastInputTokens = 0;
  }

  // Soft-fold + hard-trim for the provider prompt. Fold is silent (no UI
  // notice); hard trim must account for estimator lag vs gateway tokenizers.
  // Re-estimate AFTER any compaction above so the trim calibration reflects the
  // (possibly compacted) history, not the pre-compaction size.
  const estLive = estimateEventTokens([...history, ...produced], estimateTokens);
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
  let foldAttemptedCompact = false;
  const buildSendView = (budget: number) =>
    buildProviderMessages(history, produced, userText, userImages, {
      contextBudget: args.contextBudget,
      hardBudget: budget,
      maxUnfoldedToolResults: args.maxUnfoldedToolResults,
      ...(args.foldStubMemo ? { stubMemo: args.foldStubMemo } : {}),
      onFolded: (foldedCount) => {
        if (foldedCount <= 0) return;
        // Observability only — mid-history fold busts the prompt-cache prefix.
        process.stderr.write(
          `[agent] folded ${foldedCount} tool_result(s) for send budget\n`,
        );
      },
    });
  let providerMessages = buildSendView(trimBudget);
  // Spend a shrink owed by a sealed size rejection: the follow-up request
  // must be smaller than the one the provider just refused.
  const sealShrinkStep = sealLadder.takeShrinkStep();
  if (sealShrinkStep) {
    const { kind, step } = sealShrinkStep;
    const hardBudgetStep = Math.max(3_000, Math.floor(sendHardBudget * step));
    providerMessages =
      kind === "payload"
        ? buildProviderMessages(history, produced, userText, userImages, {
            contextBudget: args.contextBudget,
            hardBudget: hardBudgetStep,
            // Same body-shrink shape as the payload ladder: fold every tool
            // result and drop inline images from the send view.
            maxUnfoldedToolResults: 0,
            dropImages: true,
            ...(args.foldStubMemo ? { stubMemo: args.foldStubMemo } : {}),
          })
        : buildProviderMessages(history, produced, userText, userImages, {
            contextBudget: args.contextBudget,
            hardBudget: hardBudgetStep,
            maxUnfoldedToolResults: args.maxUnfoldedToolResults,
            ...(args.foldStubMemo ? { stubMemo: args.foldStubMemo } : {}),
          });
  }
  if (
    nearWindow &&
    !foldAttemptedCompact &&
    deps.compactNow &&
    deps.config.autoCompact !== false
  ) {
    // Re-estimate: if hard-trim would fire, compact first then rebuild.
    const estAfter = estimateEventTokens([...history, ...produced], estimateTokens);
    if (estAfter > trimBudget) {
      foldAttemptedCompact = true;
      try {
        const next = await deps.compactNow({ trigger: "usage-pressure" });
        if (next) {
          history = next;
          produced = [];
          compactedHistory = next;
          lastInputTokens = 0;
          providerMessages = buildSendView(
            Math.max(sendHardBudget, estimateEventTokens([...history, ...produced], estimateTokens) + 1_024),
          );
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
    providerMessages.push({ role: "user", content: [{ type: "text", text: args.pendingProviderResume }] });
    providerOnlyTrailing++;
    consumedPendingResume = true;
  }

  return {
    providerMessages,
    providerOnlyTrailing,
    sendHardBudget,
    lastInputTokens,
    consumedPendingResume,
    ...(compactedHistory ? { compactedHistory } : {}),
  };
}
