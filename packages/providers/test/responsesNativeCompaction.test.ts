// Live Responses turns never request server-side compaction: overflow recovery
// reuses local summary compaction. Historical reconstruction may still splice a
// recorded native prefix from an older request artifact.

import { describe, expect, it } from "vitest";
import { buildResponsesBody, streamResponses } from "../src/openaiResponsesApi.js";

function sseStream(frames: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
}

describe("buildResponsesBody context_management", () => {
  it("never emits context_management", () => {
    const body = buildResponsesBody({ model: "gpt-x", messages: [] } as never);
    expect("context_management" in body).toBe(false);
  });
});

describe("streamResponses compaction items", () => {
  it("does not surface server compaction items as a live rewrite", async () => {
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
    expect(events.some((e) => (e as { kind: string }).kind === "native_compaction")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });
});
