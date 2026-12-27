import { describe, it, expect } from "vitest";
import { detectDialect, isDialect } from "../src/gateway/dialect.js";
import { GatewayBadRequest, buildResponseBody, createSerializer, parseRequest, renderFrame } from "../src/gateway/translate.js";

const H = (extra: Record<string, string> = {}) => ({ ...extra });

describe("detectDialect", () => {
  it("honours an explicit override before any structural signal", () => {
    expect(
      detectDialect({
        body: { messages: [{ role: "user", content: "hi" }] },
        headers: {},
        explicit: "anthropic",
      }),
    ).toBe("anthropic");
  });

  it("honours the X-Codepilot-Dialect header", () => {
    expect(
      detectDialect({
        body: { messages: [] },
        headers: H({ "x-codepilot-dialect": "openai-responses" }),
      }),
    ).toBe("openai-responses");
  });

  it("treats a top-level input without messages as Responses", () => {
    expect(detectDialect({ body: { model: "m", input: "hello" }, headers: {} })).toBe("openai-responses");
  });

  it("treats a top-level system as Anthropic", () => {
    expect(
      detectDialect({
        body: { model: "m", system: "you are", messages: [] },
        headers: {},
      }),
    ).toBe("anthropic");
  });

  it("detects Anthropic tool_use blocks", () => {
    expect(
      detectDialect({
        body: {
          model: "m",
          messages: [
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "x", input: {} }],
            },
          ],
        },
        headers: {},
      }),
    ).toBe("anthropic");
  });

  it("detects Anthropic tools by input_schema", () => {
    expect(
      detectDialect({
        body: {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "f", input_schema: { type: "object" } }],
        },
        headers: {},
      }),
    ).toBe("anthropic");
  });

  it("separates Chat from Responses by the function wrapper", () => {
    const chat = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: { name: "f", parameters: { type: "object" } },
        },
      ],
    };
    const responses = {
      model: "m",
      input: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
    };
    expect(detectDialect({ body: chat, headers: {} })).toBe("openai-chat");
    // `input` wins first, which is the intended precedence for Responses.
    expect(detectDialect({ body: responses, headers: {} })).toBe("openai-responses");
    // …and without `input`, the flattened tool shape alone still identifies it.
    expect(
      detectDialect({
        body: { ...responses, input: undefined, messages: [] },
        headers: {},
      }),
    ).toBe("openai-responses");
  });

  it("detects Chat by image_url blocks or an inline system role", () => {
    expect(
      detectDialect({
        body: {
          model: "m",
          messages: [
            {
              role: "user",
              content: [{ type: "image_url", image_url: { url: "x" } }],
            },
          ],
        },
        headers: {},
      }),
    ).toBe("openai-chat");
    expect(
      detectDialect({
        body: {
          model: "m",
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "hi" },
          ],
        },
        headers: {},
      }),
    ).toBe("openai-chat");
  });

  it("falls back to headers, then to Chat", () => {
    const plain = { model: "m", messages: [{ role: "user", content: "hi" }] };
    expect(
      detectDialect({
        body: plain,
        headers: H({ "anthropic-version": "2023-06-01" }),
      }),
    ).toBe("anthropic");
    expect(detectDialect({ body: plain, headers: H({ "x-api-key": "k" }) })).toBe("anthropic");
    expect(detectDialect({ body: plain, headers: {} })).toBe("openai-chat");
  });

  it("returns undefined for a non-object body", () => {
    expect(detectDialect({ body: "nope", headers: {} })).toBeUndefined();
  });

  it("validates dialect names", () => {
    expect(isDialect("anthropic")).toBe(true);
    expect(isDialect("bogus")).toBe(false);
  });
});

describe("parseRequest", () => {
  it("parses an Anthropic body, folding system into blocks", () => {
    const parsed = parseRequest("anthropic", {
      model: "claude-x",
      system: [{ type: "text", text: "be brief" }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "f", description: "d", input_schema: { type: "object" } }],
      max_tokens: 64,
      stream: true,
    });
    expect(parsed.model).toBe("claude-x");
    expect(parsed.system).toBe("be brief");
    expect(parsed.systemBlocks).toEqual(["be brief"]);
    expect(parsed.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
    expect(parsed.tools?.[0]?.name).toBe("f");
    expect(parsed.maxTokens).toBe(64);
    expect(parsed.stream).toBe(true);
  });

  it("folds Anthropic tool_result into a tool_result block", () => {
    const parsed = parseRequest("anthropic", {
      model: "m",
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      ],
    });
    expect(parsed.messages[0]!.content[0]).toEqual({
      type: "tool_result",
      toolCallId: "t1",
      content: "ok",
      isError: false,
    });
  });

  it("parses a Chat body, lifting system out of messages", () => {
    const parsed = parseRequest("openai-chat", {
      model: "gpt-x",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", function: { name: "f", arguments: '{"a":1}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: "done" },
      ],
    });
    expect(parsed.system).toBe("sys");
    expect(parsed.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(parsed.messages[1]!.content[0]).toMatchObject({
      type: "tool_use",
      id: "c1",
      name: "f",
    });
    expect(parsed.messages[2]!.content[0]).toEqual({
      type: "tool_result",
      toolCallId: "c1",
      content: "done",
    });
  });

  it("parses a Responses body with function_call items", () => {
    const parsed = parseRequest("openai-responses", {
      model: "gpt-x",
      instructions: "sys",
      input: [
        { role: "user", content: [{ type: "input_text", text: "hi" }] },
        {
          type: "function_call",
          call_id: "c1",
          name: "f",
          arguments: '{"a":1}',
        },
        { type: "function_call_output", call_id: "c1", output: "done" },
      ],
      max_output_tokens: 32,
    });
    expect(parsed.system).toBe("sys");
    expect(parsed.messages[0]!.content[0]).toEqual({
      type: "text",
      text: "hi",
    });
    expect(parsed.messages[1]!.content[0]).toMatchObject({
      type: "tool_use",
      id: "c1",
      input: { a: 1 },
    });
    expect(parsed.messages[2]!.content[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "c1",
    });
    expect(parsed.maxTokens).toBe(32);
  });

  it("rejects a body without a model", () => {
    expect(() => parseRequest("openai-chat", { messages: [] })).toThrow(GatewayBadRequest);
    expect(() => parseRequest("anthropic", {})).toThrow(/model is required/);
  });

  it("rejects a non-object body", () => {
    expect(() => parseRequest("openai-chat", "nope")).toThrow(GatewayBadRequest);
  });
});

describe("stream serializers", () => {
  const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 0 };

  it("Chat emits bare data frames and a [DONE] terminator", () => {
    const s = createSerializer("openai-chat");
    const frames = [...s.start("m"), ...s.push({ kind: "text_delta", messageId: "x", text: "hi" }), ...s.finish("stop", usage)];
    for (const f of frames) expect(f.event).toBeUndefined();
    expect(frames.at(-1)!.data).toBe("[DONE]");
    const body = JSON.parse(frames[1]!.data);
    expect(body.choices[0].delta.content).toBe("hi");
    // Cached tokens are reported as part of prompt_tokens, per the OpenAI shape.
    const usageFrame = JSON.parse(frames.at(-2)!.data);
    expect(usageFrame.usage.prompt_tokens).toBe(13);
    expect(usageFrame.usage.prompt_tokens_details.cached_tokens).toBe(3);
  });

  it("Anthropic emits named frames in order and closes every block", () => {
    const s = createSerializer("anthropic");
    const frames = [...s.start("m"), ...s.push({ kind: "text_delta", messageId: "x", text: "hi" }), ...s.finish("end_turn", usage)];
    expect(frames.map((f) => f.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const delta = JSON.parse(frames[4]!.data);
    expect(delta.delta.stop_reason).toBe("end_turn");
    expect(delta.usage.output_tokens).toBe(5);
  });

  it("Anthropic opens a tool_use block for tool calls", () => {
    const s = createSerializer("anthropic");
    const frames = [
      ...s.start("m"),
      ...s.push({
        kind: "tool_call",
        messageId: "x",
        toolCall: { id: "t1", name: "f", input: { a: 1 } },
      }),
    ];
    const start = JSON.parse(frames[1]!.data);
    expect(start.content_block).toMatchObject({
      type: "tool_use",
      id: "t1",
      name: "f",
    });
  });

  it("Responses emits response.* events", () => {
    const s = createSerializer("openai-responses");
    const frames = [...s.start("m"), ...s.push({ kind: "text_delta", messageId: "x", text: "hi" }), ...s.finish("stop", usage)];
    expect(frames[0]!.event).toBe("response.created");
    expect(frames[1]!.event).toBe("response.output_text.delta");
    expect(frames.at(-1)!.event).toBe("response.completed");
  });

  it("renders frames with an event line only when named", () => {
    expect(renderFrame({ data: "{}" })).toBe("data: {}\n\n");
    expect(renderFrame({ event: "message_stop", data: "{}" })).toBe("event: message_stop\ndata: {}\n\n");
  });

  it("Chat emits reasoning_content deltas for thinking_delta", () => {
    const s = createSerializer("openai-chat");
    const frames = [
      ...s.start("m"),
      ...s.push({ kind: "thinking_delta", messageId: "x", text: "step 1" }),
      ...s.push({ kind: "text_delta", messageId: "x", text: "answer" }),
      ...s.finish("stop", usage),
    ];
    const thinkingBody = JSON.parse(frames[1]!.data);
    expect(thinkingBody.choices[0].delta.reasoning_content).toBe("step 1");
    const textBody = JSON.parse(frames[2]!.data);
    expect(textBody.choices[0].delta.content).toBe("answer");
  });

  it("Anthropic opens and closes a thinking block before text", () => {
    const s = createSerializer("anthropic");
    const frames = [
      ...s.start("m"),
      ...s.push({ kind: "thinking_delta", messageId: "x", text: "ponder" }),
      ...s.push({ kind: "text_delta", messageId: "x", text: "done" }),
      ...s.finish("end_turn", usage),
    ];
    expect(frames.map((f) => f.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(JSON.parse(frames[1]!.data)).toMatchObject({
      index: 0,
      content_block: { type: "thinking" },
    });
    expect(JSON.parse(frames[2]!.data)).toMatchObject({
      index: 0,
      delta: { type: "thinking_delta", thinking: "ponder" },
    });
    expect(JSON.parse(frames[3]!.data)).toMatchObject({ index: 0 });
    expect(JSON.parse(frames[4]!.data)).toMatchObject({
      index: 1,
      content_block: { type: "text" },
    });
    expect(JSON.parse(frames[6]!.data)).toMatchObject({ index: 1 });
  });

  it("Responses emits reasoning summary deltas before text output", () => {
    const s = createSerializer("openai-responses");
    const frames = [
      ...s.start("m"),
      ...s.push({ kind: "thinking_delta", messageId: "x", text: "plan" }),
      ...s.push({ kind: "text_delta", messageId: "x", text: "ok" }),
      ...s.finish("stop", usage),
    ];
    expect(frames[1]!.event).toBe("response.output_item.added");
    expect(JSON.parse(frames[1]!.data)).toMatchObject({
      output_index: 0,
      item: { type: "reasoning" },
    });
    expect(frames[2]!.event).toBe("response.reasoning_summary_text.delta");
    expect(JSON.parse(frames[2]!.data)).toMatchObject({
      output_index: 0,
      delta: "plan",
    });
    expect(frames[3]!.event).toBe("response.output_text.delta");
    expect(JSON.parse(frames[3]!.data)).toMatchObject({
      output_index: 1,
      delta: "ok",
    });
  });

  it("preserves thinking in non-streaming response bodies across all dialects", () => {
    const payload = {
      model: "m",
      text: "hi",
      thinking: "thought",
      toolCalls: [],
      finishReason: "stop",
    };
    const anth = buildResponseBody("anthropic", payload) as {
      content: { type: string; thinking?: string }[];
    };
    expect(anth.content[0]).toEqual({ type: "thinking", thinking: "thought" });
    const chat = buildResponseBody("openai-chat", payload) as {
      choices: { message: { reasoning_content?: string } }[];
    };
    expect(chat.choices[0]!.message.reasoning_content).toBe("thought");
    const resp = buildResponseBody("openai-responses", payload) as {
      output: { type: string; summary?: { text: string }[] }[];
    };
    expect(resp.output[0]).toMatchObject({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "thought" }],
    });
  });

  it("parses inbound reasoning and thinking request parameters", () => {
    const anth = parseRequest("anthropic", {
      model: "claude-opus-4",
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled", budget_tokens: 4096 },
    });
    expect(anth.thinkingBudget).toBe(4096);
    const chat = parseRequest("openai-chat", {
      model: "o3",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    });
    expect(chat.reasoningEffort).toBe("high");
    const resp = parseRequest("openai-responses", {
      model: "gpt-5",
      input: "hi",
      reasoning: { effort: "medium" },
    });
    expect(resp.reasoningEffort).toBe("medium");
  });
});
