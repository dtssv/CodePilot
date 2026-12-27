// One abort root per user turn. Children observe the parent; aborting the
// parent aborts every descendant. Session stop, sub-agents, nested code-mode
// calls, and foreground processes all hang off this tree.

export interface CancelTree {
  readonly signal: AbortSignal;
  abort(): void;
  child(): CancelTree;
}

export function createCancelTree(parent?: AbortSignal): CancelTree {
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (parent) {
    if (parent.aborted) abort();
    else parent.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    abort,
    child() {
      return createCancelTree(controller.signal);
    },
  };
}

export function cancelledBeforeStartResult(): {
  content: string;
  isError: true;
  error: { code: "cancelled"; retryable: true; origin: "user" };
} {
  return {
    content: "[interrupted: the user stopped the turn before this tool started, so it had no effect. " + "Re-issue it only if the user still wants it.]",
    isError: true,
    error: { code: "cancelled", retryable: true, origin: "user" },
  };
}

export function signalAborted(...signals: Array<AbortSignal | undefined>): boolean {
  return signals.some((signal) => signal?.aborted === true);
}
