// Orphan/sealing helpers for failed provider attempts. These functions mutate
// only the explicit attempt state passed in; policy decisions stay in the
// recovery modules.

import type { Event, ToolUseBlock } from "../../types.js";
import type { AgentDeps } from "../agent-types.js";
import type { ToolScheduler } from "../toolScheduler.js";
import { unexecutedInvocationFinished } from "../../tools/toolInvocation.js";

/** Detach a scheduler from the current attempt. Optionally wait for already
 * in-flight tools so their real results can settle instead of being erased. */
export async function discardAttemptScheduler(
  scheduler: ToolScheduler | null,
  waitForInFlight = false,
): Promise<void> {
  if (!scheduler) return;
  scheduler.discard();
  if (waitForInFlight && scheduler.pending > 0) {
    await scheduler.awaitAll().catch(() => undefined);
  }
}

/** Remove this discarded attempt's partial output from the produced event
 * vector. Only reached when retryGate proved none of its tools started. */
export function dropDiscardedPartialEvents(
  produced: Event[],
  messageId: string,
  callIds: ReadonlySet<string>,
): void {
  for (let i = produced.length - 1; i >= 0; i--) {
    const e = produced[i]!;
    if (isDiscardedPartialEvent(e, messageId, callIds)) {
      produced.splice(i, 1);
    }
  }
}

/** Matches the partial-output rows of one discarded attempt: streamed text
 * deltas and the tool_call admissions that never started. */
export function isDiscardedPartialEvent(
  e: Event,
  messageId: string,
  callIds: ReadonlySet<string>,
): boolean {
  return (
    (e.type === "message_delta" && e.messageId === messageId) ||
    (e.type === "tool_call" && callIds.has(e.id))
  );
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
    await args.emit(unexecutedInvocationFinished(
      tc,
      args.deps.tools.get(tc.name),
      { code: "superseded", retryable: true, origin: "runtime" },
    )).catch(() => undefined);
  }
}
