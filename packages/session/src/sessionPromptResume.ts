import type {
  PromptCapabilitiesSlice,
  PromptDomainsSlice,
  PromptMutationsSlice,
  PromptOperationsSlice,
  PromptSessionSlice,
  PromptStateSlice,
} from "./promptGroups.js";
import { foldSessionProjection, type SessionProjection } from "@codepilot/session-store/projection.js";
import { sessionPrompt } from "./sessionPrompt.js";

/**
 * Resume the last turn from the existing transcript instead of sending a
 * new message. Use after a turn ended in a recoverable error (provider
 * failure, tool failure, Stop-verify cap) so "retry" picks up where it
 * stopped — WITHOUT adding another user bubble. Re-enters the agent loop
 * driven purely by `host.events`; dangling `tool_use` calls are repaired by
 * the provider-message builder. Returns "noop" when there is nothing to
 * resume (no prior user turn, or the last turn did not end in an error).
 */
export async function sessionResumeLastTurn(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
): Promise<"started" | "queued" | "noop"> {
  if (pCtx.disposed) throw new Error("session disposed");
  if (pCtx.turns.isBusy()) return "queued";
  if (!sessionCanResumeLastTurn(pState)) return "noop";
  const lastUserText = lastUserPromptText(pState) ?? "";
  return sessionPrompt(pState, pMut, pCaps, pOps, pCtx, pDomains, lastUserText, undefined, undefined, {
    resume: true,
  }) as Promise<"started" | "queued">;
}

/**
 * Continue after crash-recovery sealed a stale `running` claim. Re-enters the
 * agent loop without a new user bubble (same as {@link sessionResumeLastTurn}),
 * using the interrupted-run recovery context already injected into the volatile
 * prompt. Returns "noop" when there is no pending interrupted recovery.
 *
 * Does NOT honour `restartLimited` for manual Continue — only auto-resume on
 * load respects the crash-loop guard.
 */
export async function sessionResumeInterrupted(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
): Promise<"started" | "queued" | "noop"> {
  if (pCtx.disposed) throw new Error("session disposed");
  if (pCtx.turns.isBusy()) return "queued";
  const recovery = pCtx.interruptedRecovery ?? pCtx.lifecycle?.getInterruptedRecovery?.();
  if (!recovery?.claim) return "noop";
  const lastUserText = lastUserPromptText(pState) ?? "";
  if (!lastUserText && !pState.events.some((e) => e.type === "message")) return "noop";
  // Clear so a second Continue does not loop; resumedFromInterrupt stays set
  // until the next prompt finishes so the model still sees <interrupted_run>.
  pMut.setInterruptedRecovery(undefined);
  return sessionPrompt(pState, pMut, pCaps, pOps, pCtx, pDomains, lastUserText || "(continue)", undefined, undefined, {
    resume: true,
  }) as Promise<"started" | "queued">;
}

/** True when crash recovery left a claim the host can Continue from. */
export function sessionCanResumeInterrupted(pCtx: PromptSessionSlice): boolean {
  const recovery = pCtx.interruptedRecovery ?? pCtx.lifecycle?.getInterruptedRecovery?.();
  return !!recovery?.claim;
}

/**
 * True when the last turn ended in a recoverable error and there is a user
 * prompt to resume from. Clients use this to show a "retry from here" affordance
 * distinct from "send a new message".
 */
export function sessionCanResumeLastTurn(pState: PromptStateSlice): boolean {
  const projected: SessionProjection = foldSessionProjection(pState.events);
  if (projected.turns.lastUserIndex === -1) return false;
  return projected.turns.endsInError;
}

/** Text of the most recent persisted user message, or null. */
function lastUserPromptText(pState: PromptStateSlice): string | null {
  for (let i = pState.events.length - 1; i >= 0; i--) {
    const e = pState.events[i]!;
    if (e.type === "message" && e.role === "user") {
      const text = e.content
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("");
      return text || null;
    }
  }
  return null;
}
