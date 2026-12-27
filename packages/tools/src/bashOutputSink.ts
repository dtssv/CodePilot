// Stream bash stdout/stderr to a capped disk log while the command runs.
// Live memory stays bounded (head + tail); the full captured prefix is
// readable after flush so the model can retrieve the middle via artifact.

import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

/** Disk budget for one foreground command. Bytes past this still update the
 * live tail so the model sees how the command ended. */
export const BASH_OUTPUT_DISK_CAP = 32 * 1024 * 1024;

const HEAD_CAP = 16 * 1024;
const TAIL_CAP = 16 * 1024;

function alignUtf8CutStart(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return start === 0 ? buf : buf.subarray(start);
}

type Chunk = { stream: "out" | "err"; data: Buffer };

function joinInterleaved(chunks: Chunk[]): string {
  if (chunks.length === 0) return "";
  const decoders = {
    out: new StringDecoder("utf-8"),
    err: new StringDecoder("utf-8"),
  };
  let out = "";
  let last: "out" | "err" | null = null;
  for (const c of chunks) {
    if (c.stream === "err" && last !== "err") {
      out += out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      out += "[stderr]\n";
    } else if (c.stream === "out" && last === "err") {
      out += out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      out += "[stdout]\n";
    }
    out += decoders[c.stream].write(c.data);
    last = c.stream;
  }
  out += decoders.out.end() + decoders.err.end();
  return out;
}

export class BashOutputSink {
  readonly path: string;
  private stream: WriteStream | null;
  private diskBytes = 0;
  private totalBytes = 0;
  private capped = false;
  private writeError: string | undefined;
  private head: Chunk[] = [];
  private headBytes = 0;
  private tail: Chunk[] = [];
  private tailBytes = 0;
  private lastStream: "out" | "err" | null = null;
  private finished = false;

  private readonly diskCap: number;

  constructor(dir: string, diskCap: number = BASH_OUTPUT_DISK_CAP) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `bash-out-${randomUUID()}.log`);
    this.stream = createWriteStream(this.path);
    this.diskCap = diskCap;
    this.stream.on("error", (err) => {
      this.writeError = err.message;
    });
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get diskCapped(): boolean {
    return this.capped;
  }

  get error(): string | undefined {
    return this.writeError;
  }

  /** In-memory live window: first and last bytes only. */
  preview(): string {
    const omitted = this.totalBytes - this.headBytes - this.tailBytes;
    if (omitted <= 0) return joinInterleaved([...this.head, ...this.tail]);
    const headText = joinInterleaved(this.head).replace(/\uFFFD+$/, "");
    const tailText = joinInterleaved(this.tail).replace(/^\uFFFD+/, "");
    return `${headText}\n[... ${omitted} bytes omitted ...]\n${tailText}`;
  }

  push(stream: "out" | "err", chunk: Buffer): void {
    if (chunk.length === 0 || this.finished) return;
    this.totalBytes += chunk.length;
    this.rememberHeadTail(stream, chunk);
    const annotated = this.annotate(stream, chunk);
    this.lastStream = stream;
    if (this.capped || !this.stream) return;
    const room = this.diskCap - this.diskBytes;
    if (room <= 0) {
      this.capped = true;
      return;
    }
    const slice = annotated.length <= room ? annotated : annotated.subarray(0, room);
    if (slice.length < annotated.length) this.capped = true;
    this.diskBytes += slice.length;
    if (!this.stream.write(slice)) {
      // Backpressure: the child is never paused (preview contract). The
      // kernel pipe plus this stream's buffer absorb bursts; a stuck disk
      // surfaces as writeError on flush.
    }
  }

  async flush(): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    await new Promise<void>((resolve) => {
      stream.end(() => resolve());
    });
    this.stream = null;
  }

  async readCaptured(): Promise<string> {
    await this.flush();
    try {
      const buf = await readFile(this.path);
      let text = buf.toString("utf-8");
      if (this.capped) {
        text += `\n[bash output disk cap ${BASH_OUTPUT_DISK_CAP} bytes reached; later bytes were not saved]\n`;
        const tail = joinInterleaved(this.tail);
        if (tail.length > 0) text += tail;
      }
      return text;
    } catch (err) {
      this.writeError = err instanceof Error ? err.message : String(err);
      return this.preview();
    }
  }

  async dispose(): Promise<void> {
    await this.flush().catch(() => undefined);
    await unlink(this.path).catch(() => undefined);
  }

  private annotate(stream: "out" | "err", chunk: Buffer): Buffer {
    if (stream === this.lastStream) return chunk;
    const parts: Buffer[] = [];
    if (this.lastStream !== null) {
      parts.push(Buffer.from("\n", "utf-8"));
    }
    if (stream === "err") parts.push(Buffer.from("[stderr]\n", "utf-8"));
    else if (this.lastStream === "err") parts.push(Buffer.from("[stdout]\n", "utf-8"));
    parts.push(chunk);
    return Buffer.concat(parts);
  }

  private rememberHeadTail(stream: "out" | "err", b: Buffer): void {
    let offset = 0;
    const headRoom = HEAD_CAP - this.headBytes;
    if (headRoom > 0) {
      const take = Math.min(headRoom, b.length);
      if (take > 0) {
        this.head.push({ stream, data: Buffer.from(b.subarray(0, take)) });
        this.headBytes += take;
        offset = take;
      }
    }
    if (offset >= b.length) return;
    const chunk = { stream, data: Buffer.from(b.subarray(offset)) };
    this.tail.push(chunk);
    this.tailBytes += chunk.data.length;
    while (this.tailBytes > TAIL_CAP && this.tail.length > 0) {
      const excess = this.tailBytes - TAIL_CAP;
      const first = this.tail[0]!;
      if (first.data.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.data.length;
      } else {
        first.data = alignUtf8CutStart(first.data.subarray(excess));
        this.tailBytes -= excess;
      }
    }
  }
}
