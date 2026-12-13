// Provider-native compaction surface (OpenAI Responses dialect): the request
// body carries context_management only when opted in, and server compaction
// items in the named-SSE stream surface as typed native_compaction events.

import { describe, expect, it } from "vitest";
import { buildResponsesBody, streamResponses } from "@codepilot/providers/openaiResponsesApi.js";

function sseStream(frames: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
}

describe("buildResponsesBody context_management", () => {
  const base = { model: "gpt-x", messages: [] };

  it("omits context_management by default", () => {
    const body = buildResponsesBody(base as never);
    expect("context_management" in body).toBe(false);
  });

  it("emits context_management with the compact threshold when opted in", () => {
    const body = buildResponsesBody({
      ...base,
      contextManagement: { type: "compaction", compactThreshold: 120000 },
    } as never);
    expect(body.context_management).toEqual([{ type: "compaction", compact_threshold: 120000 }]);
  });

  it("omits compact_threshold when not given", () => {
    const body = buildResponsesBody({
      ...base,
      contextManagement: { type: "compaction" },
    } as never);
    expect(body.context_management).toEqual([{ type: "compaction" }]);
  });
});

describe("streamResponses native_compaction capture", () => {
  it("surfaces a compaction output item as a typed event", async () => {
    const compactionItem = {
      type: "compaction",
      id: "cmp_1",
      messages: [{ role: "user", content: "compressed window" }],
    };
    const frames =
      `event: response.output_item.done\n` +
      `data: ${JSON.stringify({ item: compactionItem })}\n\n` +
      `event: response.completed\n` +
      `data: ${JSON.stringify({ response: { usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`;
    const events = [];
    for await (const ev of streamResponses(sseStream(frames))) events.push(ev);
    const compactions = events.filter((e) => e.kind === "native_compaction");
    expect(compactions).toHaveLength(1);
    expect((compactions[0] as { item: { id: string } }).item.id).toBe("cmp_1");
    // the stream still terminates normally with usage + done
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("non-compaction items produce no native_compaction events", async () => {
    const frames =
      `event: response.output_text.delta\n` +
      `data: ${JSON.stringify({ delta: "hello" })}\n\n` +
      `event: response.completed\n` +
      `data: ${JSON.stringify({ response: {} })}\n\n`;
    const events = [];
    for await (const ev of streamResponses(sseStream(frames))) events.push(ev);
    expect(events.filter((e) => e.kind === "native_compaction")).toHaveLength(0);
    expect(events.some((e) => e.kind === "text_delta")).toBe(true);
  });
});
