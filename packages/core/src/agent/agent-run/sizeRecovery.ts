// Pure size-recovery policy for provider rejections caused by request size.

import { shrinkStepsFor, type ShrinkCause } from "../agent-resume.js";
import type { ProviderFailureKind } from "../../providers/transientError.js";

/** Size recovery action for one failed attempt. */
export type AttemptSizeRecovery =
  | { kind: "none" }
  | { kind: "payload-shrink"; step: number }
  | { kind: "overflow-shrink"; step: number; compact: boolean };

export interface AttemptSizeRecoveryInput {
  failureKind: ProviderFailureKind;
  payloadAttempt: number;
  overflowAttempt: number;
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
  }

  return { kind: "none" };
}
