// A ChatProvider driven by a ReplayScript: each provider call consumes one
// script entry in order. `hang` streams its chunks and then stays open
// forever — the only way out is the caller's abort signal, which is exactly
// the cancellation path the replay exists to reproduce.

import type {
  ChatProvider,
  StreamChatOptions,
  StreamEvent,
} from "../providers/types.js";
import type { ReplayChunk, ReplayScript, ReplayScriptEntry } from "./replayScript.js";

export class ScriptedReplayProvider implements ChatProvider {
  readonly name = "scripted-replay";
  readonly defaultModel: string;
  readonly smallModel: string;
  /** Calls made so far, for assertions on prompt shape. */
  readonly calls: StreamChatOptions[] = [];
  private cursor = 0;

  constructor(
    private readonly script: ReplayScript,
    opts: { model?: string } = {},
  ) {
    this.defaultModel = opts.model ?? "replay-model";
    this.smallModel = this.defaultModel;
  }

  get exhausted(): boolean {
    return this.cursor >= this.script.entries.length;
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    if (opts.auxiliary) {
      yield {
        kind: "error",
        message: "keyless replay does not model auxiliary host model calls",
      };
      return;
    }
    this.calls.push(opts);
    const entry: ReplayScriptEntry | undefined = this.script.entries[this.cursor];
    this.cursor++;
    const messageId = `replay_${this.cursor}`;
    if (!entry) {
      yield { kind: "text_delta", messageId, text: "(replay script exhausted)" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for (const ev of streamEventsFor(messageId, entry.chunks)) {
      if (opts.signal?.aborted) return;
      yield ev;
    }
    if (entry.kind === "chunks") {
      yield { kind: "done", finishReason: entry.finishReason };
      return;
    }
    if (entry.kind === "throw") {
      yield {
        kind: "error",
        message: entry.error,
        ...(entry.failureKind ? { failureKind: entry.failureKind as never } : {}),
      };
      return;
    }
    // hang: the stream stays open until the caller aborts, then fails the
    // way a real streaming client does when its connection is cancelled —
    // ending silently here would read as a normal completion instead.
    while (!opts.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 10));
    }
    yield { kind: "error", message: "aborted" };
  }
}

export function streamEventsFor(messageId: string, chunks: readonly ReplayChunk[]): StreamEvent[] {
  const out: StreamEvent[] = [];
  for (const c of chunks) {
    if (c.kind === "text") {
      out.push({ kind: "text_delta", messageId, text: c.text });
    } else {
      out.push({
        kind: "tool_call",
        messageId,
        toolCall: { type: "tool_use", id: c.id, name: c.name, input: c.input } as never,
      });
    }
  }
  return out;
}
