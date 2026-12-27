// Run-scoped ledger of completed tool executions. The key is the assistant
// message, the call's index in that message, the tool name, and a hash of
// the input — never the provider call id alone. Gateways reuse ids such as
// `call_0` across responses; treating a reused id as a replay skips the
// second write. Replaying the same sealed call still returns the recorded
// result so a non-idempotent side effect does not run twice.

import { createHash } from "node:crypto";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ToolExecResult } from "../agentTools.js";

export interface ExecLedger {
  /** Attach the assistant message and index this call belongs to. */
  bind(tc: ToolUseBlock, messageId: string, callIndex: number): void;
  /** Prior result for this exact sealed call, marked as a replay. */
  replay(tc: ToolUseBlock): ToolExecResult | undefined;
  /** Record a completed execution. Error results count — a denial must not
   * re-prompt the user when the model re-issues the same sealed call. */
  record(tc: ToolUseBlock, result: ToolExecResult): void;
}

interface BoundCall {
  messageId: string;
  callIndex: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(",")}}`;
}

export function execInputHash(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

export function execLedgerKey(bound: BoundCall, tc: ToolUseBlock): string {
  return `${bound.messageId}\0${bound.callIndex}\0${tc.name}\0${execInputHash(tc.input)}`;
}

export function createExecLedger(): ExecLedger {
  const done = new Map<string, ToolExecResult>();
  const bound = new WeakMap<ToolUseBlock, BoundCall>();

  function keyOf(tc: ToolUseBlock): string | undefined {
    const identity = bound.get(tc);
    if (!identity) return undefined;
    return execLedgerKey(identity, tc);
  }

  return {
    bind(tc, messageId, callIndex) {
      bound.set(tc, { messageId, callIndex });
    },
    replay(tc) {
      const key = keyOf(tc);
      if (!key) return undefined;
      const prior = done.get(key);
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
      const key = keyOf(tc);
      if (!key || done.has(key)) return;
      done.set(key, { ...result });
    },
  };
}

/** Bind every call in a sealed assistant message before the batch drains. */
export function bindExecBatch(ledger: ExecLedger | undefined, messageId: string, toolCalls: readonly ToolUseBlock[]): void {
  if (!ledger) return;
  for (let i = 0; i < toolCalls.length; i++) {
    ledger.bind(toolCalls[i]!, messageId, i);
  }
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
