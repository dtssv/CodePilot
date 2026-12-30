// Responses server-side compaction: opt-in context_management on the request
// and typed native_compaction events from streamed compaction items.

import { describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "../src/openai.js";
import { buildResponsesBody, buildResponsesCompactBody, streamResponses } from "../src/openaiResponsesApi.js";

function sseStream(frames: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
}

describe("buildResponsesBody context_management", () => {
  it("omits context_management unless opted in", () => {
    const body = buildResponsesBody({ model: "gpt-x", messages: [] } as never);
    expect("context_management" in body).toBe(false);
  });

  it("emits compaction context management with an optional threshold", () => {
    const body = buildResponsesBody({
      model: "gpt-x",
      messages: [],
      contextManagement: { type: "compaction" },
    } as never);
    expect(body.context_management).toEqual([{ type: "compaction" }]);
    const threshold = buildResponsesBody({
      model: "gpt-x",
      messages: [],
      contextManagement: { type: "compaction", compactThreshold: 120_000 },
    } as never);
    expect(threshold.context_management).toEqual([{ type: "compaction", compact_threshold: 120_000 }]);
  });
});

describe("explicit native compaction endpoint", () => {
  it("posts canonical input to /responses/compact and returns replacement items", async () => {
    let url = "";
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = String(input);
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          object: "response.compaction",
          output: [
            { type: "message", role: "developer", content: "echo" },
            { type: "compaction", id: "cmp_1", encrypted_content: "opaque" },
          ],
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    try {
      const provider = new OpenAIProvider({ apiKey: "k", baseURL: "http://mock.local", apiStyle: "responses", maxRetries: 0 });
      const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
      const result = await provider.compactContext({
        model: "gpt-x",
        messages,
        systemPrompt: "system",
        tools: [{ name: "bash", description: "shell", inputSchema: { type: "object" } }],
      });
      expect(url).toBe("http://mock.local/v1/responses/compact");
      expect(body?.stream).toBeUndefined();
      expect(body?.context_management).toBeUndefined();
      expect(body?.include).toEqual(["reasoning.encrypted_content"]);
      expect(body?.instructions).toBe("system");
      expect(result.items).toEqual([{ type: "compaction", id: "cmp_1", encrypted_content: "opaque" }]);
      expect(result.coversMessages).toBe(1);
      expect(result.usage?.input).toBe(100);
      const compactBody = buildResponsesCompactBody({ model: "gpt-x", messages });
      expect(compactBody.stream).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("streamResponses compaction items", () => {
  it("surfaces completed compaction items as native_compaction events once", async () => {
    const compactionItem = {
      type: "compaction",
      id: "cmp_1",
      encrypted_content: "opaque-window",
    };
    const frames =
      `event: response.output_item.added\n` +
      `data: ${JSON.stringify({ item: { type: "compaction", id: "cmp_1" } })}\n\n` +
      `event: response.output_item.done\n` +
      `data: ${JSON.stringify({ item: compactionItem })}\n\n` +
      `event: response.completed\n` +
      `data: ${JSON.stringify({ response: { output: [compactionItem], usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`;
    const events = [];
    for await (const ev of streamResponses(sseStream(frames))) events.push(ev);
    const compactions = events.filter((e) => e.kind === "native_compaction");
    expect(compactions).toHaveLength(1);
    expect((compactions[0] as { item?: Record<string, unknown> }).item).toEqual(compactionItem);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("ignores ordinary items and emits no compaction event", async () => {
    const frames =
      `event: response.output_item.done\n` +
      `data: ${JSON.stringify({ item: { type: "message", id: "msg_1" } })}\n\n` +
      `event: response.completed\n` +
      `data: ${JSON.stringify({ response: { usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`;
    const events = [];
    for await (const ev of streamResponses(sseStream(frames))) events.push(ev);
    expect(events.some((e) => e.kind === "native_compaction")).toBe(false);
  });
});
