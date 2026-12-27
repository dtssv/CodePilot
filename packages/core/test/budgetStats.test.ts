// Output-budget attribution: projection correctness over the durable
// content_replacement records — per-tool/per-target aggregation, largest
// ordering, and the empty-log shape.

import { describe, expect, it } from "vitest";
import { analyzeBudgetUsage } from "@codepilot/context/budgetStats.js";
import type { Event } from "../src/types.js";

const offload = (target: "tool_result" | "image" | "tool_call_input", bytes: number, tool?: string, artifactRef = "art_aaaaaaaaaaaaaaaa"): Event =>
  ({
    type: "content_replacement",
    ownerId: "x",
    target,
    artifactRef,
    bytes,
    ...(tool !== undefined ? { tool } : {}),
  }) as unknown as Event;

describe("analyzeBudgetUsage", () => {
  it("empty log yields a zero report with correct shape", () => {
    const r = analyzeBudgetUsage([]);
    expect(r.offloadCount).toBe(0);
    expect(r.totalBytes).toBe(0);
    expect(r.byTool).toEqual([]);
    expect(r.largest).toEqual([]);
    expect(r.byTarget.tool_result).toEqual({ count: 0, bytes: 0 });
  });

  it("aggregates per tool and per target, sorted by bytes descending", () => {
    const r = analyzeBudgetUsage([
      offload("tool_result", 30_000, "bash"),
      offload("tool_result", 10_000, "bash"),
      offload("tool_result", 20_000, "grep"),
      offload("tool_call_input", 5_000, "edit_file"),
      offload("image", 80_000),
    ]);
    expect(r.offloadCount).toBe(5);
    expect(r.totalBytes).toBe(145_000);
    expect(r.byTool[0]).toEqual({ tool: "bash", count: 2, bytes: 40_000 });
    expect(r.byTool[1]).toEqual({ tool: "grep", count: 1, bytes: 20_000 });
    // Images carry no tool name and never appear in byTool.
    expect(r.byTool.find((t) => t.bytes === 80_000)).toBeUndefined();
    expect(r.byTarget.image).toEqual({ count: 1, bytes: 80_000 });
    expect(r.byTarget.tool_call_input).toEqual({ count: 1, bytes: 5_000 });
  });

  it("largest lists up to five offloads by size with refs for inspection", () => {
    const events: Event[] = [];
    for (let i = 0; i < 7; i++) {
      events.push(offload("tool_result", (i + 1) * 1000, "bash", `art_${String(i).padStart(16, "0")}`));
    }
    const r = analyzeBudgetUsage(events);
    expect(r.largest).toHaveLength(5);
    expect(r.largest[0]!.bytes).toBe(7000);
    expect(r.largest[0]!.artifactRef).toBe("art_0000000000000006");
    expect(r.largest[4]!.bytes).toBe(3000);
  });

  it("ignores non-offload events interleaved in the stream", () => {
    const r = analyzeBudgetUsage([
      {
        type: "message",
        id: "m1",
        role: "user",
        content: [],
      } as unknown as Event,
      offload("tool_result", 9_000, "bash"),
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: {},
      } as unknown as Event,
    ]);
    expect(r.offloadCount).toBe(1);
    expect(r.totalBytes).toBe(9_000);
  });
});
