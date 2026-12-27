// Orphan/sealing helpers for failed provider attempts. These functions mutate
// only the explicit attempt state passed in; policy decisions stay in the
// recovery modules.

import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { ToolCallSnapshot, ToolScheduler } from "../toolScheduler.js";
import { STREAM_INTERRUPTED_CALL, USER_INTERRUPTED_CALL } from "../agentResume.js";
import type { SealState } from "./stepDecision.js";
import type { AttemptExtra, AttemptOutcome } from "./attemptEvents.js";
import { unexecutedInvocationFinished } from "@codepilot/kernel/toolInvocation.js";

/** Detach a scheduler from the current attempt. Optionally wait for already
 * in-flight tools so their real results can settle instead of being erased. */
export async function discardAttemptScheduler(scheduler: ToolScheduler | null, waitForInFlight = false): Promise<void> {
  if (!scheduler) return;
  scheduler.discard();
  if (waitForInFlight && scheduler.pending > 0) {
    await scheduler.awaitAll().catch(() => undefined);
  }
}

/** Remove this discarded attempt's partial output from the produced event
 * vector. Only reached when retryGate proved none of its tools started. */
export function dropDiscardedPartialEvents(produced: Event[], messageId: string, callIds: ReadonlySet<string>): void {
  for (let i = produced.length - 1; i >= 0; i--) {
    const e = produced[i]!;
    if (isDiscardedPartialEvent(e, messageId, callIds)) {
      produced.splice(i, 1);
    }
  }
}

/** Matches the partial-output rows of one discarded attempt: streamed text
 * deltas and the tool_call admissions that never started. */
export function isDiscardedPartialEvent(e: Event, messageId: string, callIds: ReadonlySet<string>): boolean {
  return (e.type === "message_delta" && e.messageId === messageId) || (e.type === "tool_call" && callIds.has(e.id));
}

/** Persist terminal audit rows for streamed calls whose attempt is discarded.
 * The model-visible partial attempt is removed, but the durable tool_call rows
 * still need a terminal fact so recovery never treats them as executable work. */
export async function emitSupersededInvocationAudit(args: {
  toolCallIds: readonly string[];
  toolCalls: readonly ToolUseBlock[];
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
}): Promise<void> {
  for (const id of args.toolCallIds) {
    const tc = args.toolCalls.find((call) => call.id === id);
    if (!tc) continue;
    await args
      .emit(
        unexecutedInvocationFinished(tc, args.deps.tools.get(tc.name), {
          code: "superseded",
          retryable: true,
          origin: "runtime",
        }),
      )
      .catch(() => undefined);
  }
}

/** User-stop path: snapshot the in-flight batch before discarding so the
 * real results survive into the persisted assistant message. */
export async function executeUserAbort(
  attemptScheduler: ToolScheduler,
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>,
): Promise<ToolCallSnapshot[]> {
  const snapshot = attemptScheduler.snapshot();
  attemptScheduler.discard(USER_INTERRUPTED_CALL, {
    code: "cancelled",
    retryable: true,
    origin: "user",
  });
  await emitAttempt("aborted");
  return snapshot;
}

/** Seal path of retryGate: a tool of this attempt already started, so the
 * attempt cannot be regenerated — unstarted calls get a not-started stub,
 * the ladder decides whether the sealed turn may continue, and the outcome
 * is reported. A size rejection can't just be re-sent after a seal: the
 * sealed results only make the next request bigger, so the ladder carries
 * the next body/budget shrink step into the follow-up request.
 * Returns the fatal error string when the ladder denies continuation. */
export async function executeSeal(args: {
  attemptScheduler: ToolScheduler;
  sealLadder: SealState;
  failureKind: NonNullable<AttemptExtra["failureKind"]>;
  attempt: number;
  turnRetries: number;
  sawError: string;
  emitAttempt: (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  exclusiveStarted: boolean;
  retryAfterMs?: number | undefined;
}): Promise<{ fatalError: string | null }> {
  const { attemptScheduler, sealLadder, failureKind, attempt, turnRetries, sawError, emitAttempt, emitAux } = args;
  attemptScheduler.stubMatching(() => true, {
    content: STREAM_INTERRUPTED_CALL,
    isError: true,
    error: { code: "interrupted", retryable: true, origin: "runtime" },
  });
  const seal = sealLadder.recordSeal(failureKind, attempt, turnRetries, Date.now(), args.retryAfterMs);
  const { retryable, delayMs } = seal;
  const sealedToolCalls = attemptScheduler.snapshot().filter((slot) => slot.ran).length;
  await emitAttempt(retryable ? "sealed" : "error", {
    failureKind,
    sealedToolCalls,
    ...(seal.shrinkStep ? { shrinkStep: seal.shrinkStep } : {}),
  });
  await emitAux({
    type: "retry",
    attempt: attempt + 1,
    maxAttempts: turnRetries,
    delayMs,
    reason:
      `${sawError} — ${args.exclusiveStarted ? "a write/execute tool" : "a tool"} had already ` +
      `started, so its result is kept${retryable ? " and the turn continues" : ""}`,
  });
  return { fatalError: retryable ? null : sawError };
}
