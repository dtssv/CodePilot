// Minimal decoder for AWS `application/vnd.amazon.eventstream` (Bedrock
// invoke-with-response-stream). Each message carries a JSON payload; Bedrock
// chunks wrap the Anthropic event JSON as `{ "bytes": "<base64>" }`.

import { StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";

interface FrameHeaders {
  [name: string]: string;
}

class ByteQueue {
  private buf = Buffer.alloc(0);
  private reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(
    body: ReadableStream<Uint8Array>,
    private readonly signal?: AbortSignal,
    private readonly idleTimeoutMs?: number,
  ) {
    this.reader = body.getReader();
  }

  private async fill(): Promise<boolean> {
    if (this.signal?.aborted) throw new DOMException("aborted", "AbortError");
    let result: { done: boolean; value?: Uint8Array };
    // Same stall watchdog as parseSse: a silent Bedrock stream (half-open TCP,
    // hung gateway) must fail transiently instead of parking forever. Each
    // read window gets its own timer; chunk arrival resets it.
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const stallPromise =
      this.idleTimeoutMs !== undefined
        ? new Promise<never>((_, reject) => {
            stallTimer = setTimeout(() => {
              reject(new StreamStallError(`stream stalled: no bytes for ${this.idleTimeoutMs}ms`));
            }, this.idleTimeoutMs);
          })
        : null;
    stallPromise?.catch(() => {});
    try {
      result = await (stallPromise
        ? Promise.race([this.reader.read(), stallPromise])
        : this.reader.read());
    } catch (err) {
      if (err instanceof StreamStallError) throw err;
      throw new StreamReadError("event-stream read failed", { cause: err });
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
    if (result.done) return false;
    if (result.value) this.buf = Buffer.concat([this.buf, Buffer.from(result.value)]);
    return true;
  }

  async ensure(n: number): Promise<boolean> {
    while (this.buf.length < n) {
      if (!(await this.fill())) return false;
    }
    return true;
  }

  take(n: number): Buffer {
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  get remaining(): number {
    return this.buf.length;
  }
}

function parseHeaders(buf: Buffer): FrameHeaders {
  const headers: FrameHeaders = {};
  let offset = 0;
  while (offset < buf.length) {
    const nameLen = buf.readUInt8(offset);
    offset += 1;
    const name = buf.subarray(offset, offset + nameLen).toString("utf-8");
    offset += nameLen;
    const type = buf.readUInt8(offset);
    offset += 1;
    switch (type) {
      case 0:
      case 1: {
        headers[name] = type === 0 ? "true" : "false";
        break;
      }
      case 2: {
        headers[name] = String(buf.readInt8(offset));
        offset += 1;
        break;
      }
      case 3: {
        headers[name] = String(buf.readInt16BE(offset));
        offset += 2;
        break;
      }
      case 4: {
        headers[name] = String(buf.readInt32BE(offset));
        offset += 4;
        break;
      }
      case 5: {
        headers[name] = String(buf.readBigInt64BE(offset));
        offset += 8;
        break;
      }
      case 6:
      case 7: {
        const len = buf.readUInt16BE(offset);
        offset += 2;
        headers[name] = buf.subarray(offset, offset + len).toString("utf-8");
        offset += len;
        break;
      }
      case 8: {
        headers[name] = String(buf.readBigInt64BE(offset));
        offset += 8;
        break;
      }
      case 9: {
        headers[name] = buf.subarray(offset, offset + 16).toString("hex");
        offset += 16;
        break;
      }
      default:
        throw new Error(`unknown event-stream header type ${type}`);
    }
  }
  return headers;
}

/** Decode an AWS event stream into its JSON payloads. */
export async function* parseAwsEventStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): AsyncIterable<Record<string, unknown>> {
  const queue = new ByteQueue(body, signal, idleTimeoutMs);
  for (;;) {
    const hasPrelude = await queue.ensure(12);
    if (!hasPrelude) {
      if (queue.remaining > 0) throw new StreamTruncatedError("truncated event-stream prelude");
      return;
    }
    const prelude = queue.take(12);
    const totalLength = prelude.readUInt32BE(0);
    const headersLength = prelude.readUInt32BE(4);
    if (totalLength < 16 || headersLength > totalLength - 16) {
      throw new StreamTruncatedError(`invalid event-stream frame length ${totalLength}`);
    }
    if (!(await queue.ensure(totalLength - 12))) {
      throw new StreamTruncatedError("truncated event-stream frame");
    }
    const rest = queue.take(totalLength - 12);
    const headers = parseHeaders(rest.subarray(0, headersLength));
    const payload = rest.subarray(headersLength, rest.length - 4).toString("utf-8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (headers[":message-type"] === "exception") {
      const message =
        typeof parsed.message === "string" ? parsed.message : "Bedrock event-stream exception";
      throw new Error(message);
    }
    if (typeof parsed.bytes === "string") {
      try {
        const inner = Buffer.from(parsed.bytes, "base64").toString("utf-8");
        yield JSON.parse(inner) as Record<string, unknown>;
      } catch {
        /* skip malformed chunk */
      }
      continue;
    }
    yield parsed;
  }
}
