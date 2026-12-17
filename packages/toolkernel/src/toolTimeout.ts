// Uniform wall-clock enforcement for ToolDef.timeoutMs. One mechanism for
// every tool: expiry aborts the linked controller (reaching the tool through
// ctx.signal), and after the grace window the caller observes a structured
// timeout error even if the tool never returns — a late success no longer
// counts once the contracted budget is exceeded.

import type { ToolResult } from "./types.js";

export class ToolTimeoutError extends Error {
  readonly code = "tool_timeout";

  constructor(
    readonly toolName: string,
    readonly timeoutMs: number,
  ) {
    super(`tool ${toolName} timed out after ${timeoutMs}ms`);
    this.name = "ToolTimeoutError";
  }
}

export function toolTimeoutResult(err: ToolTimeoutError): ToolResult {
  return { content: err.message, isError: true };
}

/** Race `fn` against a wall-clock budget. Expiry first invokes `onTimeout`
 * (typically aborting the execution controller), then waits `graceMs` for
 * cooperative cleanup before rejecting. Even a late success is reported as a
 * timeout: the run exceeded its contracted budget. The caller supplies the
 * domain-specific error object so tool and sub-agent timeouts keep distinct
 * codes/messages while sharing exactly one race implementation. */
export async function withTimeoutBudget<T>(opts: {
  fn: () => Promise<T>;
  timeoutMs: number | undefined;
  onTimeout: (() => void) | undefined;
  graceMs: number;
  createTimeoutError: (timeoutMs: number) => Error;
}): Promise<T> {
  const { fn, timeoutMs, onTimeout, graceMs } = opts;
  if (!timeoutMs || timeoutMs <= 0) return await fn();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetExceeded = false;
  const timeoutError = opts.createTimeoutError(timeoutMs);
  const observed = fn().then(
    (value) => {
      if (budgetExceeded) throw timeoutError;
      return value;
    },
    (err) => {
      if (budgetExceeded) throw timeoutError;
      throw err;
    },
  );
  const timeout = new Promise<never>((_, reject) => {
    budgetTimer = setTimeout(() => {
      budgetExceeded = true;
      try {
        onTimeout?.();
      } catch {
        /* cancellation hooks must not mask the timeout */
      }
      drainTimer = setTimeout(() => reject(timeoutError), graceMs);
    }, timeoutMs);
  });
  try {
    return await Promise.race([observed, timeout]);
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
    if (drainTimer) clearTimeout(drainTimer);
  }
}

/** Race `fn` against the wall-clock budget for a ToolDef execution. */
export function withToolTimeout<T>(
  toolName: string,
  fn: () => Promise<T>,
  timeoutMs: number | undefined,
  onTimeout: (() => void) | undefined,
  graceMs: number,
): Promise<T> {
  return withTimeoutBudget({
    fn,
    timeoutMs,
    onTimeout,
    graceMs,
    createTimeoutError: (ms) => new ToolTimeoutError(toolName, ms),
  });
}
