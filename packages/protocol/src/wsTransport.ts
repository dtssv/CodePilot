/**
 * WebSocket transport: backpressure-bounded frame writer. Split from ws.ts.
 */

import { type WebSocket } from "ws";
import { type RpcTransport } from "./rpc.js";

export interface WebSocketBackpressureOptions {
  /** Maximum frames waiting for the socket's current send to flush. Default 4096. */
  maxQueuedMessages?: number | undefined;
  /** Soft maximum bytes waiting to flush. Default 4 MiB; one oversized frame is admitted. */
  maxQueuedBytes?: number | undefined;
  /** Maximum complete inbound NDJSON lines retained while the RPC read loop is busy. Default 4096. */
  maxInboundMessages?: number | undefined;
  /** Maximum bytes retained in complete inbound NDJSON lines. Default 32 MiB. */
  maxInboundBytes?: number | undefined;
}

type OutboundFrame = {
  payload: string;
  bytes: number;
  resolve: () => void;
  reject: (err: Error) => void;
};

const DEFAULT_MAX_QUEUED_MESSAGES = 4096;

const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

const WRITE_STALL_MS = 60_000;

const DEFAULT_MAX_INBOUND_MESSAGES = 4096;

const DEFAULT_MAX_INBOUND_BYTES = 32 * 1024 * 1024;

/**
 * `RpcTransport` over one WebSocket. Wire stays NDJSON-shaped; inbound frames
 * are split on newlines so batched frames still work. Outbound writes are
 * serialized and bounded; overflow or a stalled write drops the connection
 * explicitly instead of growing memory without bound.
 */
export class WebSocketTransport implements RpcTransport {
  private readonly queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;
  private readonly outbound: OutboundFrame[] = [];
  private outboundBytes = 0;
  private inflight: OutboundFrame | null = null;
  private outboundError: Error | null = null;
  private writeStallTimer: NodeJS.Timeout | null = null;
  private writeStallBaseline = 0;
  private readonly maxQueuedMessages: number;
  private readonly maxQueuedBytes: number;
  private readonly maxInboundMessages: number;
  private readonly maxInboundBytes: number;
  private inboundBytes = 0;

  constructor(
    private readonly socket: WebSocket,
    backpressure: WebSocketBackpressureOptions = {},
  ) {
    this.maxQueuedMessages = backpressure.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_MESSAGES;
    this.maxQueuedBytes = backpressure.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    this.maxInboundMessages = backpressure.maxInboundMessages ?? DEFAULT_MAX_INBOUND_MESSAGES;
    this.maxInboundBytes = backpressure.maxInboundBytes ?? DEFAULT_MAX_INBOUND_BYTES;
    socket.on("message", (data: unknown, isBinary?: boolean) => {
      // Binary frames are not part of the protocol; ignoring them keeps a
      // stray frame from desynchronising the JSON-RPC stream.
      if (isBinary) return;
      this.push(toText(data));
    });
    socket.on("close", () => {
      this.failOutbound(new Error("websocket closed"), false);
      this.end();
    });
    socket.on("error", () => {
      this.failOutbound(new Error("websocket error"), false);
      this.end();
    });
  }

  write(line: string): Promise<void> {
    if (this.ended || this.outboundError) {
      return Promise.reject(this.outboundError ?? new Error("websocket transport closed"));
    }
    const payload = line.endsWith("\n") ? line.slice(0, -1) : line;
    const frame: OutboundFrame = {
      payload,
      bytes: Buffer.byteLength(payload),
      resolve: () => undefined,
      reject: () => undefined,
    };
    const written = new Promise<void>((resolve, reject) => {
      frame.resolve = resolve;
      frame.reject = reject;
    });
    this.outbound.push(frame);
    this.outboundBytes += frame.bytes;
    if (this.outbound.length > this.maxQueuedMessages || (this.outbound.length > 1 && this.outboundBytes > this.maxQueuedBytes)) {
      this.failOutbound(new Error("websocket outbound queue overflow"), true);
      return written;
    }
    this.pumpOutbound();
    return written;
  }

  readLine(): Promise<string | null> {
    const next = this.takeQueued();
    if (next !== undefined) return Promise.resolve(next);
    if (this.ended) return Promise.resolve(null);
    if (this.waiter) return Promise.reject(new Error("readLine re-entered"));
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): void {
    if (this.ended) return;
    this.failOutbound(new Error("websocket transport closed"), false);
    this.end();
    try {
      this.socket.close(1000, "server closing");
    } catch {
      /* already gone */
    }
  }

  private pumpOutbound(): void {
    if (this.inflight || this.outboundError || this.outbound.length === 0) return;
    const frame = this.outbound.shift()!;
    this.outboundBytes -= frame.bytes;
    this.inflight = frame;
    const complete = (err?: Error | null): void => {
      this.clearWriteStall();
      if (this.inflight === frame) this.inflight = null;
      if (err) {
        frame.reject(err);
        this.failOutbound(err, true);
        return;
      }
      frame.resolve();
      this.pumpOutbound();
    };
    try {
      this.socket.send(frame.payload, (err?: Error) => complete(err ?? null));
      if (this.inflight === frame) this.watchWriteStall(frame);
    } catch (err) {
      complete(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private watchWriteStall(frame: OutboundFrame): void {
    this.clearWriteStall();
    this.writeStallBaseline = this.socket.bufferedAmount;
    const check = (): void => {
      if (this.inflight !== frame || this.outboundError) return;
      const held = this.socket.bufferedAmount;
      if (held >= this.writeStallBaseline) {
        this.failOutbound(new Error("websocket outbound write stalled"), true);
        return;
      }
      this.writeStallBaseline = held;
      this.writeStallTimer = setTimeout(check, WRITE_STALL_MS);
      this.writeStallTimer.unref?.();
    };
    this.writeStallTimer = setTimeout(check, WRITE_STALL_MS);
    this.writeStallTimer.unref?.();
  }

  private clearWriteStall(): void {
    if (!this.writeStallTimer) return;
    clearTimeout(this.writeStallTimer);
    this.writeStallTimer = null;
  }

  private failOutbound(err: Error, terminateSocket: boolean): void {
    this.clearWriteStall();
    if (!this.outboundError) this.outboundError = err;
    const failure = this.outboundError;
    if (this.inflight) {
      this.inflight.reject(failure);
      this.inflight = null;
    }
    for (const frame of this.outbound.splice(0)) {
      frame.reject(failure);
    }
    this.outboundBytes = 0;
    if (terminateSocket) {
      // A close frame would wait behind the very bytes the peer is not reading.
      try {
        this.socket.terminate();
      } catch {
        /* already gone */
      }
    }
  }

  private push(text: string): void {
    if (this.ended) return;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const bytes = Buffer.byteLength(line);
      if (bytes > this.maxInboundBytes || this.queue.length >= this.maxInboundMessages || this.inboundBytes + bytes > this.maxInboundBytes) {
        this.failInbound(new Error("websocket inbound queue overflow"));
        return;
      }
      this.queue.push(line);
      this.inboundBytes += bytes;
    }
    this.drain();
  }

  private takeQueued(): string | undefined {
    const next = this.queue.shift();
    if (next !== undefined) {
      this.inboundBytes = Math.max(0, this.inboundBytes - Buffer.byteLength(next));
    }
    return next;
  }

  private failInbound(err: Error): void {
    this.queue.length = 0;
    this.inboundBytes = 0;
    this.failOutbound(err, false);
    this.end();
    try {
      this.socket.close(1009, "message too large");
    } catch {
      /* already gone */
    }
  }

  private drain(): void {
    if (!this.waiter) return;
    const next = this.takeQueued();
    if (next === undefined) return;
    const w = this.waiter;
    this.waiter = null;
    w(next);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    // Deliver anything already buffered first; the waiter only learns about
    // EOF once the queue is empty.
    this.drain();
    if (this.waiter && this.queue.length === 0) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }
}

function toText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return String(data);
}
