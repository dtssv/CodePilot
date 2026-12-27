// Abort detection + read/write concurrency barrier for a turn's tool calls.

import type { PermissionLevel } from "@codepilot/kernel/types.js";
import type { ToolExecResult } from "./agentTools.js";

/** True when a thrown value is a user/system abort (DOMException or Node). */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: string | undefined;
    message?: string | undefined;
    code?: string | undefined;
  };
  if (e.name === "AbortError") return true;
  if (e.code === "ABORT_ERR") return true;
  return isAbortMessage(e.message ?? "");
}

/** Match AbortError messages across runtimes (Node undici / browsers). */
export function isAbortMessage(message: string): boolean {
  return /this operation was aborted/i.test(message) || /^aborted$/i.test(message.trim()) || /the operation was aborted/i.test(message);
}

/**
 * Whether a tool can run concurrently with others in the same turn based on
 * its permission tier alone. Read-only and network tools parallelize;
 * write/execute tools serialize. Fail-closed: unknown permission is NOT
 * parallel-safe. Prefer {@link ToolDef.mayOverlap} when a tool can prove
 * a specific call is safe to overlap (e.g. `git status`).
 */
export function isParallelSafeTool(permission: PermissionLevel | undefined): boolean {
  return permission === "read" || permission === "network";
}

/** Result stub for tool calls skipped because a mid-run steer arrived. */
const STEER_SKIPPED_RESULT: ToolExecResult = {
  content: "[interrupted: a user message was injected before this tool started, so it had no effect. " + "It is safe to re-issue the call if still needed.]",
  isError: true,
};

const STOP_SKIPPED_RESULT: ToolExecResult = {
  content: "[interrupted: the user stopped the turn before this tool started, so it had no effect. " + "Re-issue it only if the user still wants it.]",
  isError: true,
  error: { code: "cancelled", retryable: true, origin: "user" },
};

/**
 * First-failure semantics, made explicit: a tool whose execution throws
 * (a contract violation, since tools report failures as isError values) is
 * isolated to its own error result. The throw must never reject
 * the batch: Promise.all would abandon the other indices, lose sibling
 * results still in flight, and crash the turn with an exception instead of
 * completing it with per-call outcomes. Aborts are NOT isolated — user
 * cancellation must propagate so the batch stops.
 */
async function runIsolatingThrow(call: () => Promise<ToolExecResult>): Promise<ToolExecResult> {
  try {
    return await call();
  } catch (err) {
    if (isAbortError(err)) throw err;
    return {
      content:
        `[tool execution crashed: ${(err as Error)?.message ?? String(err)} — ` +
        `this is a tool bug; the failure is isolated to this call and sibling calls were unaffected]`,
      isError: true,
    };
  }
}

/** Default cap on parallel-safe tool calls running concurrently in one turn. */
const DEFAULT_MAX_TOOL_CONCURRENCY = 10;

export function normalizeToolConcurrency(maxConcurrency: number | undefined): number {
  if (typeof maxConcurrency === "number" && Number.isFinite(maxConcurrency) && maxConcurrency >= 1) {
    return Math.floor(maxConcurrency);
  }
  return DEFAULT_MAX_TOOL_CONCURRENCY;
}

/**
 * Execute a turn's tool calls with a read/write barrier, returning results in
 * original call order. Reads parallelize (up to `maxConcurrency`, default 10),
 * writes serialize.
 *
 * `shouldPause`: checked between batches after the first; when true the rest are
 * marked interrupted, so a mid-tools steer lands at the next turn boundary
 * sooner. Callers gate out steers that were already pending when tools began.
 */
export async function runToolsWithBarrier<T>(
  calls: readonly T[],
  isParallelSafe: (call: T) => boolean,
  run: (call: T) => Promise<ToolExecResult>,
  opts?: {
    shouldPause?: (() => boolean) | undefined;
    shouldAbort?: (() => boolean) | undefined;
    maxConcurrency?: number | undefined;
  },
): Promise<ToolExecResult[]> {
  const results = new Array<ToolExecResult>(calls.length);
  const limit = normalizeToolConcurrency(opts?.maxConcurrency);
  let i = 0;
  let finishedBatch = false;
  const skipRest = (stub: ToolExecResult): void => {
    for (; i < calls.length; i++) results[i] = { ...stub };
  };
  while (i < calls.length) {
    if (opts?.shouldAbort?.()) {
      skipRest(STOP_SKIPPED_RESULT);
      break;
    }
    if (finishedBatch && opts?.shouldPause?.()) {
      skipRest(STEER_SKIPPED_RESULT);
      break;
    }
    if (isParallelSafe(calls[i]!)) {
      // Gather the maximal run of adjacent parallel-safe calls and run them
      // together with bounded concurrency; a mutating call (or the end) closes
      // the batch.
      const start = i;
      while (i < calls.length && isParallelSafe(calls[i]!)) i++;
      const batchCalls = calls.slice(start, i);
      const workers = Math.min(limit, batchCalls.length);
      let next = 0;
      const runWorker = async (): Promise<void> => {
        while (next < batchCalls.length) {
          if (opts?.shouldAbort?.()) {
            const idx = next++;
            results[start + idx] = { ...STOP_SKIPPED_RESULT };
            continue;
          }
          const idx = next++;
          results[start + idx] = await runIsolatingThrow(() => run(batchCalls[idx]!));
        }
      };
      await Promise.all(Array.from({ length: workers }, () => runWorker()));
    } else {
      // Exclusive: nothing else runs while this mutating call is in flight.
      results[i] = await runIsolatingThrow(() => run(calls[i]!));
      i++;
    }
    finishedBatch = true;
  }
  return results;
}
