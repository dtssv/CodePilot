// Retry execution after the step decision table has already chosen continue,
// regenerate, or size-recovery. Policy stays in stepDecision.ts.

import { sleepUnlessAborted } from "../agentResume.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { emitSupersededInvocationAudit } from "./attemptSealing.js";
import type { AttemptExtra, AttemptOutcome } from "./attemptEvents.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { createAttemptRegenerationPreparer } from "./attemptRegeneration.js";

/** Interrupted-resume preparation: report the continuation, wait out the
 * backoff, and emit the retry row. Returns false when the abort landed
 * during the wait — the caller then leaves the loop without resuming. */
export async function prepareInterruptResume(args: {
  emitAux: (e: Event) => Promise<void>;
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>;
  failureKind: NonNullable<AttemptExtra["failureKind"]>;
  sawError: string;
  attempt: number;
  turnRetries: number;
  delayMs: number;
  signal: AbortSignal | undefined;
}): Promise<boolean> {
  const { emitAux, emitAttempt, failureKind, sawError, attempt, turnRetries, delayMs } = args;
  await emitAux({
    type: "retry",
    attempt: attempt + 1,
    maxAttempts: turnRetries,
    delayMs,
    reason: `${sawError} — continuing from the interrupted point`,
  });
  if (!(await sleepUnlessAborted(delayMs, args.signal))) return false;
  await emitAttempt("retry", { failureKind });
  return true;
}

/** Transient-failure regeneration path: audit the superseded invocations,
 * settle the early-started tools, report the discard (retryGate guarantees
 * none of the discarded calls started — see RetryGateDecision), drop the
 * partial output, and wait out the backoff. Returns false when the abort
 * landed during the wait — the caller then leaves the loop. */
export async function executeRegenerationRetry(args: {
  discardToolCallIds: string[];
  toolCalls: ToolUseBlock[];
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>;
  discardScheduler: (discard: boolean) => Promise<void>;
  dropDiscardedPartial: () => void;
  failureKind: NonNullable<AttemptExtra["failureKind"]>;
  sawError: string;
  messageId: string;
  attempt: number;
  turnRetries: number;
  delayMs: number;
}): Promise<boolean> {
  const { discardToolCallIds, toolCalls, deps, emit, emitAux, emitAttempt, failureKind, sawError, messageId, attempt, turnRetries, delayMs } = args;
  await emitSupersededInvocationAudit({
    toolCallIds: discardToolCallIds,
    toolCalls,
    deps,
    emit,
  });
  await args.discardScheduler(true);
  await emitAux({
    type: "retry",
    attempt: attempt + 1,
    maxAttempts: turnRetries,
    delayMs,
    reason: sawError,
    discardMessageId: messageId,
    ...(discardToolCallIds.length > 0 ? { discardToolCallIds } : {}),
  });
  args.dropDiscardedPartial();
  if (!(await sleepUnlessAborted(delayMs, deps.signal))) return false;
  await emitAttempt("retry", { failureKind });
  return true;
}

/** Shared skeleton of the size/validity recovery branches: regenerate the
 * request under tighter constraints, report the retry, and hand back the
 * regenerated messages so the caller can continue the loop with them. A
 * preparation failure or an empty regeneration falls through to the normal
 * error handling — the catch boundary is deliberate. The pre-step (when
 * present) runs inside the same catch boundary, preserving the original
 * branch semantics where a compaction failure also falls through. */
export async function tryRegenerationRetry(args: {
  prepareRegeneration: ReturnType<typeof createAttemptRegenerationPreparer>;
  regenOpts: Parameters<ReturnType<typeof createAttemptRegenerationPreparer>>[0];
  emitAux: (e: Event) => Promise<void>;
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>;
  failureKind: NonNullable<AttemptExtra["failureKind"]>;
  reason: string;
  attempt: number;
  turnRetries: number;
  shrinkStep?: "payload" | "overflow" | "media" | undefined;
  preStep?: (() => Promise<void>) | undefined;
}): Promise<ProviderMessage[] | undefined> {
  try {
    await args.preStep?.();
    const regenerated = await args.prepareRegeneration(args.regenOpts);
    if (!regenerated) return undefined;
    await args.emitAux({
      type: "retry",
      attempt: args.attempt + 1,
      maxAttempts: args.turnRetries,
      delayMs: 0,
      reason: args.reason,
    });
    await args.emitAttempt("retry", {
      failureKind: args.failureKind,
      ...(args.shrinkStep ? { shrinkStep: args.shrinkStep } : {}),
    });
    return regenerated;
  } catch {
    /* regeneration preparation failed — fall through to normal error handling */
    return undefined;
  }
}
