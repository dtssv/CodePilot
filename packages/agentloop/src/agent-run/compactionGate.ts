// Mid-turn compaction orchestration and send-budget calibration, extracted
// verbatim from runAgent. Two pieces:
//
// - runMidTurnCompaction: prune-then-compact trigger logic. Both may apply in
//   sequence within one turn (compact estimates pressure on the post-prune
//   view); all failures are best-effort because the hard-trim send path still
//   guards the request.
// - computeSendBudgets: pure calculation of the per-request hard budget,
//   calibrated by the estimator-to-provider ratio once real usage arrives.

import type { CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import {
  estimateEventTokens,
  midRunCompactPressure,
} from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";

interface MidTurnCompactionArgs {
  pruneNow?: () => Promise<Event[] | null>;
  compactNow?: (opts?: { trigger?: CompactionDiagnosticTrigger }) => Promise<Event[] | null>;
  autoCompactEnabled: boolean;
  history: readonly Event[];
  produced: readonly Event[];
  lastInputTokens: number;
  hardTrigger: number;
  contextWindow: number;
}

/** Run the turn-top prune/compact triggers. Returns the replacement history
 * when either trigger applied (the caller then clears `produced` and resets
 * the calibration baseline), or null when nothing fired. */
export async function runMidTurnCompaction(
  args: MidTurnCompactionArgs,
): Promise<{ history: Event[] } | null> {
  let applied: Event[] | null = null;

  // Prune old tool bodies first (cheap when under trigger).
  if (args.pruneNow) {
    try {
      const next = await args.pruneNow();
      if (next) applied = next;
    } catch {
      /* best-effort */
    }
  }

  // Summary-compact if the live transcript still presses the window. Matches
  // session maybeCompact: transcript vs hardTrigger; provider input vs full
  // contextWindow (usage already includes system — do not add systemReserve
  // here or compare against hardBudget).
  if (args.compactNow && args.autoCompactEnabled) {
    // After a prune applied, `produced` is conceptually empty: pressure is
    // estimated on the replacement history alone, as the inline flow did.
    const hist = applied ?? args.history;
    const prod = applied ? [] : args.produced;
    const transcriptTokens = estimateEventTokens([...hist, ...prod], estimateTokens);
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
  const nearWindow =
    args.lastInputTokens <= 0 ||
    args.lastInputTokens >= Math.floor(args.contextWindow * args.providerInputRatio);
  const trimBudget = nearWindow
    ? sendHardBudget
    : Math.max(sendHardBudget, args.estLive + 1_024);
  return { sendHardBudget, trimBudget, nearWindow };
}
