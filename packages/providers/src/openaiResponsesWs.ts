// Responses WebSocket transport: incremental continuation on a reused socket,
// with a full HTTP resend when the socket cannot carry the request.

import WebSocket from "ws";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { consumeResponsesEvents, ResponsesContinuationError, ResponsesWsExpiredError, type ResponsesWireEvent } from "./openaiResponsesApi.js";
import { StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";

export type ResponsesWsFallbackReason = "disconnect" | "expiry" | "oversized" | "unsupported";

export interface ResponsesTransportStats {
  transport: "websocket" | "http";
  fallbackReason?: ResponsesWsFallbackReason | undefined;
  ttftMs: number;
  uplinkBytes: number;
  continued: boolean;
}

export class ResponsesWsFallbackError extends Error {
  readonly reason: ResponsesWsFallbackReason;
  constructor(reason: ResponsesWsFallbackReason, message: string) {
    super(message);
    this.name = "ResponsesWsFallbackError";
    this.reason = reason;
  }
}

const DEFAULT_MAX_MESSAGE_BYTES = 15 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 5_000;

export function responsesWebSocketUrl(httpUrl: string): string {
  if (httpUrl.startsWith("https://")) return `wss://${httpUrl.slice("https://".length)}`;
  if (httpUrl.startsWith("http://")) return `ws://${httpUrl.slice("http://".length)}`;
  return httpUrl;
}

export function shouldAttemptResponsesWebSocket(httpUrl: string, override?: boolean): boolean {
  if (override === false) return false;
  if (override === true) return true;
  try {
    const host = new URL(httpUrl).hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
  } catch {
    return false;
  }
  // Fetch-stubbed unit tests talk to example.com; keep them on HTTP.
  if (process.env.VITEST) return false;
  return true;
}

function continuationKey(body: Record<string, unknown>): string {
  return JSON.stringify({
    model: body.model ?? null,
    instructions: body.instructions ?? null,
    tools: body.tools ?? null,
    tool_choice: body.tool_choice ?? null,
    reasoning: body.reasoning ?? null,
  });
}

function itemKey(item: unknown): string {
  return JSON.stringify(item);
}

function prefixDelta(previous: unknown[], next: unknown[]): unknown[] | null {
  if (previous.length === 0 || next.length < previous.length) return null;
  for (let i = 0; i < previous.length; i++) {
    if (itemKey(previous[i]) !== itemKey(next[i])) return null;
  }
  return next.slice(previous.length);
}

interface ContinuationState {
  responseId: string;
  input: unknown[];
  key: string;
}

interface SocketQueue {
  sock: WebSocket;
  messages: string[];
  waiters: Array<{
    resolve: (value: string | null) => void;
    reject: (err: Error) => void;
  }>;
  closed: boolean;
  closeError?: Error | undefined;
  maxMessageBytes: number;
}

function enqueue(queue: SocketQueue, text: string | null, err?: Error): void {
  if (err) queue.closeError = err;
  if (text === null) queue.closed = true;
  const waiter = queue.waiters.shift();
  if (waiter) {
    if (err) waiter.reject(err);
    else waiter.resolve(text);
    return;
  }
  if (text !== null) queue.messages.push(text);
}

async function nextMessage(queue: SocketQueue, idleMs: number | undefined, signal?: AbortSignal): Promise<string | null> {
  if (queue.messages.length > 0) return queue.messages.shift()!;
  if (queue.closeError) throw queue.closeError;
  if (queue.closed) return null;
  return await new Promise<string | null>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      resolve(null);
    };
    const timer =
      idleMs && idleMs > 0
        ? setTimeout(() => {
            cleanup();
            reject(new StreamStallError(`Responses websocket idle for ${idleMs}ms`));
          }, idleMs)
        : undefined;
    const waiter = {
      resolve: (value: string | null) => {
        cleanup();
        resolve(value);
      },
      reject: (err: Error) => {
        cleanup();
        reject(err);
      },
    };
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const idx = queue.waiters.indexOf(waiter);
      if (idx >= 0) queue.waiters.splice(idx, 1);
    };
    queue.waiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function attachSocket(sock: WebSocket, maxMessageBytes: number): SocketQueue {
  const queue: SocketQueue = {
    sock,
    messages: [],
    waiters: [],
    closed: false,
    maxMessageBytes,
  };
  sock.on("message", (data) => {
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    enqueue(queue, text);
  });
  sock.on("close", (code, reason) => {
    const text = reason.toString("utf8");
    if (code === 1009 || /message too (big|large)|max.*payload/i.test(text)) {
      enqueue(queue, null, new ResponsesWsFallbackError("oversized", text || "websocket message too large"));
      return;
    }
    if (code === 1001 || /expired|going away|connection limit/i.test(text)) {
      enqueue(queue, null, new ResponsesWsExpiredError(text || "Responses websocket connection expired"));
      return;
    }
    enqueue(queue, null, queue.closed ? undefined : new StreamReadError("Responses websocket closed"));
  });
  sock.on("error", (err) => {
    enqueue(queue, null, new StreamReadError(err.message, { cause: err }));
  });
  return queue;
}

async function connectSocket(url: string, headers: Record<string, string>, signal: AbortSignal | undefined, maxMessageBytes: number): Promise<SocketQueue> {
  return await new Promise<SocketQueue>((resolve, reject) => {
    const sock = new WebSocket(url, { headers });
    let settled = false;
    const finish = (err?: Error, queue?: SocketQueue): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        try {
          sock.close();
        } catch {
          /* already closed */
        }
        reject(err);
        return;
      }
      resolve(queue!);
    };
    const timer = setTimeout(() => {
      finish(new ResponsesWsFallbackError("unsupported", "Responses websocket handshake timed out"));
    }, CONNECT_TIMEOUT_MS);
    const onAbort = (): void => finish(new StreamReadError("Responses websocket connect aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    sock.once("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      finish(new ResponsesWsFallbackError("unsupported", `Responses websocket upgrade failed with HTTP ${status}`));
    });
    sock.once("open", () => finish(undefined, attachSocket(sock, maxMessageBytes)));
    sock.once("error", (err) => {
      finish(new ResponsesWsFallbackError("unsupported", err.message));
    });
  });
}

function wireEvents(queue: SocketQueue, idleMs: number | undefined, signal?: AbortSignal): AsyncIterable<ResponsesWireEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        const text = await nextMessage(queue, idleMs, signal);
        if (text === null) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          continue;
        }
        const event = typeof parsed.type === "string" ? parsed.type : typeof parsed.event === "string" ? parsed.event : "";
        if (!event || event === "responsesapi.websocket_timing") continue;
        yield { event, data: parsed, raw: text };
      }
    },
  };
}

export class ResponsesWsSession {
  private queue: SocketQueue | null = null;
  private continuation: ContinuationState | null = null;
  private unsupported = false;
  lastStats: ResponsesTransportStats | null = null;

  constructor(private readonly maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES) {}

  get disabled(): boolean {
    return this.unsupported;
  }

  markUnsupported(): void {
    this.unsupported = true;
    this.close();
  }

  close(): void {
    const queue = this.queue;
    this.queue = null;
    if (!queue) return;
    try {
      queue.sock.close();
    } catch {
      /* already closed */
    }
  }

  async *stream(opts: {
    httpUrl: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    signal?: AbortSignal | undefined;
    idleMs?: number | undefined;
  }): AsyncIterable<StreamEvent> {
    if (this.unsupported) {
      throw new ResponsesWsFallbackError("unsupported", "Responses websocket is not supported");
    }
    const started = Date.now();
    let firstTokenAt: number | undefined;
    let continued = false;
    let uplinkBytes = 0;
    const fullInput = Array.isArray(opts.body.input) ? (opts.body.input as unknown[]) : [];
    const key = continuationKey(opts.body);

    const sendOnce = async (forceFull: boolean): Promise<void> => {
      if (!this.queue || this.queue.closed || this.queue.sock.readyState !== WebSocket.OPEN) {
        this.close();
        this.queue = await connectSocket(responsesWebSocketUrl(opts.httpUrl), opts.headers, opts.signal, this.maxMessageBytes);
        this.continuation = forceFull ? null : this.continuation;
      }
      const payload: Record<string, unknown> = {
        type: "response.create",
        ...opts.body,
      };
      const prev = this.continuation;
      if (!forceFull && prev && prev.key === key) {
        const delta = prefixDelta(prev.input, fullInput);
        if (delta) {
          payload.previous_response_id = prev.responseId;
          payload.input = delta;
          continued = true;
        }
      }
      const text = JSON.stringify(payload);
      uplinkBytes = Buffer.byteLength(text);
      if (uplinkBytes > this.queue!.maxMessageBytes) {
        throw new ResponsesWsFallbackError("oversized", "Responses websocket request exceeds the message size limit");
      }
      this.queue!.sock.send(text);
    };

    const run = async function* (session: ResponsesWsSession, forceFull: boolean): AsyncIterable<StreamEvent> {
      await sendOnce(forceFull);
      let responseId: string | undefined;
      try {
        for await (const ev of consumeResponsesEvents(wireEvents(session.queue!, opts.idleMs, opts.signal), opts.signal, {
          onResponseId: (id) => {
            responseId = id;
          },
        })) {
          if (firstTokenAt === undefined && (ev.kind === "text_delta" || ev.kind === "thinking_delta" || ev.kind === "tool_call")) {
            firstTokenAt = Date.now();
          }
          yield ev;
        }
      } catch (err) {
        if (err instanceof ResponsesWsExpiredError) {
          session.continuation = null;
          session.close();
          throw new ResponsesWsFallbackError("expiry", err.message);
        }
        if (err instanceof ResponsesContinuationError) {
          session.continuation = null;
          throw err;
        }
        if (err instanceof ResponsesWsFallbackError) throw err;
        if (err instanceof StreamReadError || err instanceof StreamTruncatedError || err instanceof StreamStallError) {
          session.continuation = null;
          session.close();
          throw new ResponsesWsFallbackError("disconnect", err.message);
        }
        throw err;
      }
      if (responseId) {
        session.continuation = { responseId, input: fullInput, key };
      }
    };

    try {
      let produced = false;
      const track = async function* (source: AsyncIterable<StreamEvent>): AsyncIterable<StreamEvent> {
        for await (const ev of source) {
          produced = true;
          yield ev;
        }
      };
      try {
        yield* track(run(this, false));
      } catch (err) {
        if (!produced && err instanceof ResponsesContinuationError) {
          yield* track(run(this, true));
        } else if (!produced && err instanceof ResponsesWsFallbackError && err.reason === "expiry") {
          this.close();
          yield* track(run(this, true));
        } else {
          throw err;
        }
      }
      this.lastStats = {
        transport: "websocket",
        ttftMs: (firstTokenAt ?? Date.now()) - started,
        uplinkBytes,
        continued,
      };
    } catch (err) {
      if (err instanceof ResponsesWsFallbackError) {
        if (err.reason === "unsupported") this.markUnsupported();
        this.lastStats = {
          transport: "websocket",
          fallbackReason: err.reason,
          ttftMs: (firstTokenAt ?? Date.now()) - started,
          uplinkBytes,
          continued,
        };
      }
      throw err;
    }
  }
}
