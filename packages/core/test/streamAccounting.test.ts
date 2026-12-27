import { describe, expect, it } from "vitest";

import { applyUsageSnapshot, buildRequestEvent, emptyRequestUsage } from "@codepilot/agentloop/agent-run/streamAccounting.js";
import { dropDiscardedPartialEvents } from "@codepilot/agentloop/agent-run/attemptSealing.js";
import type { Event } from "../src/types.js";

describe("stream usage accounting", () => {
  it("credits only monotonic snapshot deltas and ignores duplicate usage frames", () => {
    const state = {
      totalUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      lastInputTokens: 0,
    };
    const request = emptyRequestUsage();
    const deltas: Array<{
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }> = [];

    const first = applyUsageSnapshot(state, request, { input: 100, output: 7, cacheRead: 40, cacheWrite: 5 }, (d) => deltas.push(d));
    expect(first).toMatchObject({
      input: 100,
      output: 7,
      cacheRead: 40,
      cacheWrite: 5,
    });
    expect(deltas).toEqual([{ input: 100, output: 7, cacheRead: 40, cacheWrite: 5 }]);
    expect(state.totalUsage).toEqual({
      input: 100,
      output: 7,
      cacheRead: 40,
      cacheWrite: 5,
    });
    // Request size is the whole prompt: lanes sum when no promptTokens is given.
    expect(state.lastInputTokens).toBe(145);

    expect(applyUsageSnapshot(state, request, { input: 100, output: 7, cacheRead: 40, cacheWrite: 5 }, (d) => deltas.push(d))).toBeUndefined();
    const second = applyUsageSnapshot(
      state,
      request,
      {
        input: 130,
        output: 9,
        cacheRead: 50,
        cacheWrite: 5,
        cacheBreakpoints: 2,
      },
      (d) => deltas.push(d),
    );
    expect(second?.cacheBreakpoints).toBe(2);
    expect(deltas[1]).toEqual({
      input: 30,
      output: 2,
      cacheRead: 10,
      cacheWrite: 0,
    });
    expect(state.totalUsage).toEqual({
      input: 130,
      output: 9,
      cacheRead: 50,
      cacheWrite: 5,
    });
    expect(state.lastInputTokens).toBe(185);
  });

  it("measures warm-cache prompt size by promptTokens, not the collapsed input lane", () => {
    const state = {
      totalUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      lastInputTokens: 0,
    };
    const request = emptyRequestUsage();
    // Anthropic warm-cache shape: the bulk of the prompt is served from cache,
    // so input_tokens collapses to the new-token delta. Window utilization
    // must still measure the whole prompt or the gauge reads ~1% of a nearly
    // full window.
    applyUsageSnapshot(state, request, {
      input: 1_200,
      output: 50,
      cacheRead: 98_000,
      cacheWrite: 0,
      promptTokens: 99_200,
    });
    expect(state.lastInputTokens).toBe(99_200);
  });

  it("preserves provider-reported cost as cumulative request evidence", () => {
    const state = {
      totalUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      lastInputTokens: 0,
    };
    const request = emptyRequestUsage();
    const deltas: Array<{
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUSD?: number;
    }> = [];

    applyUsageSnapshot(state, request, { input: 100, output: 7, costUSD: 0.01 }, (d) => deltas.push(d));
    const second = applyUsageSnapshot(state, request, { input: 100, output: 7, costUSD: 0.02 }, (d) => deltas.push(d));

    expect(second?.costUSD).toBe(0.02);
    expect(request.costUSD).toBe(0.02);
    expect(deltas).toEqual([
      { input: 100, output: 7, cacheRead: 0, cacheWrite: 0, costUSD: 0.01 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0.01 },
    ]);
  });

  it("builds durable request rows with optional failure/cache/system-notice evidence", () => {
    const row = buildRequestEvent({
      startedAt: 100,
      finishedAt: 160,
      ttftMs: 25,
      model: "mock",
      provider: "backup",
      usage: {
        input: 10,
        output: 2,
        cacheRead: 3,
        cacheWrite: 4,
        cacheBreakpoints: 1,
      },
      ok: false,
      systemNoticeIds: ["notice1"],
      error: "429 rate limit",
      failureKind: "transient",
    });
    expect(row).toMatchObject({
      type: "request",
      durationMs: 60,
      ttftMs: 25,
      provider: "backup",
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      cacheBreakpoints: 1,
      ok: false,
      systemNoticeIds: ["notice1"],
      failureKind: "transient",
    });
  });
});

describe("attempt orphan sealing helpers", () => {
  it("drops only the discarded attempt's deltas and streamed tool_call rows", () => {
    const events: Event[] = [
      {
        type: "message_delta",
        messageId: "keep",
        delta: { type: "text", text: "k" },
      },
      {
        type: "message_delta",
        messageId: "drop",
        delta: { type: "text", text: "d" },
      },
      { type: "tool_call", id: "keep_call", name: "read_file", input: {} },
      { type: "tool_call", id: "drop_call", name: "write_file", input: {} },
      { type: "usage", usage: { input: 1, output: 1 } },
    ];
    dropDiscardedPartialEvents(events, "drop", new Set(["drop_call"]));
    expect(events.map((e) => e.type)).toEqual(["message_delta", "tool_call", "usage"]);
    expect(events[1]).toMatchObject({ id: "keep_call" });
  });
});
