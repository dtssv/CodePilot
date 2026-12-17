// AbortSignal linking for tools that need their own controller: cancellation
// forwarded from the tool context reaches every fetch/child process, while
// release() detaches the one-shot listener when execution settles.

export function linkedAbortController(signal: AbortSignal | undefined): {
  controller: AbortController;
  release: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    controller,
    release: () => signal?.removeEventListener("abort", onAbort),
  };
}
