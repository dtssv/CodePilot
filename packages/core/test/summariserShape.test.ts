// Trailing-instruction summarisation shape: the handoff template always rides
// inside the final user turn so no provider ever sees a second cache-breaking
// system persona.

import { describe, expect, it } from "vitest";
import { compact } from "@codepilot/context/compaction.js";
import type { Event } from "../src/types.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";

function makeEvents(): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < 4; i++) {
    events.push({
      type: "message",
      id: `m${i}`,
      role: "user",
      content: [{ type: "text", text: `user prompt ${i}${" ".repeat(200)}` }],
    });
    events.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [
        { type: "text", text: `answer ${"x".repeat(150)}` },
        {
          type: "tool_use",
          id: `tc${i}`,
          name: "bash",
          input: { command: "ls" },
        },
      ],
    } as never);
    events.push({
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: "result line\n".repeat(800),
    } as never);
  }
  return events;
}

type CapturedReq = {
  systemPrompt?: string;
  messages: Array<{
    role: string;
    content: Array<{ type: string; text?: string }>;
  }>;
  toolChoice?: string;
};

function capturingSummariser(capture: { req?: CapturedReq }, reply: string): ChatProvider {
  return {
    name: "fake",
    defaultModel: "m",
    smallModel: "s",
    async *stream(req: CapturedReq) {
      capture.req = req;
      yield { kind: "text_delta", messageId: "m", text: reply };
      yield { kind: "done", finishReason: "stop" };
    },
  } as unknown as ChatProvider;
}

const STRUCTURED_REPLY = [
  "## Goals",
  "g",
  "## Concepts",
  "(none)",
  "## Key files",
  "(none)",
  "## Errors",
  "(none)",
  "## Done",
  "d",
  "## Pending",
  "p",
  "## Current",
  "c",
  "## Up next",
  "u",
  "## Critical",
  "(none)",
].join("\n");

describe("summariser instruction shape", () => {
  it("without a supplied prefix the summariser still replays conversation turns", async () => {
    const capture: { req?: CapturedReq } = {};
    await compact(makeEvents(), {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: (s: string) => Math.ceil(s.length / 4),
      summariser: capturingSummariser(capture, STRUCTURED_REPLY),
      summaryModel: "s",
    });
    const req = capture.req!;
    expect(req.systemPrompt).toBeUndefined();
    expect(req.messages.length).toBeGreaterThan(1);
    const last = req.messages[req.messages.length - 1]!;
    const text = last.content.map((b) => b.text ?? "").join("\n");
    expect(text).toContain("Summarize the conversation above");
    expect(JSON.stringify(req.messages)).toContain("user prompt 0");
    expect(JSON.stringify(req.messages)).not.toContain("<conversation-to-summarize>");
    expect(req.toolChoice).toBe("none");
  });

  it("replayed prefix keeps the conversation system prompt and trails the instruction", async () => {
    const capture: { req?: CapturedReq } = {};
    await compact(makeEvents(), {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: (s: string) => Math.ceil(s.length / 4),
      summariser: capturingSummariser(capture, STRUCTURED_REPLY),
      summaryModel: "s",
      cacheFriendlyPrefix: {
        messages: [
          { role: "user", content: [{ type: "text", text: "real user turn" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "real assistant turn" }],
          },
        ],
        systemPrompt: "the conversation system prompt",
        promptCacheKey: "sess-1",
      },
    });
    const req = capture.req!;
    // Verbatim replay: system prompt and leading messages pass through.
    expect(req.systemPrompt).toBe("the conversation system prompt");
    expect(req.messages.length).toBe(3);
    expect(req.messages[0]!.role).toBe("user");
    const last = req.messages[2]!;
    expect(last.role).toBe("user");
    const text = last.content.map((b) => b.text ?? "").join("\n");
    expect(text).toContain("Summarize the conversation above");
    expect(req.toolChoice).toBe("none");
  });
});
