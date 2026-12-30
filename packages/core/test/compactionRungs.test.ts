import { describe, expect, it } from "vitest";
import { compact, COMPACTION_RUNGS, estimateEventTokens } from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event, ToolResultBlock } from "../src/types.js";

function makeEvents(turns = 5): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < turns; i++) {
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
        { type: "text", text: `thinking ${"x".repeat(150)}` },
        {
          type: "tool_use",
          id: `tc${i}`,
          name: "bash",
          input: { command: "ls" },
        },
      ],
    });
    const big = "result line\n".repeat(800);
    const r: ToolResultBlock = {
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: big,
    };
    void r;
    events.push({
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: big,
    });
  }
  return events;
}

const SUMMARY_TEXT =
  "## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)";

function scriptedProvider(steps: StreamEvent[][]): ChatProvider & { calls: StreamChatOptions[] } {
  const calls: StreamChatOptions[] = [];
  return {
    name: "mock",
    defaultModel: "m",
    smallModel: "m",
    calls,
    async *stream(opts: StreamChatOptions) {
      calls.push(opts);
      const step = steps[calls.length - 1] ?? [
        { kind: "text_delta", messageId: "s", text: SUMMARY_TEXT },
        { kind: "done", finishReason: "stop" },
      ];
      for (const ev of step) yield ev as StreamEvent;
    },
  } as ChatProvider & { calls: StreamChatOptions[] };
}

function okProvider(): ReturnType<typeof scriptedProvider> {
  return scriptedProvider([
    [
      { kind: "text_delta", messageId: "s", text: SUMMARY_TEXT },
      { kind: "done", finishReason: "stop" },
    ],
  ]);
}

describe("compaction rung ladder", () => {
  it("declares the ordered ladder cheapest-first", () => {
    expect(COMPACTION_RUNGS).toEqual(["offload", "summarize", "hard-trim"]);
  });

  it("traces every rung on a clean forced summarize run", async () => {
    const events = makeEvents();
    const res = await compact(events, {
      contextWindow: 500,
      force: true,
      summariser: okProvider(),
      summaryModel: "m",
    });
    expect(res.rungs).toBeDefined();
    expect(res.rungs!.map((r) => r.rung)).toEqual(["summarize", "hard-trim"]);

    const [summarize, hardTrim] = res.rungs!;
    expect(summarize.fired).toBe(true);
    expect(summarize.reason).toContain("summary applied");
    expect(summarize.tokensAfter).toBeLessThan(summarize.tokensBefore);

    for (const r of res.rungs!) {
      expect(r.tokensAfter).toBeLessThanOrEqual(r.tokensBefore);
    }
    void hardTrim;

    const boundary = res.events.find((e) => e.type === "compaction");
    expect(boundary).toBeDefined();
    expect((boundary as { rungs?: unknown[] }).rungs).toHaveLength(2);
  });

  it("records why the summarize rung did not fire when no summariser is configured", async () => {
    const events = makeEvents();
    const res = await compact(events, { contextWindow: 500, force: true });
    const summarize = res.rungs!.find((r) => r.rung === "summarize")!;
    expect(summarize.fired).toBe(false);
    expect(summarize.reason).toContain("no summariser");
    const hardTrim = res.rungs!.find((r) => r.rung === "hard-trim")!;
    expect(hardTrim.fired).toBe(true);
  });

  it("traces the hard-trim fallback when the summariser errors on a forced run", async () => {
    const events = makeEvents();
    const failing = scriptedProvider([[{ kind: "error", message: "boom" }]]);
    const res = await compact(events, {
      contextWindow: 500,
      force: true,
      summariser: failing,
      summaryModel: "m",
    });
    expect(res.summaryFailure?.outcome).toBe("hard-trim-fallback");
    const summarize = res.rungs!.find((r) => r.rung === "summarize")!;
    expect(summarize.fired).toBe(true);
    expect(summarize.reason).toContain("boom");
    expect(summarize.tokensAfter).toBe(summarize.tokensBefore);
    const boundary = res.events.find((e) => e.type === "compaction");
    expect((boundary as { summaryFailure?: unknown } | undefined)?.summaryFailure).toMatchObject({
      cause: "error",
      outcome: "hard-trim-fallback",
    });
  });

  it("traces an aborted proactive run without mutating events", async () => {
    const events = makeEvents();
    // Size-rejection errors walk the full prefix → history → serialized
    // shrink steps; keep failing every attempt so the proactive run aborts.
    const failing = scriptedProvider(
      Array.from({ length: 10 }, () => [{ kind: "error" as const, message: "context_length_exceeded" }]),
    );
    const res = await compact(events, {
      contextWindow: 100, // over target → due, but not forced
      summariser: failing,
      summaryModel: "m",
    });
    expect(res.summaryFailure?.outcome).toBe("aborted");
    expect(res.events).toBe(events); // intact, untouched
    const summarize = res.rungs!.find((r) => r.rung === "summarize")!;
    expect(summarize.reason).toContain("aborted");
  });

  it("omits the trace when nothing compacts at all", async () => {
    const events = makeEvents(2);
    const res = await compact(events, { contextWindow: 10_000_000 });
    expect(res.rungs).toBeUndefined();
  });

  it("measurement sanity: first rung tokensBefore matches the projected input size", async () => {
    const events = makeEvents();
    const res = await compact(events, {
      contextWindow: 500,
      force: true,
      summariser: okProvider(),
      summaryModel: "m",
    });
    const inputTokens = estimateEventTokens(events, estimateTokens);
    expect(res.rungs![0]!.tokensBefore).toBe(inputTokens);
  });
});
