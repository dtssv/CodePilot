import { readFileSync } from "node:fs";
import { z } from "zod";

import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { sessionPath } from "../../src/session/session-utils.js";
import type { Event, ToolUseBlock } from "../../src/types.js";

export class ScriptedChatProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "mock";
  smallModel = "mock";
  readonly calls: StreamChatOptions[] = [];

  constructor(private readonly script: StreamEvent[][]) {}

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const step = this.script[this.calls.length - 1] ?? [
      { kind: "text_delta", messageId: "fallback", text: "done" },
      { kind: "done", finishReason: "stop" },
    ];
    for (const event of step) yield event;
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
