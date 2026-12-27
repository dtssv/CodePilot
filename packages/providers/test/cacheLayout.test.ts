import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { buildOpenAIMessages } from "../src/openai.js";
import { buildResponsesInput } from "../src/openaiResponsesApi.js";
import { toGeminiContents } from "../src/gemini.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

function sseResponse(): Response {
  const enc = new TextEncoder();
  const frames = ['event: message_start\ndata: {"type":"message_start","message":{"usage":{}}}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
  let i = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (i < frames.length) controller.enqueue(enc.encode(frames[i++]!));
        else controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function anthropicBody(messages: ProviderMessage[]): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(init.body as string);
    return sseResponse();
  });
  const provider = new AnthropicProvider({ apiKey: "k" });
  for await (const _ of provider.stream({
    model: "claude-sonnet-4-5",
    systemPrompt: "policy",
    messages,
  })) {
    void _;
  }
  return body;
}

function commonPrefix(a: string, b: string): string {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return a.slice(0, i);
}

describe("cache layout across adjacent steps", () => {
  it("keeps Anthropic system bytes identical and places the breakpoint before the volatile tail", async () => {
    const step1 = await anthropicBody([
      { role: "user", content: [{ type: "text", text: "do it" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            content: "ok",
            isError: false,
          },
        ],
      },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: agent\n</runtime_context>",
          },
        ],
      },
    ]);
    const step2 = await anthropicBody([
      { role: "user", content: [{ type: "text", text: "do it" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            content: "ok",
            isError: false,
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: plan\n</runtime_context>",
          },
        ],
      },
    ]);
    expect(JSON.stringify(step1.system)).toBe(JSON.stringify(step2.system));
    expect(JSON.stringify(step1.system)).not.toContain("<runtime_context>");
    const msgs1 = step1.messages as Array<{
      content: Array<{ cache_control?: unknown; text?: string }>;
    }>;
    const cached = msgs1.flatMap((m) => m.content).filter((c) => c.cache_control);
    for (const block of cached) {
      expect(block.text ?? "").not.toContain("<runtime_context>");
    }
    vi.restoreAllMocks();
  });

  it("keeps the OpenAI dialect prefix identical up to the volatile tail", () => {
    const history: ProviderMessage[] = [
      { role: "user", content: [{ type: "text", text: "do it" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            content: "ok",
            isError: false,
          },
        ],
      },
    ];
    const a = buildOpenAIMessages("SYS", [
      ...history,
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: agent\n</runtime_context>",
          },
        ],
      },
    ]);
    const b = buildOpenAIMessages("SYS", [
      ...history,
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: plan\n</runtime_context>",
          },
        ],
      },
    ]);
    const prefix = commonPrefix(JSON.stringify(a), JSON.stringify(b));
    expect(prefix).toContain("do it");
    expect(prefix).toContain("tool");
    expect(prefix).not.toContain("<runtime_context>");
  });

  it("keeps the Responses dialect prefix identical up to the volatile tail", () => {
    const history: ProviderMessage[] = [
      { role: "user", content: [{ type: "text", text: "do it" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            content: "ok",
            isError: false,
          },
        ],
      },
    ];
    const a = buildResponsesInput([
      ...history,
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: agent\n</runtime_context>",
          },
        ],
      },
    ]);
    const b = buildResponsesInput([
      ...history,
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: plan\n</runtime_context>",
          },
        ],
      },
    ]);
    const prefix = commonPrefix(JSON.stringify(a), JSON.stringify(b));
    expect(prefix).toContain("do it");
    expect(prefix).toContain("function_call");
    expect(prefix).not.toContain("<runtime_context>");
  });

  it("keeps the Gemini dialect prefix identical up to the volatile tail", () => {
    const history: ProviderMessage[] = [
      { role: "user", content: [{ type: "text", text: "do it" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            content: "ok",
            isError: false,
          },
        ],
      },
    ];
    const a = toGeminiContents([
      ...history,
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: agent\n</runtime_context>",
          },
        ],
      },
    ]);
    const b = toGeminiContents([
      ...history,
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<runtime_context>\nmode: plan\n</runtime_context>",
          },
        ],
      },
    ]);
    const prefix = commonPrefix(JSON.stringify(a), JSON.stringify(b));
    expect(prefix).toContain("do it");
    expect(prefix).toContain("functionCall");
    expect(prefix).not.toContain("<runtime_context>");
  });
});
