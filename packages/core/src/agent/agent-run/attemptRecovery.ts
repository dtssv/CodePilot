// Pure recovery policy for one failed provider attempt.

import { MAX_INTERRUPT_RESUMES } from "../agent-resume.js";
import { backoffDelayMs } from "./backoff.js";
import type { ProviderFailureKind } from "../../providers/transientError.js";

/** Terminal recovery action after size-shrink handling has been considered. */
export type AttemptFailureRecovery =
  | { kind: "end" }
  | { kind: "continue-interrupted"; delayMs: number }
  | { kind: "regenerate"; delayMs: number };

export interface AttemptRecoveryInput {
  failureKind: ProviderFailureKind;
  attempt: number;
  turnRetries: number;
  retryAfterMs?: number;
  streamedToolCallCount: number;
  partialText: string;
  interruptResumes: number;
  /** Test hook for deterministic jitter; production uses Math.random. */
  random?: () => number;
}

/**
 * Decide whether a failed attempt ends the turn, continues partial visible
 * text, or is discarded and regenerated. Size rejections are handled before
 * this policy: by the time it runs only transient failures may continue.
 */
export function decideAttemptFailureRecovery(
  input: AttemptRecoveryInput,
): AttemptFailureRecovery {
  if (input.attempt >= input.turnRetries || input.failureKind !== "transient") {
    return { kind: "end" };
  }

  const delayMs = Math.min(60_000, Math.max(backoffDelayMs(input.attempt, input.random), input.retryAfterMs ?? 0));

  if (
    input.streamedToolCallCount === 0 &&
    input.partialText.trim() !== "" &&
    input.interruptResumes < MAX_INTERRUPT_RESUMES
  ) {
    return { kind: "continue-interrupted", delayMs };
  }
  return { kind: "regenerate", delayMs };
}
