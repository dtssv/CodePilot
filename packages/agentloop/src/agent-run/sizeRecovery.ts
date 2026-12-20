import type { Event } from "@codepilot/contracts/events.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { isInvalidThinkingSignatureError } from "@codepilot/providers/transientError.js";
import type { createAttemptRegenerationPreparer } from "./attemptRegeneration.js";
import { tryRegenerationRetry } from "./attemptRecovery.js";
import type { AttemptExtra, AttemptOutcome } from "./attemptEvents.js";

// Pure size-recovery policy for provider rejections caused by request size.

import { shrinkStepsFor, type ShrinkCause } from "../agent-resume.js";
import type { ProviderFailureKind } from "@codepilot/providers/transientError.js";

/** Size recovery action for one failed attempt. */
type AttemptSizeRecovery =
  | { kind: "none" }
  | { kind: "payload-shrink"; step: number }
  | { kind: "overflow-shrink"; step: number; compact: boolean }
  | { kind: "token-budget-reset" };

interface AttemptSizeRecoveryInput {
  failureKind: ProviderFailureKind;
  payloadAttempt: number;
  overflowAttempt: number;
  /** Whether overflow recovery may use one emergency compaction. */
  emergencyCompactionEnabled: boolean;
  /** Whether the host supplied compactNow. */
  compactNowAvailable: boolean;
  /** Whether this turn already ran the one overflow compaction. */
  overflowCompacted: boolean;
  /** Whether the host can install a zero-cost budget boundary. */
  tokenBudgetResetAvailable?: boolean;
  /** Whether this turn already used the final budget-reset fallback. */
  tokenBudgetResetUsed?: boolean;
}

function shrinkAction(cause: ShrinkCause, attempt: number): number | null {
  const steps = shrinkStepsFor(cause);
  return attempt < steps.length ? steps[attempt]! : null;
}

/**
 * Pick the next bounded size-shrink action. Payload rejection takes precedence
 * over token-overflow handling; both ladders are finite so a provider that
 * keeps rejecting the request cannot loop forever.
 */
export function decideAttemptSizeRecovery(
  input: AttemptSizeRecoveryInput,
): AttemptSizeRecovery {
  if (input.failureKind === "payload_too_large") {
    const step = shrinkAction("payload", input.payloadAttempt);
    return step === null ? { kind: "none" } : { kind: "payload-shrink", step };
  }

  if (input.failureKind === "context_overflow") {
    const step = shrinkAction("overflow", input.overflowAttempt);
    if (step !== null) {
      return {
        kind: "overflow-shrink",
        step,
        compact:
          input.emergencyCompactionEnabled &&
          !input.overflowCompacted &&
          input.compactNowAvailable,
      };
    }
    if (input.tokenBudgetResetAvailable === true && input.tokenBudgetResetUsed !== true) {
      return { kind: "token-budget-reset" };
    }
  }

  return { kind: "none" };
}

/** Mutable loop-carried counters of the size/validity recovery ladder. */
export interface SizeRecoveryState {
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  overflowCompacted: boolean;
  tokenBudgetReset: boolean;
}

/** Execute the size/validity recovery ladder for one failed attempt:
 * signature-invalid reasoning strip first (a deterministic wire-validity
 * failure, not a size problem — reasoning signatures bind to the exact
 * request prefix they were minted under, so once the tool list, system
 * prompt, or earlier history shifts mid-session the replay is a guaranteed
 * 400 on every retry; the transcript keeps the blocks, only the wire loses
 * them), then the payload byte-size shrink (fold every tool result, drop
 * inline images — compaction would not help a size rejection), then the
 * context-overflow shrink (first overflow compacts once, later overflows
 * tighten the budget — the history is already summarised). Each ladder is
 * bounded so a model that keeps failing cannot loop forever.
 * Counters mutate in place; returns the regenerated messages when a branch
 * fired, undefined when the failure falls through to transient handling. */
export async function executeSizeRecovery(args: {
  failureKind: NonNullable<AttemptExtra["failureKind"]>;
  sawError: string;
  state: SizeRecoveryState;
  prepareRegeneration: ReturnType<typeof createAttemptRegenerationPreparer>;
  sendHardBudget: number;
  emitAux: (e: Event) => Promise<void>;
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>;
  attempt: number;
  turnRetries: number;
  emergencyCompactionEnabled: boolean;
  compactNow: AgentDeps["compactNow"];
  resetTokenBudget: AgentDeps["resetTokenBudget"];
  transcript: import("./transcriptState.js").RunTranscriptState;
}): Promise<ProviderMessage[] | undefined> {
  const { failureKind, sawError, state, prepareRegeneration, sendHardBudget, emitAux, emitAttempt, attempt, turnRetries } = args;
  if (!state.reasoningStripped && (failureKind === "invalid_reasoning" || isInvalidThinkingSignatureError(sawError))) {
    state.reasoningStripped = true;
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: { hardBudget: sendHardBudget, dropReasoning: true },
      emitAux,
      emitAttempt,
      failureKind,
      reason: "thinking-block signature rejected — retrying without replaying stale reasoning",
      attempt,
      turnRetries,
    });
    if (retried) return retried;
  }

  const sizeRecovery = decideAttemptSizeRecovery({
    failureKind,
    payloadAttempt: state.payloadAttempt,
    overflowAttempt: state.overflowAttempt,
    emergencyCompactionEnabled: args.emergencyCompactionEnabled,
    compactNowAvailable: args.compactNow !== undefined,
    overflowCompacted: state.overflowCompacted,
    tokenBudgetResetAvailable: args.resetTokenBudget !== undefined,
    tokenBudgetResetUsed: state.tokenBudgetReset,
  });
  if (sizeRecovery.kind === "payload-shrink") {
    const step = sizeRecovery.step;
    state.payloadAttempt += 1;
    // Fold ALL tool results (keep none unfolded) so the largest bodies
    // are replaced by artifact pointers, and drop inline images — both
    // are usual byte-size causes and neither is fixed by token compaction.
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: {
        hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
        maxUnfoldedToolResults: 0,
        dropImages: true,
      },
      emitAux,
      emitAttempt,
      failureKind,
      reason: `request too large — shrinking the request body to ${Math.round(step * 100)}% and retrying`,
      attempt,
      turnRetries,
      shrinkStep: "payload",
    });
    if (retried) return retried;
  }


  if (sizeRecovery.kind === "token-budget-reset") {
    state.tokenBudgetReset = true;
    // Final overflow rung: no model call and no transcript rewrite. The host
    // appends a boundary; the regenerated request begins after it at the
    // ordinary budget rather than walking another proportional shrink step.
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: { hardBudget: sendHardBudget },
      emitAux,
      emitAttempt,
      failureKind,
      reason: "context overflow — installing a zero-cost token-budget boundary and retrying in a fresh context window",
      attempt,
      turnRetries,
      shrinkStep: "overflow",
      preStep: async () => {
        if (!args.resetTokenBudget) return;
        const next = await args.resetTokenBudget({ trigger: "overflow" });
        if (next) args.transcript.replaceHistory(next);
      },
    });
    if (retried) return retried;
  }

  if (sizeRecovery.kind === "overflow-shrink") {
    const step = sizeRecovery.step;
    state.overflowAttempt += 1;
    // First overflow: compact the history once. Later overflows just
    // shrink the budget (the history is already summarised); the
    // compaction pre-step rides the same catch boundary as the
    // regeneration it precedes.
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: { hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)) },
      emitAux,
      emitAttempt,
      failureKind,
      reason: `context overflow — shrinking to ${Math.round(step * 100)}% and retrying`,
      attempt,
      turnRetries,
      shrinkStep: "overflow",
      preStep: async () => {
        if (sizeRecovery.compact && args.compactNow) {
          state.overflowCompacted = true;
          const next = await args.compactNow({ trigger: "overflow" });
          if (next) args.transcript.replaceHistory(next);
        }
      },
    });
    if (retried) return retried;
  }
  return undefined;
}
