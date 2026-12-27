// Pure tool-batch decision algebra for CP's
// batch drain: which calls execute, which are stubbed, and with what refusal.
// Every function here is pure and provider-free so the truncation/malformed
// matrix is unit-testable in isolation (the review's testability prescription);
// executeTurnTools consumes these instead of open-coding the decisions.

import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ToolExecResult } from "../agentTools.js";
import { hasUnparsedInput, MALFORMED_CALL, TRUNCATED_CALL } from "../agentResume.js";

/** The refusal a call gets when it cannot execute, keyed by WHY the batch is
 * refusing: truncation (output ran out of tokens mid-call — retryable
 * interruption) vs malformed (arguments never parsed — validation failure).
 * Distinct codes matter downstream: interruption invites resume, validation
 * invites the model's corrective re-emission. */
type BatchRefusal = "truncated" | "malformed";

/** Pure constructor for the refusal stub result. */
export function stubResultFor(reason: BatchRefusal): ToolExecResult {
  return reason === "truncated"
    ? {
        content: TRUNCATED_CALL,
        isError: true,
        error: { code: "interrupted", retryable: true, origin: "runtime" },
      }
    : {
        content: MALFORMED_CALL,
        isError: true,
        error: {
          code: "validation_failed",
          retryable: true,
          origin: "runtime",
        },
      };
}

type BatchCallDecision = { kind: "run" } | { kind: "stub"; result: ToolExecResult };

/** The batch-drain decision for one call: fully-parsed calls are complete
 * model intent and run even when the stream truncated afterwards (nothing in
 * flight is revoked — the truncation policy); unparseable debris is always
 * refused, with the refusal kind keyed by the batch state. Pure in tc ×
 * truncated — no scheduler, no provider. */
export function decideBatchCall(tc: ToolUseBlock, truncated: boolean): BatchCallDecision {
  if (hasUnparsedInput(tc)) {
    return {
      kind: "stub",
      result: stubResultFor(truncated ? "truncated" : "malformed"),
    };
  }
  return { kind: "run" };
}
