// Shared provider contract-test harness: SSE responses, stream collection,
// and compact normalizations for comparing adapters without real networks.

import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

export type SseFrame = { event?: string; data: string };

export function sseResponse(
  frames: readonly SseFrame[],
  init?: { status?: number; statusText?: string },
): Response {
  const body = frames
    .map((f) => `${f.event ? `event: ${f.event}\n` : ""}data: ${f.data}\n\n`)
    .join("");
  return new Response(body, {
    status: init?.status ?? 200,
    statusText: init?.statusText ?? "OK",
    headers: { "content-type": "text/event-stream" },
  });
}

export function jsonFrame(payload: unknown): SseFrame {
  return { data: JSON.stringify(payload) };
}

export function namedJsonFrame(event: string, payload: unknown): SseFrame {
  return { event, data: JSON.stringify(payload) };
}

export async function collectStream(
  stream: AsyncIterable<StreamEvent>,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

export function textDeltas(events: readonly StreamEvent[]): string {
  return events
    .filter((e): e is Extract<StreamEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map((e) => e.text)
    .join("");
}

export function thinkingDeltas(events: readonly StreamEvent[]): string {
  return events
    .filter((e): e is Extract<StreamEvent, { kind: "thinking_delta" }> => e.kind === "thinking_delta")
    .map((e) => e.text)
    .join("");
}

export function usageEvents(events: readonly StreamEvent[]) {
  return events
    .filter((e): e is Extract<StreamEvent, { kind: "usage" }> => e.kind === "usage")
    .map((e) => e.usage);
}

export function toolCalls(events: readonly StreamEvent[]) {
  return events
    .filter((e): e is Extract<StreamEvent, { kind: "tool_call" }> => e.kind === "tool_call")
    .map((e) => e.toolCall);
}

export function errors(events: readonly StreamEvent[]): string[] {
  return events
    .filter((e): e is Extract<StreamEvent, { kind: "error" }> => e.kind === "error")
    .map((e) => e.message);
}

export function hasDone(events: readonly StreamEvent[]): boolean {
  return events.some((e) => e.kind === "done");
}
