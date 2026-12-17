import type { PromptHost } from "./session-prompt-types.js";
import { foldSessionProjection, type SessionProjection } from "@codepilot/session-store/projection.js";
import { sessionPrompt } from "./session-prompt.js";

/**
 * Resume the last turn from the existing transcript instead of sending a
 * new message. Use after a turn ended in a recoverable error (provider
 * failure, tool failure, Stop-verify cap) so "retry" picks up where it
 * stopped — WITHOUT adding another user bubble. Re-enters the agent loop
 * driven purely by `host.events`; dangling `tool_use` calls are repaired by
 * the provider-message builder. Returns "noop" when there is nothing to
 * resume (no prior user turn, or the last turn did not end in an error).
 */
export async function sessionResumeLastTurn(host: PromptHost): Promise<"started" | "queued" | "noop"> {
  if (host.disposed) throw new Error("session disposed");
  if (host.turns.isBusy()) return "queued";
  if (!sessionCanResumeLastTurn(host)) return "noop";
  const lastUserText = lastUserPromptText(host) ?? "";
  return sessionPrompt(host, lastUserText, undefined, undefined, { resume: true }) as Promise<"started" | "queued">;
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
  host: PromptHost & {
    interruptedRecovery?: import("@codepilot/contracts/events.js").InterruptedRunInfo;
    lifecycle?: {
      getInterruptedRecovery?(): import("@codepilot/contracts/events.js").InterruptedRunInfo | undefined;
    };
  },
): Promise<"started" | "queued" | "noop"> {
  if (host.disposed) throw new Error("session disposed");
  if (host.turns.isBusy()) return "queued";
  const recovery =
    host.interruptedRecovery ?? host.lifecycle?.getInterruptedRecovery?.();
  if (!recovery?.claim) return "noop";
  const lastUserText = lastUserPromptText(host) ?? "";
  if (!lastUserText && !host.events.some((e) => e.type === "message")) return "noop";
  // Clear so a second Continue does not loop; resumedFromInterrupt stays set
  // until the next prompt finishes so the model still sees <interrupted_run>.
  host.interruptedRecovery = undefined;
  return sessionPrompt(host, lastUserText || "(continue)", undefined, undefined, {
    resume: true,
  }) as Promise<"started" | "queued">;
}

/** True when crash recovery left a claim the host can Continue from. */
export function sessionCanResumeInterrupted(
  host: PromptHost & {
    interruptedRecovery?: import("@codepilot/contracts/events.js").InterruptedRunInfo;
    lifecycle?: {
      getInterruptedRecovery?(): import("@codepilot/contracts/events.js").InterruptedRunInfo | undefined;
    };
  },
): boolean {
  const recovery =
    host.interruptedRecovery ?? host.lifecycle?.getInterruptedRecovery?.();
  return !!recovery?.claim;
}

/**
 * True when the last turn ended in a recoverable error and there is a user
 * prompt to resume from. Clients use this to show a "retry from here" affordance
 * distinct from "send a new message".
 */
export function sessionCanResumeLastTurn(host: PromptHost): boolean {
  const projected: SessionProjection = foldSessionProjection(host.events);
  if (projected.turns.lastUserIndex === -1) return false;
  return projected.turns.endsInError;
}

/** Text of the most recent persisted user message, or null. */
function lastUserPromptText(host: PromptHost): string | null {
  for (let i = host.events.length - 1; i >= 0; i--) {
    const e = host.events[i]!;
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
