// Compaction retained-tail compression: older tool results become
// artifact-backed previews and older reasoning is stripped, while the active
// assistant turn stays raw. Durable boundary overlays must rebuild the same
// model view on resume/replay.

import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { applyToolResultPruneOverlays, compact, foldRetainedTail, liveTranscript } from "@codepilot/context/compaction.js";

function oldTailEvents(): Event[] {
  return [
    { type: "message", id: "u0", role: "user", content: [{ type: "text", text: "start" }] },
    {
      type: "message",
      id: "a0",
      role: "assistant",
      content: [
        { type: "reasoning", text: "old reasoning that can be folded", signature: "sig0" },
        { type: "tool_use", id: "tc0", name: "read_file", input: { path: "a.txt" } },
      ],
    },
    {
      type: "tool_result",
      toolCallId: "tc0",
      name: "read_file",
      content: "A".repeat(4_000),
      artifactRef: "art_old",
    },
    { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "latest ask" }] },
    {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        { type: "reasoning", text: "latest reasoning stays" },
        { type: "tool_use", id: "tc1", name: "bash", input: { command: "echo latest" } },
      ],
    },
    { type: "tool_result", toolCallId: "tc1", name: "bash", content: "LATEST_RESULT" },
  ];
}

describe("compaction retained-tail fold", () => {
  it("folds older tool results and strips older reasoning but keeps the latest turn raw", () => {
    const folded = foldRetainedTail(oldTailEvents());
    expect(folded.changed).toBe(true);
    expect(folded.folds).toHaveLength(1);
    expect(folded.folds[0]).toMatchObject({ toolCallId: "tc0", originalChars: 4_000, name: "read_file" });
    expect(folded.folds[0]?.content).toContain("[folded tool_result of read_file");
    expect(folded.folds[0]?.content).toContain("art_old");
    expect(folded.stripReasoningMessageIds).toEqual(["a0"]);

    const byId = new Map(folded.events.map((e) => (e.type === "message" ? [e.id, e] : [e.type, e])));
    const a0 = byId.get("a0") as Extract<Event, { type: "message" }>;
    expect(a0.content.some((b) => b.type === "reasoning")).toBe(false);
    const a1 = byId.get("a1") as Extract<Event, { type: "message" }>;
    expect(a1.content.some((b) => b.type === "reasoning")).toBe(true);
    const latest = folded.events.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === "tc1");
    expect(latest?.content).toBe("LATEST_RESULT");
  });

  it("carries prior boundary overlays forward for events that stay in the tail", async () => {
    const summary = [
      "## Goals",
      "- test",
      "## Concepts",
      "- none",
      "## Key files",
      "- none",
      "## Errors",
      "- none",
      "## Done",
      "- none",
      "## Pending",
      "- none",
      "## Current",
      "- test",
      "## Up next",
      "- test",
      "## Critical",
      "- none",
    ].join("\n");
    const summariser = {
      name: "mock",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream() {
        yield { kind: "text_delta" as const, messageId: "m", text: summary };
        yield { kind: "done" as const, finishReason: "stop" as const };
      },
    } as never;
    const stub = "[folded tool_result of read_file (4,000 chars) — earlier output; read_artifact art_old for full text]\nhead";
    const events = [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "old summary ".repeat(1_500),
        folds: [{ toolCallId: "tc0", content: stub, originalChars: 4_000, name: "read_file" }],
        stripReasoningMessageIds: ["a0"],
      },
      {
        type: "message" as const,
        id: "a0",
        role: "assistant" as const,
        content: [{ type: "tool_use" as const, id: "tc0", name: "read_file", input: {} }],
      },
      { type: "tool_result" as const, toolCallId: "tc0", name: "read_file", content: stub },
      { type: "message" as const, id: "u1", role: "user" as const, content: [{ type: "text" as const, text: "next" }] },
      {
        type: "message" as const,
        id: "a1",
        role: "assistant" as const,
        content: [
          { type: "reasoning" as const, text: "older thought" },
          { type: "text" as const, text: "reply" },
        ],
      },
      { type: "message" as const, id: "u2", role: "user" as const, content: [{ type: "text" as const, text: "more" }] },
      { type: "message" as const, id: "a2", role: "assistant" as const, content: [{ type: "text" as const, text: "done" }] },
    ];
    const result = await compact(events, {
      force: true,
      contextWindow: 50_000,
      keepRecentMessages: 4,
      summariser,
    });
    const boundary = result.events.find((e): e is Extract<Event, { type: "compaction" }> => e.type === "compaction")!;
    expect(boundary.folds?.some((f) => f.toolCallId === "tc0")).toBe(true);
    expect(boundary.stripReasoningMessageIds).toContain("a0");
    expect(boundary.stripReasoningMessageIds).toContain("a1");
  });

  it("applies summary-boundary overlays for folds and reasoning strips", () => {
    const folded = foldRetainedTail(oldTailEvents());
    const boundary: Event = {
      type: "compaction",
      kind: "summary",
      summary: "handoff",
      folds: folded.folds,
      stripReasoningMessageIds: folded.stripReasoningMessageIds,
    };
    const overlaid = applyToolResultPruneOverlays([boundary, ...oldTailEvents()]);
    const a0 = overlaid.find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.id === "a0")!;
    expect(a0.content.some((b) => b.type === "reasoning")).toBe(false);
    const tr0 = overlaid.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === "tc0")!;
    expect(tr0.content.startsWith("[folded tool_result")).toBe(true);
  });

  it("compact() records reversible tail overlays and liveTranscript reproduces the compressed view", async () => {
    const events = [
      {
        type: "message" as const,
        id: "uPrev",
        role: "user" as const,
        content: [{ type: "text" as const, text: "older context ".repeat(2_000) }],
      },
      {
        type: "message" as const,
        id: "aPrev",
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "older reply ".repeat(2_000) }],
      },
      ...oldTailEvents(),
    ];
    const summary = [
      "## Goals",
      "- test",
      "## Concepts",
      "- none",
      "## Key files",
      "- none",
      "## Errors",
      "- none",
      "## Done",
      "- none",
      "## Pending",
      "- none",
      "## Current",
      "- test",
      "## Up next",
      "- test",
      "## Critical",
      "- none",
    ].join("\n");
    const summariser = {
      name: "mock",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream() {
        yield { kind: "text_delta" as const, messageId: "m", text: summary };
        yield { kind: "done" as const, finishReason: "stop" as const };
      },
    } as never;
    const result = await compact(events, {
      force: true,
      contextWindow: 50_000,
      keepRecentMessages: 2,
      summariser,
    });
    const boundary = result.events.find((e): e is Extract<Event, { type: "compaction" }> => e.type === "compaction")!;
    expect(boundary.folds?.some((f) => f.toolCallId === "tc0")).toBe(true);
    expect(boundary.stripReasoningMessageIds).toContain("a0");
    const compressedA0 = result.events.find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.id === "a0")!;
    expect(compressedA0.content.some((b) => b.type === "reasoning")).toBe(false);

    // Persisted order: original events followed by the appended boundary whose
    // keepFrom points at the first retained raw tail event (a0, index 3).
    const persisted = [...events, { ...boundary, keepFrom: 3 }];
    const rebuilt = liveTranscript(persisted);
    const rebuiltA0 = rebuilt.find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.id === "a0")!;
    const rebuiltTr0 = rebuilt.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === "tc0")!;
    expect(rebuiltA0.content.some((b) => b.type === "reasoning")).toBe(false);
    expect(rebuiltTr0.content.startsWith("[folded tool_result")).toBe(true);
    const resultTr0 = result.events.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === "tc0")!;
    expect(rebuiltTr0.content).toBe(resultTr0.content);
  });
});
