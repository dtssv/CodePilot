// Mid-turn compaction orchestration and send-budget calibration, extracted
// verbatim from runAgent. Two pieces:
//
// - runMidTurnCompaction: summary-compact trigger. Failures are best-effort
//   because the hard-trim send path still guards the request.
// - computeSendBudgets: pure calculation of the per-request hard budget,
//   calibrated by the estimator-to-provider ratio once real usage arrives.

import { estimateEventTokens, midRunCompactPressure } from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import type { ReasoningReplayPolicy } from "@codepilot/contracts/chatProvider.js";
import type { CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";

interface MidTurnCompactionArgs {
  compactNow?: ((opts?: { trigger?: CompactionDiagnosticTrigger | undefined }) => Promise<Event[] | null>) | undefined;
  autoCompactEnabled: boolean;
  history: readonly Event[];
  produced: readonly Event[];
  lastInputTokens: number;
  hardTrigger: number;
  contextWindow: number;
  reasoningReplay?: ReasoningReplayPolicy | undefined;
  /** Precomputed estimate of history+produced; skips a duplicate full scan. */
  transcriptTokens?: number | undefined;
}

/** Run the turn-top summary-compact trigger. Returns the replacement history
 * when compaction applied (the caller then clears `produced` and resets
 * the calibration baseline), or null when nothing fired. */
export async function runMidTurnCompaction(args: MidTurnCompactionArgs): Promise<{ history: Event[] } | null> {
  let applied: Event[] | null = null;

  // Summary-compact if the live transcript still presses the window. Matches
  // session maybeCompact: transcript vs hardTrigger; provider input vs full
  // contextWindow (usage already includes system — do not add systemReserve
  // here or compare against hardBudget).
  if (args.compactNow && args.autoCompactEnabled) {
    const hist = args.history;
    const prod = args.produced;
    const transcriptTokens = args.transcriptTokens ?? estimateEventTokens([...hist, ...prod], estimateTokens, args.reasoningReplay);
    const pressure = midRunCompactPressure({
      transcriptTokens,
      lastInputTokens: args.lastInputTokens,
      hardTrigger: args.hardTrigger,
      contextWindow: args.contextWindow,
    });
    if (pressure) {
      try {
        const next = await args.compactNow({ trigger: "mid-turn" });
        if (next) applied = next;
      } catch {
        /* best-effort; hard trim below still guards the request */
      }
    }
  }

  return applied ? { history: applied } : null;
}

export interface SendBudgetArgs {
  /** Estimated tokens of the live (possibly compacted) transcript. */
  estLive: number;
  /** Last provider-reported input size; 0 before the first real usage. */
  lastInputTokens: number;
  hardBudget: number;
  contextWindow: number;
  calibrationRatio: number;
  hardTrimRatio: number;
  providerInputRatio: number;
}

interface SendBudgets {
  sendHardBudget: number;
  trimBudget: number;
  nearWindow: boolean;
}

/** Compute the send budgets for one provider request. Pure: re-estimation and
 * compaction decisions stay with the caller. */
export function computeSendBudgets(args: SendBudgetArgs): SendBudgets {
  // Hard trim must account for estimator lag vs gateway tokenizers.
  let sendHardBudget: number = args.hardBudget;
  if (args.lastInputTokens > 0 && args.estLive > 0) {
    const ratio = args.lastInputTokens / args.estLive;
    if (ratio > args.calibrationRatio) {
      sendHardBudget = Math.max(4_000, Math.floor(args.hardBudget / ratio));
    }
  } else {
    // No calibration yet — keep headroom; heuristic under-counts CJK/tools.
    sendHardBudget = Math.max(4_000, Math.floor(args.hardBudget * args.hardTrimRatio));
  }
  // Under the auto-compact band, raise the trim ceiling so the send view
  // stays stable and summary compaction shrinks instead of a hard-trim
  // rewriting the cached prefix.
  const nearWindow = args.lastInputTokens <= 0 || args.lastInputTokens >= Math.floor(args.contextWindow * args.providerInputRatio);
  const trimBudget = nearWindow ? sendHardBudget : Math.max(sendHardBudget, args.estLive + 1_024);
  return { sendHardBudget, trimBudget, nearWindow };
}
