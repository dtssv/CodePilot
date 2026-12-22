/** Event coalescing for streaming transcript traffic.
 *
 * Streaming sessions emit events per token; dispatching each one as its own
 * UI commit multiplies render work by the token count for no perceptible
 * benefit — a frame of latency is ~16ms regardless. The coalescer preserves
 * the two properties that matter:
 *
 * - **Latency for sparse traffic**: an event arriving when nothing has been
 *   flushed recently is flushed immediately (leading edge), so the first
 *   token of a reply paints without added delay.
 * - **Throughput for bursts**: events arriving inside the window join one
 *   batch, so a token stream or a history replay compresses into one commit
 *   per frame instead of one per event.
 *
 * Ordering: consumers that dispatch non-event control actions must flush
 * first (flushNow) so batched events cannot be overtaken by later control
 * flow. Timers are trailing-edge within the window only.
 */
export interface EventCoalescer<E> {
  push(event: E): void;
  /** Flush any queued events synchronously and cancel the pending timer. */
  flushNow(): void;
  /** Flush and permanently stop the coalescer; later pushes are ignored. */
  dispose(): void;
  /** Stop and drop pending events without flushing. Consumers whose event
   * stream is replayed from scratch after resubscription must discard on
   * teardown: flushing there would fold pre-teardown events into a state
   * that the replay then rebuilds, duplicating or resurrecting rows. */
  discard(): void;
  /** Count of events currently waiting for the window. */
  readonly pending: number;
}

export function createEventCoalescer<E>(
  flush: (events: E[]) => void,
  windowMs = 16,
  now: () => number = () => Date.now(),
  schedule: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
  cancel: (handle: unknown) => void = (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
): EventCoalescer<E> {
  let queue: E[] = [];
  let timer: unknown = null;
  let lastFlush = -Infinity;
  let stopped = false;

  const fire = (): void => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    lastFlush = now();
    flush(batch);
  };

  return {
    push(event) {
      if (stopped) return;
      queue.push(event);
      if (timer !== null) return;
      const elapsed = now() - lastFlush;
      if (elapsed >= windowMs) {
        fire();
      } else {
        timer = schedule(fire, windowMs - elapsed);
      }
    },
    flushNow: fire,
    dispose() {
      stopped = true;
      fire();
    },
    discard() {
      stopped = true;
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      queue = [];
    },
    get pending() {
      return queue.length;
    },
  };
}
