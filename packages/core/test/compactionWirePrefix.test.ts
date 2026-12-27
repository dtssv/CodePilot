// The compaction summary request must share the main wire request's cached
// bytes (tools + static/stable system + history) for every provider dialect.
// Passing `systemPrompt.full` into the summariser folds the volatile tail into
// the system block and breaks OpenAI Chat / Gemini prefixes.

import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { streamOnce } from "@codepilot/agentloop/streamOnce.js";
import { compact } from "@codepilot/context/compaction.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { GeminiProvider } from "@codepilot/providers/gemini.js";
import { OpenAIProvider } from "@codepilot/providers/openai.js";
import { buildCacheFriendlySummaryPrefix } from "@codepilot/session/compaction/run.js";
import type { CompactionEconomyHost } from "@codepilot/session/compaction/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Event } from "../src/types.js";

const SUMMARY_TEXT = [
  "## Goals",
  "- x",
  "## Concepts",
  "- (none)",
  "## Key files",
  "- (none)",
  "## Errors",
  "- (none)",
  "## Done",
  "- (none)",
  "## Pending",
  "- (none)",
  "## Current",
  "- (none)",
  "## Up next",
  "- (none)",
  "## Critical",
  "- (none)",
].join("\n");

function makeEvents(turns = 6): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < turns; i++) {
    events.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `turn ${i} question ${"word ".repeat(120)}` }],
    });
    events.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [{ type: "text", text: `turn ${i} answer ${"reply ".repeat(120)}` }],
    });
  }
  return events;
}

function makeHost(events: Event[]) {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register({
    name: "bash",
    description: "run a shell command",
    inputSchema: z.object({ command: z.string() }),
    permission: "read",
    async execute() {
      return { content: "ok" };
    },
  } as never);
  const staticPrefix = "# static policy\nDo the right thing.\n";
  const stableContext = "<environment>\ncwd: /work\n</environment>\n<memory>\nstub\n</memory>";
  const volatileSuffix = "<runtime>\nsession_id: s1\n</runtime>\n\n<plan>\n- [ ] hidden volatile plan\n</plan>";
  const systemPromptCache = {
    staticPrefix,
    stableContext,
    volatileSuffix,
    dynamicSuffix: stableContext,
    full: `${staticPrefix}\n${stableContext}\n\n${volatileSuffix}`,
  };
  const host = {
    id: "sess-wire-prefix",
    cwd: "/work",
    config: { provider: "openai", model: "mock-model" },
    model: "mock-model",
    mode: "agent",
    events,
    toolRegistry,
    advertisedToolNames: new Set<string>(),
    activatedToolNames: new Set<string>(),
    systemPromptCache,
  } as unknown as CompactionEconomyHost;
  return { host, systemPromptCache };
}

async function captureMainWire(
  host: CompactionEconomyHost,
  prefix: NonNullable<ReturnType<typeof buildCacheFriendlySummaryPrefix>>,
): Promise<StreamChatOptions> {
  let captured: StreamChatOptions | undefined;
  const provider = {
    name: "capture-main",
    defaultModel: "mock-model",
    smallModel: "mock-model",
    // biome-ignore lint/correctness/useYield: capture-only mock provider
    async *stream(opts: StreamChatOptions) {
      captured = opts;
    },
  } as unknown as ChatProvider;
  const deps = {
    cwd: "/work",
    config: { model: "mock-model" },
    systemPrompt: host.systemPromptCache,
    promptCacheKey: host.id,
  } as unknown as AgentDeps;
  for await (const _ of streamOnce(provider, deps, prefix.messages, prefix.tools ?? [], "mid")) void _;
  expect(captured).toBeDefined();
  return captured!;
}

async function captureSummaryWire(events: Event[], prefix: NonNullable<ReturnType<typeof buildCacheFriendlySummaryPrefix>>): Promise<StreamChatOptions> {
  let captured: StreamChatOptions | undefined;
  const provider = {
    name: "capture-summary",
    defaultModel: "mock-model",
    smallModel: "mock-model",
    async *stream(opts: StreamChatOptions) {
      captured = opts;
      yield { kind: "text_delta", messageId: "s", text: SUMMARY_TEXT } as StreamEvent;
      yield { kind: "done", finishReason: "stop" } as StreamEvent;
    },
  } as ChatProvider;
  await compact(events, {
    contextWindow: 400,
    force: true,
    summariser: provider,
    summaryModel: "mock-model",
    cacheFriendlyPrefix: prefix,
  });
  expect(captured).toBeDefined();
  return captured!;
}

const SSE = {
  openai: `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
  anthropic:
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"m","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
  gemini: 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
};

async function renderBody(kind: "openai" | "anthropic" | "gemini", opts: StreamChatOptions): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(SSE[kind], { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const provider =
    kind === "openai"
      ? new OpenAIProvider({ apiKey: "k", baseURL: "http://mock.local", maxRetries: 0, streamIdleTimeoutMs: 0 })
      : kind === "anthropic"
        ? new AnthropicProvider({ apiKey: "k", baseURL: "http://mock.local", maxRetries: 0, streamIdleTimeoutMs: 0 })
        : new GeminiProvider({ apiKey: "k", baseURL: "http://mock.local", maxRetries: 0, streamIdleTimeoutMs: 0 });
  try {
    for await (const _ of provider.stream(opts)) void _;
  } catch {
    /* body was captured before any transport/parse edge */
  } finally {
    vi.unstubAllGlobals();
  }
  expect(body).toBeDefined();
  return body!;
}

function components(kind: "openai" | "anthropic" | "gemini", body: Record<string, unknown>): { tools: unknown; system: unknown; messages: unknown[] } {
  if (kind === "openai") {
    const messages = body.messages as unknown[];
    const system = messages[0];
    const rest = messages.slice(1);
    // The trailing runtime_context is demoted to a `user` message; drop it to
    // get the stable conversation prefix.
    const history = rest.slice(0, -1);
    return { tools: body.tools, system, messages: history };
  }
  if (kind === "anthropic") {
    const messages = body.messages as unknown[];
    return { tools: body.tools, system: body.system, messages: messages.slice(0, -1) };
  }
  const contents = body.contents as unknown[];
  return { tools: body.tools, system: body.systemInstruction, messages: contents.slice(0, -1) };
}

function stableBytes(parts: { tools: unknown; system: unknown; messages: unknown[] }): string {
  return [JSON.stringify(parts.tools ?? null), JSON.stringify(parts.system ?? null), ...parts.messages.map((m) => JSON.stringify(m))].join("\u0000");
}

function sharedPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

describe("compaction summary prefix matches the main wire request", () => {
  for (const kind of ["openai", "anthropic", "gemini"] as const) {
    it(`has a byte-identical tools+system+history prefix (${kind})`, async () => {
      const events = makeEvents();
      const { host, systemPromptCache } = makeHost(events);
      const prefix = buildCacheFriendlySummaryPrefix(host)!;
      expect(prefix.systemPrompt).toBe(
        [systemPromptCache.staticPrefix, systemPromptCache.stableContext]
          .filter((p) => p.trim().length > 0)
          .join(systemPromptCache.staticPrefix.endsWith("\n") ? "\n" : "\n\n"),
      );
      expect(prefix.systemPrompt).not.toContain("<runtime>");
      expect(prefix.systemPromptBlocks).toEqual([systemPromptCache.staticPrefix, systemPromptCache.stableContext]);

      const mainOpts = await captureMainWire(host, prefix);
      const summaryOpts = await captureSummaryWire(events, prefix);
      const mainBody = await renderBody(kind, mainOpts);
      const summaryBody = await renderBody(kind, summaryOpts);
      const mainParts = components(kind, mainBody);
      const summaryParts = components(kind, summaryBody);

      const mainStable = stableBytes(mainParts);
      const summaryStable = stableBytes(summaryParts);
      expect(summaryParts.system).toEqual(mainParts.system);
      expect(mainStable).toBe(summaryStable);
      expect(mainStable).toContain("turn 5 answer");
      expect(mainStable).not.toContain("<runtime>");

      // Serialize the full provider messages (with their divergent tails) and
      // prove the first differing byte comes only after the stable prefix.
      const mainFull = [
        JSON.stringify(mainParts.tools ?? null),
        JSON.stringify(mainParts.system ?? null),
        ...(kind === "openai"
          ? (mainBody.messages as unknown[]).slice(1).map((m) => JSON.stringify(m))
          : kind === "anthropic"
            ? (mainBody.messages as unknown[]).map((m) => JSON.stringify(m))
            : (mainBody.contents as unknown[]).map((m) => JSON.stringify(m))),
      ].join("\u0000");
      const summaryFull = [
        JSON.stringify(summaryParts.tools ?? null),
        JSON.stringify(summaryParts.system ?? null),
        ...(kind === "openai"
          ? (summaryBody.messages as unknown[]).slice(1).map((m) => JSON.stringify(m))
          : kind === "anthropic"
            ? (summaryBody.messages as unknown[]).map((m) => JSON.stringify(m))
            : (summaryBody.contents as unknown[]).map((m) => JSON.stringify(m))),
      ].join("\u0000");
      expect(sharedPrefixLength(mainFull, summaryFull)).toBeGreaterThanOrEqual(mainStable.length);
    });
  }
});
