import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { anthropicCachePlacementConfigFromProviderConfig, reconstructAnthropicCacheBreakpoints } from "../src/anthropicCache.js";

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const MINIMAL_STREAM = [
  frame("message_start", {
    type: "message_start",
    message: { usage: { input_tokens: 10 } },
  }),
  frame("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  }),
  frame("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "ok" },
  }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("message_delta", {
    type: "message_delta",
    usage: { output_tokens: 1 },
    delta: { stop_reason: "end_turn" },
  }),
  frame("message_stop", { type: "message_stop" }),
];

function sseResponse(): Response {
  const enc = new TextEncoder();
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < MINIMAL_STREAM.length) controller.enqueue(enc.encode(MINIMAL_STREAM[i++]!));
        else controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const CALL: StreamChatOptions = {
  model: "claude-sonnet-4-5",
  systemPromptBlocks: ["policy", "stable env", "memory index"],
  messages: [
    { role: "user", content: [{ type: "text", text: "u1" }] },
    { role: "assistant", content: [{ type: "text", text: "a1" }] },
    { role: "user", content: [{ type: "text", text: "u2" }] },
    { role: "assistant", content: [{ type: "text", text: "a2" }] },
    {
      role: "system",
      content: [{ type: "text", text: "<runtime_context>now</runtime_context>" }],
    },
    { role: "user", content: [{ type: "text", text: "current" }] },
  ],
  tools: [
    { name: "read_file", description: "read", inputSchema: { type: "object" } },
    { name: "edit_file", description: "edit", inputSchema: { type: "object" } },
  ],
};

async function captureBody(config: { enableCaching?: boolean; cacheControlOnTools?: boolean; cacheTtl?: "5m" | "1h" }): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(init.body as string);
    return sseResponse();
  });
  const provider = new AnthropicProvider({ apiKey: "k", ...config });
  for await (const ev of provider.stream(CALL) as AsyncIterable<StreamEvent>) void ev;
  return body;
}

function actualPlacement(body: Record<string, unknown>): {
  count: number;
  systemIndexes: number[];
  toolIndex?: number;
  history: Array<{
    messageIndex: number;
    blockIndex: number;
    blockType: unknown;
  }>;
} {
  const system = Array.isArray(body.system) ? (body.system as Array<Record<string, unknown>>) : [];
  const systemIndexes = system.flatMap((block, index) => (block.cache_control ? [index] : []));
  const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
  const toolIndexes = tools.flatMap((tool, index) => (tool.cache_control ? [index] : []));
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ content?: Array<Record<string, unknown>> }>) : [];
  const history: Array<{
    messageIndex: number;
    blockIndex: number;
    blockType: unknown;
  }> = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const content = messages[messageIndex]!.content ?? [];
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      if (content[blockIndex]!.cache_control) {
        history.push({
          messageIndex,
          blockIndex,
          blockType: content[blockIndex]!.type,
        });
      }
    }
  }
  return {
    count: systemIndexes.length + toolIndexes.length + history.length,
    systemIndexes,
    ...(toolIndexes.length > 0 ? { toolIndex: toolIndexes[0]! } : {}),
    history,
  };
}

describe("Anthropic cache breakpoint reconstruction", () => {
  afterEach(() => vi.restoreAllMocks());

  it("matches the actual adapter wire placement", async () => {
    const body = await captureBody({});
    const reconstructed = reconstructAnthropicCacheBreakpoints(CALL);
    const actual = actualPlacement(body);
    expect(reconstructed).toMatchObject(actual);
    expect(reconstructed.count).toBe(4);
    expect(reconstructed.runtimeNoteCount).toBe(1);
  });

  it("matches gateway-compatible placement without a tool breakpoint", async () => {
    const body = await captureBody({ cacheControlOnTools: false });
    const reconstructed = reconstructAnthropicCacheBreakpoints(CALL, {
      cacheControlOnTools: false,
    });
    expect(reconstructed).toMatchObject(actualPlacement(body));
    expect(reconstructed.toolIndex).toBeUndefined();
  });

  it("extracts placement config from persisted provider-config artifacts", () => {
    expect(
      anthropicCachePlacementConfigFromProviderConfig({
        version: 1,
        kind: "provider-config",
        adapterConfiguration: {
          provider: "anthropic",
          cache: { enabled: true, controlOnTools: false, ttl: "1h" },
        },
      }),
    ).toEqual({
      enableCaching: true,
      cacheControlOnTools: false,
      cacheTtl: "1h",
    });

    expect(
      anthropicCachePlacementConfigFromProviderConfig({
        adapterConfiguration: {
          provider: "fallback",
          chain: [
            { provider: "gemini" },
            {
              provider: "anthropic",
              cache: { enabled: false, controlOnTools: true, ttl: "5m" },
            },
          ],
        },
      }),
    ).toEqual({
      enableCaching: false,
      cacheControlOnTools: true,
      cacheTtl: "5m",
    });

    expect(anthropicCachePlacementConfigFromProviderConfig(undefined)).toEqual({});
  });

  it("reflects disabled caching and one-hour ttl configuration", async () => {
    const disabledBody = await captureBody({ enableCaching: false });
    const disabled = reconstructAnthropicCacheBreakpoints(CALL, {
      enableCaching: false,
    });
    expect(disabled).toMatchObject(actualPlacement(disabledBody));
    expect(disabled.count).toBe(0);

    const hourlyBody = await captureBody({ cacheTtl: "1h" });
    const hourly = reconstructAnthropicCacheBreakpoints(CALL, {
      cacheTtl: "1h",
    });
    expect(hourly).toMatchObject(actualPlacement(hourlyBody));
    const system = hourlyBody.system as Array<Record<string, unknown>>;
    expect(system.flatMap((block) => (block.cache_control ? [block.cache_control] : []))).toContainEqual({ type: "ephemeral", ttl: "1h" });
  });
});
