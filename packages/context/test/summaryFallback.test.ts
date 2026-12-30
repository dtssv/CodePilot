// Summary requests fall back to a bounded textual transcript when the cached
// prefix is too large to send, and retry once when the provider rejects it as
// oversized. Non-size failures are not retried.

import { describe, expect, it } from "vitest";
import { compact } from "../src/compactRun.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";

const SUMMARY = [
  "## Goals",
  "- x",
  "## Concepts",
  "- c",
  "## Key files",
  "- k",
  "## Errors",
  "- e",
  "## Done",
  "- d",
  "## Pending",
  "- p",
  "## Current",
  "- cur",
  "## Up next",
  "- up",
  "## Critical",
  "- crit",
].join("\n");

function history(rounds = 10): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < rounds; i++) {
    out.push(
      { type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: `question ${i} ${"q".repeat(400)}` }] },
      { type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: `answer ${i} UNIQUE_${i} ${"a".repeat(400)}` }] },
    );
  }
  return out;
}

function provider(calls: StreamChatOptions[], steps: StreamEvent[][]): ChatProvider {
  return {
    name: "mock",
    defaultModel: "m",
    smallModel: "m",
    async *stream(opts: StreamChatOptions) {
      calls.push(opts);
      const step = steps[calls.length - 1] ?? [
        { kind: "text_delta" as const, messageId: "s", text: SUMMARY },
        { kind: "done" as const, finishReason: "stop" },
      ];
      for (const ev of step) yield ev;
    },
  };
}

describe("summariser bounded fallback", () => {
  it("skips an oversized cached prefix and sends compressed transcript text instead", async () => {
    const calls: StreamChatOptions[] = [];
    const hugePrefix = {
      messages: Array.from({ length: 4 }, (_, i) => ({
        role: "user" as const,
        content: [{ type: "text" as const, text: `PREFIX_${i} ${"p".repeat(60_000)}` }],
      })),
      systemPrompt: "system prefix",
      tools: [{ name: "bash", description: "shell", inputSchema: { type: "object" } }],
    };
    const result = await compact(history(), {
      contextWindow: 32_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: provider(calls, []),
      summaryModel: "m",
      cacheFriendlyPrefix: hugePrefix,
    });
    expect(calls).toHaveLength(1);
    const opts = calls[0]!;
    // Fallback drops tools and the cached message prefix, using one bounded
    // transcript message plus the summary system prompt.
    expect(opts.tools).toBeUndefined();
    expect(opts.messages).toHaveLength(1);
    const text = opts.messages[0]!.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    expect(text).toContain("Transcript of the conversation to summarize");
    expect(text).toContain("question 0");
    expect(opts.systemPrompt).toContain("## Goals");
    expect(result.summary).toContain("## Goals");
  });

  it("retries once with serialized text when the provider rejects the full prefix as too large", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [{ kind: "error", message: "400: context_length_exceeded: prompt is too long", failureKind: "context_overflow" }],
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
      cacheFriendlyPrefix: {
        messages: [{ role: "user", content: [{ type: "text", text: "CACHED_PREFIX" }] }],
      },
    });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0]!.messages)).toContain("CACHED_PREFIX");
    expect(calls[1]!.tools).toBeUndefined();
    expect(calls[1]!.messages).toHaveLength(1);
    expect(JSON.stringify(calls[1]!.messages)).toContain("Transcript of the conversation to summarize");
    expect(result.summary).toContain("## Goals");
  });

  it("falls back to the history-only cache prefix before the serialized transcript", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [{ kind: "error", message: "400: context_length_exceeded", failureKind: "context_overflow" }],
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
      cacheFriendlyPrefix: {
        messages: [{ role: "user", content: [{ type: "text", text: "FULL_PREFIX_TAIL" }] }],
        systemPrompt: "cached system",
        tools: [{ name: "bash", description: "shell", inputSchema: { type: "object" } }],
      },
      summaryPrefixForEvents: (dropped) => ({
        messages: [{ role: "user", content: [{ type: "text", text: `HISTORY_ONLY_${dropped.length}` }] }],
        systemPrompt: "cached system",
        tools: [{ name: "bash", description: "shell", inputSchema: { type: "object" } }],
      }),
    });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0]!.messages)).toContain("FULL_PREFIX_TAIL");
    expect(JSON.stringify(calls[1]!.messages)).toContain("HISTORY_ONLY_");
    expect(JSON.stringify(calls[1]!.messages)).not.toContain("FULL_PREFIX_TAIL");
    expect(JSON.stringify(calls[1]!.messages)).not.toContain("Transcript of the conversation to summarize");
    expect(calls[1]!.systemPrompt).toBe("cached system");
    expect(calls[1]!.tools).toHaveLength(1);
  });

  it("nudges once when the summary reply misses the handoff structure", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [
        { kind: "text_delta", messageId: "s", text: "here is a prose summary without sections" },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
    });
    expect(calls).toHaveLength(2);
    const nudged = calls[1]!;
    const last = nudged.messages[nudged.messages.length - 1]!;
    expect(JSON.stringify(last)).toContain("required handoff template");
    expect(JSON.stringify(nudged.messages)).toContain("prose summary without sections");
    expect(result.summary).toContain("## Goals");
  });

  it("scales the summary output cap with the window and clamps to the model ceiling", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, []);
    await compact(history(), {
      contextWindow: 200_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
    });
    expect(calls[0]?.maxTokens).toBe(32_000);
    await compact(history(), {
      contextWindow: 200_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
      summaryMaxOutputTokens: 4_096,
    });
    expect(calls[1]?.maxTokens).toBe(4_096);
  });

  it("treats a length-truncated summary as incomplete and combines one continuation", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "s", text: "## Critical\n- continued tail" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
    });
    expect(calls).toHaveLength(2);
    const last = calls[1]!.messages[calls[1]!.messages.length - 1]!;
    expect(JSON.stringify(last)).toContain("cut off by the output limit");
    expect(result.summary).toContain("## Goals");
    expect(result.summary).toContain("continued tail");
  });

  it("fails compaction when the continuation is also length-truncated", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "s", text: "## Critical\n- still cut off" },
        { kind: "done", finishReason: "max_tokens" },
      ],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
    });
    expect(calls).toHaveLength(2);
    expect(result.summary).toBe("");
    expect(result.summaryFailure?.detail).toContain("truncated");
  });

  it("does not retry non-size summariser failures", async () => {
    const calls: StreamChatOptions[] = [];
    const p = provider(calls, [
      [{ kind: "error", message: "400: invalid api key", failureKind: "fatal" }],
      [{ kind: "text_delta", messageId: "s", text: SUMMARY }],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: p,
      summaryModel: "m",
    });
    expect(calls).toHaveLength(1);
    expect(result.summary).toBe("");
  });
});
