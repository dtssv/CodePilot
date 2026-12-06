// Run-scoped state for retryGate seals: backoff, seal streak, and size-shrink ladder.

import { shrinkStepsFor } from "../agent-resume.js";
import type { ProviderFailureKind } from "../../providers/transientError.js";
import { backoffDelayMs } from "./backoff.js";

export type SealShrinkStep = { kind: "payload" | "overflow"; step: number };

export interface SealRecord {
  retryable: boolean;
  delayMs: number;
  /** Size-shrink family queued for the follow-up request, when this seal added one. */
  shrinkStep?: "payload" | "overflow";
}

/** State machine for failures sealed because at least one tool had started. */
export class SealLadder {
  private backoffUntil = 0;
  private consecutiveSeals = 0;
  private shrinkStep: SealShrinkStep | null = null;
  private shrinkCount = 0;
  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  /** Take the currently owed backoff wait, clearing it even when already expired. */
  takeBackoffWaitMs(now = Date.now()): number {
    if (this.backoffUntil <= 0) return 0;
    const waitMs = this.backoffUntil - now;
    this.backoffUntil = 0;
    return waitMs;
  }

  /** Take the shrink owed to the next request; spending it is destructive. */
  takeShrinkStep(): SealShrinkStep | null {
    const step = this.shrinkStep;
    this.shrinkStep = null;
    return step;
  }

  /** A successful attempt ends the back-to-back seal streak, not the run-scoped shrink ladder. */
  resetSeals(): void {
    this.consecutiveSeals = 0;
  }

  /** Record one sealed failed attempt and decide whether the turn may continue. */
  recordSeal(
    failureKind: ProviderFailureKind,
    attempt: number,
    turnRetries: number,
    now = Date.now(),
  ): SealRecord {
    this.consecutiveSeals += 1;
    let retryable =
      failureKind !== "fatal" && attempt < turnRetries && this.consecutiveSeals <= turnRetries;
    let shrinkStep: "payload" | "overflow" | undefined;
    if (retryable && (failureKind === "payload_too_large" || failureKind === "context_overflow")) {
      const kind = failureKind === "payload_too_large" ? ("payload" as const) : ("overflow" as const);
      const steps = shrinkStepsFor(kind);
      if (this.shrinkCount < steps.length) {
        this.shrinkStep = { kind, step: steps[this.shrinkCount]! };
        this.shrinkCount += 1;
        shrinkStep = kind;
      } else {
        retryable = false;
      }
    }
    const delayMs =
      retryable && failureKind === "transient"
        ? backoffDelayMs(this.consecutiveSeals - 1, this.random)
        : 0;
    if (delayMs > 0) this.backoffUntil = now + delayMs;
    return { retryable, delayMs, ...(shrinkStep ? { shrinkStep } : {}) };
  }
}
