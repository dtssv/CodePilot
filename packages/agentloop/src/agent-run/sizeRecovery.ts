import type { Event } from "@codepilot/contracts/events.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { createAttemptRegenerationPreparer } from "./attemptRegeneration.js";
import { tryRegenerationRetry } from "./attemptRetry.js";
import type { AttemptExtra, AttemptOutcome } from "./attemptEvents.js";
import { decideFailedAttempt, type FailedAttemptDecision } from "./stepDecision.js";

// Pure size-recovery policy for provider rejections caused by request size.

import { shrinkStepsFor, type ShrinkCause } from "../agentResume.js";
import type { MediaMeasure } from "../mediaLimit.js";
import type { ProviderFailureKind } from "@codepilot/providers/transientError.js";

/** Bounded media-trim retries before falling back to broader shrinking. */
const MAX_MEDIA_RECOVERIES = 2;

/** Size recovery action for one failed attempt. */
type AttemptSizeRecovery =
  | { kind: "none" }
  | { kind: "media-shrink" }
  | { kind: "payload-shrink"; step: number }
  | { kind: "overflow-shrink"; step: number; compact: boolean };

interface AttemptSizeRecoveryInput {
  failureKind: ProviderFailureKind;
  payloadAttempt: number;
  overflowAttempt: number;
  /** Media-trim attempts already spent this step. */
  mediaAttempt?: number | undefined;
  /** Whether overflow recovery may use one emergency compaction. */
  emergencyCompactionEnabled: boolean;
  /** Whether the host supplied compactNow. */
  compactNowAvailable: boolean;
  /** Whether this turn already ran the one overflow compaction. */
  overflowCompacted: boolean;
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
export function decideAttemptSizeRecovery(input: AttemptSizeRecoveryInput): AttemptSizeRecovery {
  if (input.failureKind === "media_limit") {
    return (input.mediaAttempt ?? 0) < MAX_MEDIA_RECOVERIES ? { kind: "media-shrink" } : { kind: "none" };
  }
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
        compact: input.emergencyCompactionEnabled && !input.overflowCompacted && input.compactNowAvailable,
      };
    }
  }

  return { kind: "none" };
}

/** Mutable loop-carried counters of the size/validity recovery ladder. */
export interface SizeRecoveryState {
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt: number;
  overflowCompacted: boolean;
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
  mediaLimits: AgentDeps["mediaLimits"];
  sentMedia?: MediaMeasure | undefined;
  transcript: import("./transcriptState.js").RunTranscriptState;
  decision?: FailedAttemptDecision | undefined;
}): Promise<ProviderMessage[] | undefined> {
  const { failureKind, sawError, state, prepareRegeneration, sendHardBudget, emitAux, emitAttempt, attempt, turnRetries } = args;
  const decision =
    args.decision ??
    decideFailedAttempt({
      failureKind,
      errorMessage: sawError,
      startedToolCount: 0,
      streamedToolCallCount: 0,
      partialText: "",
      attempt,
      turnRetries,
      interruptResumes: 0,
      consecutiveSeals: 0,
      shrinkCount: 0,
      payloadAttempt: state.payloadAttempt,
      overflowAttempt: state.overflowAttempt,
      mediaAttempt: state.mediaAttempt,
      reasoningStripped: state.reasoningStripped,
      emergencyCompactionEnabled: args.emergencyCompactionEnabled,
      compactNowAvailable: args.compactNow !== undefined,
      overflowCompacted: state.overflowCompacted,
    });
  if (decision.kind === "strip-reasoning") {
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

  const sizeRecovery = decision.kind === "size" ? decision.recovery : { kind: "none" as const };
  if (
    sizeRecovery.kind === "media-shrink" ||
    (sizeRecovery.kind === "payload-shrink" &&
      args.mediaLimits !== undefined &&
      (args.sentMedia?.bytes ?? 0) > 0 &&
      state.mediaAttempt < MAX_MEDIA_RECOVERIES)
  ) {
    const mediaLimits = args.mediaLimits;
    const sentMedia = args.sentMedia;
    if (mediaLimits && sentMedia && state.mediaAttempt < MAX_MEDIA_RECOVERIES) {
      const recorded =
        failureKind === "media_limit"
          ? mediaLimits.recordCountFailure(sawError, sentMedia.counts)
          : failureKind === "payload_too_large"
            ? mediaLimits.recordPayloadFailure(sentMedia.bytes)
            : false;
      if (recorded) {
        state.mediaAttempt += 1;
        const retried = await tryRegenerationRetry({
          prepareRegeneration,
          regenOpts: { hardBudget: sendHardBudget },
          emitAux,
          emitAttempt,
          failureKind,
          reason:
            failureKind === "media_limit"
              ? "provider rejected media count — trimming older media and retrying"
              : "request payload too large — trimming older media and retrying",
          attempt,
          turnRetries,
          shrinkStep: "media",
        });
        if (retried) return retried;
      }
    }
    if (sizeRecovery.kind === "media-shrink") return undefined;
  }
  if (sizeRecovery.kind === "payload-shrink") {
    const step = sizeRecovery.step;
    state.payloadAttempt += 1;
    // Drop inline images and tighten the send budget. Tool-result bodies
    // stay verbatim; oversized payloads already spilled to disk.
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: {
        hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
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

  if (sizeRecovery.kind === "overflow-shrink") {
    const step = sizeRecovery.step;
    state.overflowAttempt += 1;
    // First overflow: compact the history once. Later overflows just
    // shrink the budget (the history is already summarised); the
    // compaction pre-step rides the same catch boundary as the
    // regeneration it precedes.
    const retried = await tryRegenerationRetry({
      prepareRegeneration,
      regenOpts: {
        hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
      },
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
