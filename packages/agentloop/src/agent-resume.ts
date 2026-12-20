// Truncation / interrupt / soft-stop resume copy, overflow shrink ladders, and
// related heuristics used when a provider turn ends incompletely.

import { readUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import type { ToolErrorInfo, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ToolExecResult } from "./agent-tools.js";
import type { ToolCallSnapshot } from "./toolScheduler.js";

export const MAX_TRUNCATION_RESUMES = 3;
/** Max consecutive mid-stream interrupts resumed by continuation before we
 * give up on continuing and fall back to regenerating the turn. */
export const MAX_INTERRUPT_RESUMES = 3;
export const MAX_EMPTY_STOP_RESUMES = 2;
/** Soft-continues when the model yields text while plan steps remain open:
 * unfinished work should not end the turn. Bounded so a model that refuses to
 * call tools cannot loop forever. */
export const MAX_PLAN_SOFT_RESUMES = 3;
/** The model wrote a tool call as text markup instead of a real call. Nudge it
 * back to the structured channel a bounded number of times, then stop so a
 * model that simply cannot emit structured calls can't loop forever. */
export const MAX_PSEUDO_TOOL_RESUMES = 2;

/** Cause of a "request too large" recovery — drives {@link shrinkStepsFor}. */
export type ShrinkCause = "overflow" | "payload";

/**
 * Declarative resume / shrink caps. One table so the loop does not scatter
 * magic numbers; {@link shrinkStepsFor} parameterises the size ladders.
 */
export const RESUME_LIMITS = {
  truncation: MAX_TRUNCATION_RESUMES,
  interrupt: MAX_INTERRUPT_RESUMES,
  emptyStop: MAX_EMPTY_STOP_RESUMES,
  planSoft: MAX_PLAN_SOFT_RESUMES,
  pseudoTool: MAX_PSEUDO_TOOL_RESUMES,
} as const;

/** Proportional send-budget shrink steps by rejection cause. */
const SHRINK_STEPS: Record<ShrinkCause, readonly number[]> = {
  /** Token context-overflow: compact first, then tighten the send budget. */
  overflow: [0.6, 0.4, 0.25],
  /** Byte/size rejection: shrink body harder; compaction alone will not help. */
  payload: [0.5, 0.3, 0.2],
};

/** Shrink ladder for a given rejection cause. */
export function shrinkStepsFor(cause: ShrinkCause): readonly number[] {
  return SHRINK_STEPS[cause];
}

/** @deprecated Prefer {@link shrinkStepsFor}("overflow"). */
export const OVERFLOW_SHRINK_STEPS = [...SHRINK_STEPS.overflow];

/** @deprecated Prefer {@link shrinkStepsFor}("payload"). */
export const PAYLOAD_SHRINK_STEPS = [...SHRINK_STEPS.payload];

export const TRUNCATION_RESUME =
  "[system] Your previous reply was cut off by the output-token limit. Continue exactly where it " +
  "stopped — don't repeat what you already wrote. If you were about to call a tool with a large " +
  "argument, split the work into smaller calls.";

export const OUTPUT_STARVED_TRUNCATION_RESUME =
  "[system] Your previous response consumed the entire output-token budget before producing any " +
  "visible answer or tool call. Extended reasoning has been disabled for this recovery response. " +
  "Act or answer directly now: if tool use is needed, make the smallest complete tool call; " +
  "otherwise give the user a concise status or answer. Do not restart with more private analysis.";

export const INTERRUPT_RESUME =
  "[system] The connection dropped mid-response, so your previous reply was cut off partway. The " +
  "text you had already produced is preserved above. Continue exactly where it stopped — do NOT " +
  "repeat what you already wrote, and do NOT restart the task from the beginning.";

export const EMPTY_STOP_RESUME =
  "[system] Your previous response ended successfully but contained no visible text. Respond to " +
  "the user now: continue the task from its current state without repeating completed work — call " +
  "tools if you still have autonomous work, otherwise write a short status or answer for the user.";

export const PLAN_SOFT_RESUME =
  "[system] Your plan still has unfinished steps. A text-only reply does not finish them. " +
  "Resume ONLY the first unfinished step — call tools until that step's deliverable exists, " +
  "mark it completed via plan update, then move to the next. Do not re-investigate every open " +
  "step in this turn, and do not summarize as done and stop. Ask the user a clear question " +
  "only if you are blocked.";

/** Handoff when a configured turn/convergence budget forces
 * tool lock — honest remaining work, never pretend the plan is complete. */
export const BUDGET_HANDOFF_RESUME =
  "You have reached the configured turn budget for this task. Do NOT call any more tools. " +
  "Respond with text only: (1) state that the step budget was reached, (2) summarize what " +
  "was accomplished, (3) list remaining unfinished plan steps / work, (4) recommend what " +
  "should be done next. Do not mark unfinished plan steps completed.";

export const PSEUDO_TOOL_CALL_RESUME =
  "[system] Your last reply wrote a tool call as text markup (e.g. <tool_call> / <invoke> / " +
  "<arg_key> / <parameter>) instead of making a real tool call. Text like that is NOT executed — " +
  "it was shown to the user verbatim and nothing ran. Use the structured tool-calling channel: " +
  "issue the tool call through the function/tool interface, never by writing XML/markup in your " +
  "reply. Re-issue the call now.";

// Truncation copy is split by the call's state when the output-token limit hit
// (see ToolCallState). Only a call that never started is told to re-issue; one
// that already ran keeps its real result, and one cut mid-run is UNKNOWN.

function outcomeUnknownError(origin: ToolErrorInfo["origin"]): ToolErrorInfo {
  return { code: "outcome_unknown", retryable: false, origin };
}

/** Truncated call that never started (its arguments may be incomplete). */
export const TRUNCATED_CALL =
  "This tool call was cut off by the output-token limit before its arguments were complete. It " +
  "never started, so it was NOT executed and had no effect. Re-issue it with smaller arguments — " +
  "e.g. write a large file in several parts (write_file for the first part, then edit_file / " +
  "apply_patch to append the rest).";

export const WRITE_SIBLING_FAILED_CALL =
  "This tool call never started: an earlier write/execute call in the same batch failed, so the " +
  "remaining write/execute calls were cancelled before running. It had no effect. Check the failure " +
  "first, then re-issue the calls that are still needed.";

/** Appended to the REAL result of a call that finished before the truncation. */
const TRUNCATED_AFTER_RUN_NOTE =
  "\n\n[note: this call had already finished before the output-token limit cut the rest of the " +
  "response off. The result above is real — do not re-issue it.]";

/** Appended to the REAL result of a call still in flight when the truncation
 * hit: in-flight work is never revoked, so the result it finished with is
 * its true outcome. */
const TRUNCATED_COMPLETED_NOTE =
  "\n\n[note: this call was still running when the output-token limit cut the rest of the response " +
  "off, but it ran to completion. The result above is real — do not re-issue it.]";

/** Replaces the result of a call that was still running when the truncation hit. */
/** Stub for a call that had not started when the provider stream failed. */
export const STREAM_INTERRUPTED_CALL =
  "[interrupted: the response stream failed before this tool started, so it had no effect. " +
  "It is safe to re-issue the call if still needed.]";

/**
 * Final tool_result for one call of a truncated batch, given its slot snapshot
 * taken when the truncation was detected (before the batch was discarded).
 * Pending calls already carry TRUNCATED_CALL from discard() and pass through.
 */
export function sealTruncatedResult(
  result: ToolExecResult,
  atTruncation: ToolCallSnapshot | undefined,
): ToolExecResult {
  if (atTruncation?.state === "settled" && atTruncation.ran) {
    return { ...result, content: result.content + TRUNCATED_AFTER_RUN_NOTE };
  }
  if (atTruncation?.state === "running") {
    // Running calls are not revoked by truncation: this result is the real,
    // completed outcome. Say so — the model must not re-issue it.
    return { ...result, content: result.content + TRUNCATED_COMPLETED_NOTE };
  }
  return result;
}

// User stop / mid-stream steer copy. Same three-way split as truncation:
// a call that never started is safe to re-issue, a finished one keeps its real
// result untouched, and one still running when the stop landed is unknown.
// Every string starts with "[interrupted:" so the UI classifier
// (apps/web/src/state/toolResultDisplay.ts classifyInterruptedResult) files it
// under not_started / steer_skipped / outcome_unknown.

/** Stub for a call that had not started when the user stopped the turn. */
export const USER_INTERRUPTED_CALL =
  "[interrupted: the user stopped the turn before this tool started, so it had no effect. " +
  "Re-issue it only if the user still wants it.]";

/** Replaces the result of a call that was still running when the user stopped the turn. */
export const USER_INTERRUPTED_WHILE_RUNNING =
  "[interrupted: the user stopped the turn while this tool was still running. It was sent an " +
  "abort, so it may have completed, stopped partway, or had no effect — its outcome is UNKNOWN. " +
  "Inspect the current state (files, git status, processes) before running it again.]";

/** Stub for a call that had not started when a mid-stream user steer cut the response. */
export const STEERED_BEFORE_START_CALL =
  "[interrupted: a user message was injected before this tool started, so it had no effect. " +
  "It is safe to re-issue the call if still needed.]";

/**
 * Final tool_result for one call of a batch the user stopped mid-stream, given
 * its slot snapshot taken when the stop was observed (before discard()).
 * Settled calls keep their real result; pending ones already carry
 * USER_INTERRUPTED_CALL from discard() and pass through.
 */
export function sealUserInterruptedResult(
  result: ToolExecResult,
  atStop: ToolCallSnapshot | undefined,
): ToolExecResult {
  if (atStop?.state === "running") {
    const partial = result.content.trim();
    return {
      ...result,
      content: partial
        ? `${USER_INTERRUPTED_WHILE_RUNNING}\n\n[output captured from the aborted run]\n${partial}`
        : USER_INTERRUPTED_WHILE_RUNNING,
      isError: true,
      error: outcomeUnknownError("user"),
    };
  }
  return result;
}

export const PLAN_ONLY_TURN =
  "\n\nNote: this response contained only a plan update, which cost a full extra request. Next " +
  "time, send `plan` (action=update) in the same response as the tool calls for the step you're starting.";

export const MALFORMED_CALL =
  "This tool call's arguments were not valid JSON, so it was NOT executed. Re-issue it with " +
  "well-formed JSON arguments.";

/** Providers hand back a typed unparsed-input sentinel when a tool call's JSON
 * didn't parse. Detection is tag-based (not shape-guessing): extra keys on the
 * object can never evade the malformed-call guard. */
export function hasUnparsedInput(tc: ToolUseBlock): boolean {
  return readUnparsedInput(tc.input) !== null;
}

/** Re-export — implementation lives with the other degeneration modes. */
export { looksLikePseudoToolCall } from "@codepilot/context/textDegeneration.js";

/** Whether a provider error means "the prompt is too long for the context
 * window" — recoverable by compacting and retrying, unlike a transient
 * network error. Matches the common phrasings
 * across OpenAI / Anthropic / gateways. */
export function isContextOverflowError(message: string): boolean {
  return /context[_ ]length|maximum context|too (?:long|many tokens)|exceeds? the (?:model'?s )?(?:maximum )?context|prompt is too long|reduce the length|input length|context window (?:exceeded|too)/i.test(
    message,
  );
}

/** Resolves true after `ms`, or false as soon as `signal` aborts. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
