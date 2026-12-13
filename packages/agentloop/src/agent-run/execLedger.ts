// Turn-scoped ledger of completed tool executions keyed by tool_use id.
// A retry that re-issues an already-completed id must reuse the recorded
// result — re-running a non-idempotent side effect (bash append, git commit)
// because a stream died afterwards is the exact corruption class the
// no-replay invariant exists to prevent.

import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ToolExecResult } from "../agent-tools.js";

export interface ExecLedger {
  /** Prior result for an already-completed id, marked as a replay. */
  replay(tc: ToolUseBlock): ToolExecResult | undefined;
  /** Record a completed execution. Error results count — a denial must not
   * re-prompt the user when the model re-issues the call after a retry. */
  record(tc: ToolUseBlock, result: ToolExecResult): void;
}

export function createExecLedger(): ExecLedger {
  const done = new Map<string, ToolExecResult>();
  return {
    replay(tc) {
      const prior = done.get(tc.id);
      if (!prior) return undefined;
      return {
        ...prior,
        content:
          `[dedup: this exact call already ran earlier in this turn — ` +
          `re-issuing it does not re-execute the tool. Original result follows.]\n` +
          prior.content,
      };
    },
    record(tc, result) {
      if (!done.has(tc.id)) done.set(tc.id, { ...result });
    },
  };
}

/** Wrap an execution closure with ledger replay/record semantics. */
export function withExecLedger(
  ledger: ExecLedger | undefined,
  run: (tc: ToolUseBlock) => Promise<ToolExecResult>,
): (tc: ToolUseBlock) => Promise<ToolExecResult> {
  if (!ledger) return run;
  return async (tc) => {
    const prior = ledger.replay(tc);
    if (prior) return prior;
    const result = await run(tc);
    if (!result.aborted) ledger.record(tc, result);
    return result;
  };
}
