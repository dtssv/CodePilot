// Provider contract matrix: one behavioral spec over multiple wire adapters.
// The point is adapter-normalized semantics — text, tool assembly, malformed
// arguments, and truncation surface through the same StreamEvent vocabulary.

import { readUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { OpenAIProvider } from "../src/openai.js";
import type { StreamOptions } from "@codepilot/contracts/chatProvider.js";
import {
  collectStream,
  errors,
  hasDone,
  jsonFrame,
  namedJsonFrame,
  sseResponse,
  textDeltas,
  thinkingDeltas,
  toolCalls,
  usageEvents,
  type SseFrame,
} from "./helpers/providerHarness.js";

vi.mock("../src/providers/fetchProxy.js", () => ({
  fetchWithOptionalProxy: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, init),
}));

const streamOpts: StreamOptions = {
  model: "contract-model",
  systemPrompt: "system",
  messages: [{ role: "user", content: "hello" }],
};

function anthropicTextFrames(): SseFrame[] {
  return [
    namedJsonFrame("message_start", {
      type: "message_start",
      message: { usage: { input_tokens: 12, output_tokens: 0 } },
    }),
    namedJsonFrame("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    namedJsonFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hel" },
    }),
    namedJsonFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "lo" },
    }),
    namedJsonFrame("content_block_stop", {
      type: "content_block_stop",
      index: 0,
    }),
    namedJsonFrame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 2 },
    }),
    namedJsonFrame("message_stop", { type: "message_stop" }),
  ];
}

function openAiTextFrames(): SseFrame[] {
  return [
    jsonFrame({ choices: [{ delta: { content: "hel" } }] }),
    jsonFrame({ choices: [{ delta: { content: "lo" } }] }),
    jsonFrame({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    }),
    { data: "[DONE]" },
  ];
}

function anthropicReasoningFrames(): SseFrame[] {
  return [
    namedJsonFrame("message_start", {
      type: "message_start",
      message: { usage: { input_tokens: 12, output_tokens: 0 } },
    }),
    namedJsonFrame("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking" },
    }),
    namedJsonFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "thi" },
    }),
    namedJsonFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "nk" },
    }),
    namedJsonFrame("content_block_stop", {
      type: "content_block_stop",
      index: 0,
    }),
    namedJsonFrame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 2 },
    }),
    namedJsonFrame("message_stop", { type: "message_stop" }),
  ];
}

function openAiReasoningFrames(): SseFrame[] {
  return [
    jsonFrame({ choices: [{ delta: { reasoning_content: "thi" } }] }),
    jsonFrame({ choices: [{ delta: { reasoning_content: "nk" } }] }),
    jsonFrame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    { data: "[DONE]" },
  ];
}

function responsesReasoningFrames(): SseFrame[] {
  return [
    namedJsonFrame("response.reasoning_text.delta", { delta: "thi" }),
    namedJsonFrame("response.reasoning_text.delta", { delta: "nk" }),
    namedJsonFrame("response.completed", {
      response: { usage: { input_tokens: 12, output_tokens: 2 } },
    }),
  ];
}

type ToolFixture = "parallel" | "malformed" | "truncated";

function anthropicToolFrames(kind: ToolFixture): SseFrame[] {
  if (kind === "truncated") {
    return [
      namedJsonFrame("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 12, output_tokens: 0 } },
      }),
      namedJsonFrame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      namedJsonFrame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "partial" },
      }),
    ];
  }
  const malformed = kind === "malformed";
  return [
    namedJsonFrame("message_start", {
      type: "message_start",
      message: { usage: { input_tokens: 12, output_tokens: 0 } },
    }),
    namedJsonFrame("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_a", name: "read_file" },
    }),
    namedJsonFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"path":' },
    }),
    ...(malformed
      ? []
      : [
          namedJsonFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '"a.txt"}' },
          }),
        ]),
    namedJsonFrame("content_block_stop", {
      type: "content_block_stop",
      index: 0,
    }),
    ...(malformed
      ? []
      : [
          namedJsonFrame("content_block_start", {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_b", name: "grep" },
          }),
          namedJsonFrame("content_block_delta", {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '{"pattern":' },
          }),
          namedJsonFrame("content_block_delta", {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '"needle"}' },
          }),
          namedJsonFrame("content_block_stop", {
            type: "content_block_stop",
            index: 1,
          }),
        ]),
    namedJsonFrame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 9 },
    }),
    namedJsonFrame("message_stop", { type: "message_stop" }),
  ];
}

function openAiToolFrames(kind: ToolFixture): SseFrame[] {
  if (kind === "truncated") {
    return [jsonFrame({ choices: [{ delta: { content: "partial" } }] })];
  }
  const malformed = kind === "malformed";
  return [
    jsonFrame({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_a",
                function: { name: "read_file", arguments: '{"path":' },
              },
            ],
          },
        },
      ],
    }),
    ...(malformed
      ? []
      : [
          jsonFrame({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }],
                },
              },
            ],
          }),
        ]),
    ...(malformed
      ? []
      : [
          jsonFrame({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 1,
                      id: "call_b",
                      function: { name: "grep", arguments: '{"pattern":' },
                    },
                  ],
                },
              },
            ],
          }),
          jsonFrame({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 1, function: { arguments: '"needle"}' } }],
                },
              },
            ],
          }),
        ]),
    jsonFrame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    { data: "[DONE]" },
  ];
}

function responsesTextFrames(): SseFrame[] {
  return [
    namedJsonFrame("response.output_text.delta", { delta: "hel" }),
    namedJsonFrame("response.output_text.delta", { delta: "lo" }),
    namedJsonFrame("response.completed", {
      response: { usage: { input_tokens: 12, output_tokens: 2 } },
    }),
  ];
}

function responsesToolFrames(kind: ToolFixture): SseFrame[] {
  if (kind === "truncated") {
    return [namedJsonFrame("response.output_text.delta", { delta: "partial" })];
  }
  const malformed = kind === "malformed";
  const firstArguments = malformed ? '{"path":' : '{"path":"a.txt"}';
  return [
    namedJsonFrame("response.output_item.added", {
      item_id: "item_a",
      item: {
        type: "function_call",
        id: "item_a",
        call_id: "call_a",
        name: "read_file",
        arguments: "",
      },
    }),
    namedJsonFrame("response.function_call_arguments.delta", {
      item_id: "item_a",
      delta: '{"path":',
    }),
    ...(malformed
      ? []
      : [
          namedJsonFrame("response.function_call_arguments.delta", {
            item_id: "item_a",
            delta: '"a.txt"}',
          }),
        ]),
    namedJsonFrame("response.output_item.done", {
      item_id: "item_a",
      item: {
        type: "function_call",
        id: "item_a",
        call_id: "call_a",
        name: "read_file",
        arguments: firstArguments,
      },
    }),
    ...(malformed
      ? []
      : [
          namedJsonFrame("response.output_item.added", {
            item_id: "item_b",
            item: {
              type: "function_call",
              id: "item_b",
              call_id: "call_b",
              name: "grep",
              arguments: "",
            },
          }),
          namedJsonFrame("response.function_call_arguments.delta", {
            item_id: "item_b",
            delta: '{"pattern":',
          }),
          namedJsonFrame("response.function_call_arguments.delta", {
            item_id: "item_b",
            delta: '"needle"}',
          }),
          namedJsonFrame("response.output_item.done", {
            item_id: "item_b",
            item: {
              type: "function_call",
              id: "item_b",
              call_id: "call_b",
              name: "grep",
              arguments: '{"pattern":"needle"}',
            },
          }),
        ]),
    namedJsonFrame("response.completed", {
      response: { usage: { input_tokens: 12, output_tokens: 9 } },
    }),
  ];
}

const matrix = [
  {
    name: "anthropic",
    make: () => new AnthropicProvider({ apiKey: "test", maxRetries: 0 }),
    textFrames: anthropicTextFrames,
    reasoningFrames: anthropicReasoningFrames,
    toolFrames: anthropicToolFrames,
    expectedToolIds: ["toolu_a", "toolu_b"],
  },
  {
    name: "openai-chat",
    make: () => new OpenAIProvider({ apiKey: "test", maxRetries: 0 }),
    textFrames: openAiTextFrames,
    reasoningFrames: openAiReasoningFrames,
    toolFrames: openAiToolFrames,
    expectedToolIds: ["call_a", "call_b"],
  },
  {
    name: "openai-responses",
    make: () =>
      new OpenAIProvider({
        apiKey: "test",
        maxRetries: 0,
        apiStyle: "responses",
      }),
    textFrames: responsesTextFrames,
    reasoningFrames: responsesReasoningFrames,
    toolFrames: responsesToolFrames,
    expectedToolIds: ["call_a", "call_b"],
  },
] as const;

describe("provider stream contract", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  for (const providerCase of matrix) {
    describe(providerCase.name, () => {
      it("normalizes a clean text stream", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => sseResponse(providerCase.textFrames())),
        );
        const events = await collectStream(providerCase.make().stream(streamOpts));
        expect(errors(events)).toEqual([]);
        expect(textDeltas(events)).toBe("hello");
        expect(hasDone(events)).toBe(true);
        expect(usageEvents(events).at(-1)).toMatchObject({
          input: 12,
          output: 2,
        });
      });

      it("normalizes reasoning deltas without mixing them into visible text", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => sseResponse(providerCase.reasoningFrames())),
        );
        const events = await collectStream(providerCase.make().stream(streamOpts));
        expect(errors(events)).toEqual([]);
        expect(thinkingDeltas(events)).toBe("think");
        expect(textDeltas(events)).toBe("");
        expect(hasDone(events)).toBe(true);
      });

      it("reassembles split arguments for parallel tool calls in order", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => sseResponse(providerCase.toolFrames("parallel"))),
        );
        const events = await collectStream(providerCase.make().stream(streamOpts));
        expect(errors(events)).toEqual([]);
        expect(toolCalls(events).map((c) => c.id)).toEqual(providerCase.expectedToolIds);
        expect(toolCalls(events).map((c) => [c.name, c.input])).toEqual([
          ["read_file", { path: "a.txt" }],
          ["grep", { pattern: "needle" }],
        ]);
        expect(hasDone(events)).toBe(true);
      });

      it("keeps malformed tool JSON raw instead of throwing", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => sseResponse(providerCase.toolFrames("malformed"))),
        );
        const events = await collectStream(providerCase.make().stream(streamOpts));
        expect(errors(events)).toEqual([]);
        expect(toolCalls(events)).toHaveLength(1);
        expect(toolCalls(events)[0]!.input).toEqual({
          $type: "codepilot.unparsed_tool_input",
          raw: '{"path":',
        });
        expect(readUnparsedInput(toolCalls(events)[0]!.input)).toBe('{"path":');
        expect(hasDone(events)).toBe(true);
      });

      it("reports truncation after visible output as an error without done", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => sseResponse(providerCase.toolFrames("truncated"))),
        );
        const events = await collectStream(providerCase.make().stream(streamOpts));
        expect(textDeltas(events)).toBe("partial");
        expect(errors(events).join("\n")).toContain("stream ended unexpectedly");
        expect(hasDone(events)).toBe(false);
      });
    });
  }
});
