import { readFileSync } from "node:fs";
import { z } from "zod";

import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import type { Event, ToolUseBlock } from "../../src/types.js";

/** One provider response: fixed events, or a stream computed from the request. */
export type ScriptedTurn = StreamEvent[] | ((opts: StreamChatOptions) => AsyncIterable<StreamEvent>);

export class ScriptedChatProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "mock";
  smallModel = "mock";
  readonly calls: StreamChatOptions[] = [];

  /** With `auxiliary`, side calls (summary, title, checkpoint) are answered by
   * it and left out of the script and of `calls`: they race the main loop. */
  constructor(
    private readonly script: ScriptedTurn[],
    private readonly auxiliary?: ScriptedTurn,
  ) {}

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    if (opts.auxiliary && this.auxiliary) {
      yield* typeof this.auxiliary === "function" ? this.auxiliary(opts) : this.auxiliary;
      return;
    }
    this.calls.push(opts);
    const step = this.script[this.calls.length - 1] ?? [
      { kind: "text_delta", messageId: "fallback", text: "done" },
      { kind: "done", finishReason: "stop" },
    ];
    yield* typeof step === "function" ? step(opts) : step;
  }
}

export function textTurn(text: string, messageId = "m_text"): StreamEvent[] {
  return [
    { kind: "text_delta", messageId, text },
    { kind: "done", finishReason: "stop" },
  ];
}

export function errorTurn(message: string): StreamEvent[] {
  return [{ kind: "error", message }];
}

/** Streams `text`, then hangs until the request is aborted. */
export function hangingTurn(text: string, onHang: () => void, messageId = "m_hang"): ScriptedTurn {
  return async function* (opts) {
    yield { kind: "text_delta", messageId, text };
    onHang();
    await new Promise<void>((resolve) => {
      if (opts.signal?.aborted) resolve();
      opts.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}

export function toolCallTurn(call: ToolUseBlock, messageId = "m_tool"): StreamEvent[] {
  return [
    { kind: "tool_call", messageId, toolCall: call },
    { kind: "done", finishReason: "tool_use" },
  ];
}

export function readPersistedEvents(sessionId: string): Event[] {
  return readFileSync(sessionPath(sessionId), "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Event);
}

export function unansweredToolUseIds(events: readonly Event[]): string[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_call") calls.add(event.id);
    if (event.type === "tool_result") results.add(event.toolCallId);
  }
  return [...calls].filter((id) => !results.has(id));
}

export const emptyObjectSchema = z.object({});
