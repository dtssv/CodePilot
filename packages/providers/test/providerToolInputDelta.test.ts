// Provider-adapter wire contract: tool_input_delta carries the block name
// alongside each partial-JSON fragment so consumers can shape per-tool input
// previews before the call seals (fetch stubbed, no real API calls).

import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { OpenAIProvider } from "../src/openai.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function inputDeltas(events: StreamEvent[]): Array<Extract<StreamEvent, { kind: "tool_input_delta" }>> {
  return events.filter((e): e is Extract<StreamEvent, { kind: "tool_input_delta" }> => e.kind === "tool_input_delta");
}

describe("tool_input_delta toolName threading", () => {
  afterEach(() => vi.restoreAllMocks());

  it("anthropic: every input delta carries the tool_use block name", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 5 } },
        }),
        frame("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_1",
            name: "write_file",
          },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '"f.ts"}' },
        }),
        frame("content_block_stop", { type: "content_block_stop", index: 0 }),
        frame("message_delta", {
          type: "message_delta",
          usage: { output_tokens: 3 },
          delta: { stop_reason: "tool_use" },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]),
    );
    const p = new AnthropicProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const deltas = inputDeltas(events);
    expect(deltas.length).toBe(2);
    expect(deltas.every((d) => d.toolName === "write_file")).toBe(true);
    expect(deltas.every((d) => d.toolCallId === "toolu_1")).toBe(true);
  });

  it("openai chat: input deltas carry the function name once announced", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"write_file","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"f.ts\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const deltas = inputDeltas(events);
    // The first chunk announces id+name with empty arguments — its delta is
    // the earliest possible row-creation signal for consumers.
    expect(deltas.length).toBe(3);
    expect(deltas[0]?.partialJson).toBe("");
    expect(deltas.every((d) => d.toolName === "write_file")).toBe(true);
  });
});
