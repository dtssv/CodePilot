// Single step-failure decision. Failure class, started tools, retry advice,
// and hook adjudication enter here; every caller executes the returned union.

import type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
import { CERTIFICATE_FIX_HINT, isCertificateFailure, isInvalidThinkingSignatureError } from "@codepilot/contracts/provider.js";
import type { StopReason } from "@codepilot/kernel/stopReason.js";
import { MAX_INTERRUPT_RESUMES, shrinkStepsFor } from "../agentResume.js";
import { backoffDelayMs } from "./backoff.js";
import { decideAttemptSizeRecovery } from "./sizeRecovery.js";

export {
  type StopReason,
  TERMINAL_STOP_REASONS,
} from "@codepilot/kernel/stopReason.js";

export const TURN_ERROR_HOOK_EXTRA_RETRIES = 3;

export type FailedAttemptDecision =
  | { kind: "end"; stopReason: StopReason; hint?: string | undefined }
  | { kind: "continue-interrupted"; delayMs: number }
  | { kind: "regenerate"; delayMs: number }
  | { kind: "strip-reasoning" }
  | {
      kind: "seal";
      retryable: boolean;
      delayMs: number;
      shrinkStep?: "payload" | "overflow" | "media" | undefined;
    }
  | { kind: "size"; recovery: ReturnType<typeof decideAttemptSizeRecovery> };

export interface FailedAttemptInput {
  failureKind: ProviderFailureKind;
  errorMessage?: string | undefined;
  startedToolCount: number;
  streamedToolCallCount: number;
  partialText: string;
  attempt: number;
  turnRetries: number;
  retryAfterMs?: number | undefined;
  interruptResumes: number;
  consecutiveSeals: number;
  shrinkCount: number;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt?: number | undefined;
  reasoningStripped: boolean;
  emergencyCompactionEnabled: boolean;
  compactNowAvailable: boolean;
  overflowCompacted: boolean;
  /** When size/strip execution already ran this attempt and failed, skip it. */
  skipSizeRecovery?: boolean | undefined;
  hook?: { decision: "end" | "retry"; delayMs: number } | undefined;
  random?: (() => number) | undefined;
}

function retryDelayMs(attempt: number, retryAfterMs: number | undefined, random?: () => number): number {
  // Retry-After is the provider's explicit wait floor; never truncate it below
  // what the server asked for. Exponential backoff remains the lower bound
  // when the header is absent.
  return Math.max(backoffDelayMs(attempt, random), retryAfterMs ?? 0);
}

function transientFlavor(input: FailedAttemptInput, delayMs: number): FailedAttemptDecision {
  if (input.streamedToolCallCount === 0 && input.partialText.trim() !== "" && input.interruptResumes < MAX_INTERRUPT_RESUMES) {
    return { kind: "continue-interrupted", delayMs };
  }
  return { kind: "regenerate", delayMs };
}

/**
 * Decide what a failed provider attempt does next. Size recovery, seal-vs-
 * regenerate, Retry-After, and hook adjudication are one table.
 */
export function decideFailedAttempt(input: FailedAttemptInput): FailedAttemptDecision {
  if (isCertificateFailure(input.errorMessage ?? "")) {
    return {
      kind: "end",
      stopReason: "certificate",
      hint: CERTIFICATE_FIX_HINT,
    };
  }
  if (input.failureKind === "content_policy") {
    return { kind: "end", stopReason: "content_policy" };
  }

  if (input.startedToolCount > 0) {
    let retryable = input.failureKind !== "fatal" && input.attempt < input.turnRetries && input.consecutiveSeals + 1 <= input.turnRetries;
    let shrinkStep: "payload" | "overflow" | "media" | undefined;
    if (retryable && (input.failureKind === "payload_too_large" || input.failureKind === "context_overflow")) {
      const kind = input.failureKind === "payload_too_large" ? ("payload" as const) : ("overflow" as const);
      const steps = shrinkStepsFor(kind);
      if (input.shrinkCount < steps.length) shrinkStep = kind;
      else retryable = false;
    }
    if (input.hook?.decision === "end") retryable = false;
    if (input.hook?.decision === "retry" && input.failureKind !== "fatal" && input.attempt < input.turnRetries + TURN_ERROR_HOOK_EXTRA_RETRIES) {
      retryable = true;
    }
    const retryAfter = Math.max(input.retryAfterMs ?? 0, input.hook?.delayMs ?? 0);
    const delayMs = retryable ? (input.failureKind === "transient" || retryAfter > 0 ? retryDelayMs(input.consecutiveSeals, retryAfter, input.random) : 0) : 0;
    if (!retryable) {
      return {
        kind: "end",
        stopReason: input.failureKind === "fatal" ? "error" : "retry_exhausted",
      };
    }
    return {
      kind: "seal",
      retryable: true,
      delayMs,
      ...(shrinkStep ? { shrinkStep } : {}),
    };
  }

  if (
    !input.skipSizeRecovery &&
    !input.reasoningStripped &&
    (input.failureKind === "invalid_reasoning" || isInvalidThinkingSignatureError(input.errorMessage ?? ""))
  ) {
    return { kind: "strip-reasoning" };
  }

  if (
    !input.skipSizeRecovery &&
    (input.failureKind === "payload_too_large" ||
      input.failureKind === "media_limit" ||
      input.failureKind === "context_overflow")
  ) {
    const recovery = decideAttemptSizeRecovery({
      failureKind: input.failureKind,
      payloadAttempt: input.payloadAttempt,
      overflowAttempt: input.overflowAttempt,
      mediaAttempt: input.mediaAttempt ?? 0,
      emergencyCompactionEnabled: input.emergencyCompactionEnabled,
      compactNowAvailable: input.compactNowAvailable,
      overflowCompacted: input.overflowCompacted,
    });
    if (recovery.kind !== "none") return { kind: "size", recovery };
  }

  let kernel: FailedAttemptDecision;
  if (input.attempt >= input.turnRetries || input.failureKind !== "transient") {
    kernel = {
      kind: "end",
      stopReason: input.failureKind === "transient" ? "retry_exhausted" : "error",
    };
  } else {
    kernel = transientFlavor(input, retryDelayMs(input.attempt, input.retryAfterMs, input.random));
  }

  if (!input.hook) return kernel;
  if (input.hook.decision === "end") {
    return kernel.kind === "end" ? kernel : { kind: "end", stopReason: "error" };
  }
  if (kernel.kind === "end") {
    if (input.attempt >= input.turnRetries + TURN_ERROR_HOOK_EXTRA_RETRIES) {
      return { kind: "end", stopReason: "retry_exhausted" };
    }
    return transientFlavor(input, Math.max(input.hook.delayMs, retryDelayMs(input.attempt, input.retryAfterMs, input.random)));
  }
  if (kernel.kind === "continue-interrupted" || kernel.kind === "regenerate") {
    return {
      ...kernel,
      delayMs: Math.max(input.hook.delayMs, kernel.delayMs),
    };
  }
  return kernel;
}

type SealShrinkStep = { kind: "payload" | "overflow" | "media"; step: number };

interface SealRecord {
  retryable: boolean;
  delayMs: number;
  shrinkStep?: "payload" | "overflow" | "media" | undefined;
}

/** Run-scoped backoff, seal streak, and size-shrink counters. Decisions
 * themselves come only from {@link decideFailedAttempt}. */
export class SealState {
  private backoffUntil = 0;
  private consecutiveSeals = 0;
  private shrinkStep: SealShrinkStep | null = null;
  private shrinkCount = 0;
  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  takeBackoffWaitMs(now = Date.now()): number {
    if (this.backoffUntil <= 0) return 0;
    const waitMs = this.backoffUntil - now;
    this.backoffUntil = 0;
    return waitMs;
  }

  takeShrinkStep(): SealShrinkStep | null {
    const step = this.shrinkStep;
    this.shrinkStep = null;
    return step;
  }

  resetSeals(): void {
    this.consecutiveSeals = 0;
  }

  recordSeal(failureKind: ProviderFailureKind, attempt: number, turnRetries: number, now = Date.now(), retryAfterMs?: number): SealRecord {
    const decision = decideFailedAttempt({
      failureKind,
      startedToolCount: 1,
      streamedToolCallCount: 1,
      partialText: "",
      attempt,
      turnRetries,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      interruptResumes: 0,
      consecutiveSeals: this.consecutiveSeals,
      shrinkCount: this.shrinkCount,
      payloadAttempt: 0,
      overflowAttempt: 0,
      reasoningStripped: true,
      emergencyCompactionEnabled: false,
      compactNowAvailable: false,
      overflowCompacted: false,
      random: this.random,
    });
    this.consecutiveSeals += 1;
    if (decision.kind !== "seal") {
      return { retryable: false, delayMs: 0 };
    }
    let shrinkStep: "payload" | "overflow" | "media" | undefined;
    if (decision.shrinkStep) {
      const steps = shrinkStepsFor(decision.shrinkStep === "media" ? "payload" : decision.shrinkStep);
      this.shrinkStep = {
        kind: decision.shrinkStep,
        step: steps[this.shrinkCount]!,
      };
      this.shrinkCount += 1;
      shrinkStep = decision.shrinkStep;
    }
    if (decision.delayMs > 0) this.backoffUntil = now + decision.delayMs;
    return {
      retryable: true,
      delayMs: decision.delayMs,
      ...(shrinkStep ? { shrinkStep } : {}),
    };
  }
}
