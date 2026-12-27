// Minimal SSE (text/event-stream) parser over a ReadableStream<Uint8Array>.
// Yields decoded `data: ...` payloads. Honours `event:`, multi-line data,
// keep-alive comments and SSE terminators.

export interface SseFrame {
  event: string;
  data: string;
}

const decoder = new TextDecoder("utf-8");

/** A read error from the underlying stream (TCP reset, proxy disconnect).
 * Distinct from a clean EOF: adapters can classify it as transient and resume. */
export class StreamReadError extends Error {
  constructor(message: string, options?: { cause?: unknown | undefined }) {
    super(message);
    this.name = "StreamReadError";
    if (options && "cause" in options) {
      (this as { cause?: unknown | undefined }).cause = options.cause;
    }
  }
}

/** The stream ended cleanly but without the protocol's terminal marker. */
export class StreamTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamTruncatedError";
  }
}

/** No bytes arrived within the idle budget. Distinct from a read error (the
 * transport is not broken — it is silent): half-open TCP, a stalled provider
 * or a hung gateway otherwise parks `reader.read` forever and the session
 * looks alive but never progresses. Classified as transient like a read
 * error — a stall on one attempt is exactly what retry/failover exists for. */
export class StreamStallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamStallError";
  }
}

/** Default idle budget: generous enough for first-token latency on huge
 * cached prompts and extended-thinking pauses, fatal only to true stalls. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  opts?: { idleTimeoutMs?: number | undefined },
): AsyncIterable<SseFrame> {
  const reader = stream.getReader();
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  // Abort must interrupt a blocked `reader.read` immediately — not only
  // between chunks. The model often stalls mid-generation (slow token, or no
  // first token yet); if we only checked the flag at the top of the loop, a
  // cancel would sit parked inside `await reader.read` until the next chunk
  // happened to arrive, so the "stop" button appeared dead. We race each read
  // against an abort promise and cancel the reader the moment the signal fires.
  let abortReject: ((e: unknown) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortReject = reject;
  });
  // Never let this promise surface as an unhandled rejection: when the normal
  // read path wins the race (or the stream ends), nothing awaits abortPromise,
  // so a later reject would otherwise be reported as unhandled.
  abortPromise.catch(() => {});
  const onAbort = (): void => {
    abortReject?.(new DOMException("aborted", "AbortError"));
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  // Idle watchdog state shared across read windows: the deadline anchors to
  // the last PROGRESS frame, not the last byte. A gateway that keeps the
  // connection warm with pings while never starting the response is a true
  // stall — the session looks alive yet never progresses — so SSE comments
  // and `ping` events do not extend the deadline. Content and lifecycle
  // frames do: token drip and thinking deltas reset it continuously.
  let progressAt = Date.now();
  const budgetMs = opts?.idleTimeoutMs;

  try {
    while (true) {
      if (signal?.aborted) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return;
      }
      let value: Uint8Array | undefined;
      let done = false;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const stallRemaining = (): number => progressAt + (budgetMs ?? 0) - Date.now();
      const stallPromise =
        budgetMs !== undefined
          ? new Promise<never>((_, reject) => {
              stallTimer = setTimeout(
                () => {
                  reject(new StreamStallError(`stream stalled: no progress frames for ${budgetMs}ms`));
                },
                Math.max(1, stallRemaining()),
              );
            })
          : null;
      // Same unhandled-rejection guard as abortPromise: the losing promise of
      // the race must never surface as an unhandled rejection.
      stallPromise?.catch(() => {});
      try {
        // Whichever settles first: the next chunk, an abort, or the stall watchdog.
        const r = await Promise.race(stallPromise ? [reader.read(), abortPromise, stallPromise] : [reader.read(), abortPromise]);
        value = r.value;
        done = r.done;
      } catch (err) {
        // Abort fired while blocked on read — stop cleanly. A real read error
        // (TCP reset, proxy disconnect) must surface so the provider adapter
        // can classify it as transient; swallowing it made a truncated stream
        // look like a normal completion.
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        // A stall is already the diagnostic error — do not rewrap it as a
        // generic read failure (its identity drives transient classification).
        if (err instanceof StreamStallError) throw err;
        throw new StreamReadError(`stream read failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Process complete lines.
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        buffer = buffer.slice(idx + 1);
        if (line === "") {
          // Dispatch the event. Keep-alive pings carry no response progress:
          // they prove the TCP pipe is warm, nothing more.
          if (dataLines.length > 0) {
            if (currentEvent !== "ping") progressAt = Date.now();
            yield { event: currentEvent, data: dataLines.join("\n") };
          }
          currentEvent = "message";
          dataLines = [];
          continue;
        }
        if (line.startsWith(":")) {
          // Comment, ignore.
          continue;
        }
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const field = line.slice(0, colon);
        let valuePart = line.slice(colon + 1);
        if (valuePart.startsWith(" ")) valuePart = valuePart.slice(1);
        if (field === "event") {
          currentEvent = valuePart;
        } else if (field === "data") {
          dataLines.push(valuePart);
        } else if (field === "id" || field === "retry") {
          // Not used.
        }
      }
    }
    // Flush any trailing event without a final blank line.
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}
