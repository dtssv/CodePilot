import { describe, expect, it } from "vitest";
import {
  compact,
  defaultKeepRecentTokens,
  estimateEventTokens,
  findCutoff,
  snapCutoffToToolPairs,
  trimEventsToBudget,
  MIN_KEEP_RECENT_TOKENS,
} from "@codepilot/context/compaction.js";
import type { Event } from "../src/types.js";

// Compaction keep-window: token-based verbatim tail, message count as a floor,
// cut snapped to tool_use/tool_result pairs.

const est = (s: string): number => Math.ceil(s.length / 4);

function chat(turns: number): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < turns; i++) {
    out.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `u${i} ${"x".repeat(40)}` }],
    });
    out.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [{ type: "text", text: `a${i} ${"y".repeat(40)}` }],
    });
  }
  return out;
}

function toolTurns(turns: number, resultChars: number): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < turns; i++) {
    out.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `u${i}` }],
    });
    out.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: `tc${i}`,
          name: "bash",
          input: { command: "ls" },
        },
      ],
    });
    out.push({
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: "r".repeat(resultChars),
    });
  }
  return out;
}

/** Every kept tool_result must answer a tool_use that is still present. */
function orphanResults(events: Event[]): string[] {
  const uses = new Set<string>();
  for (const e of events) {
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) if (b.type === "tool_use") uses.add(b.id);
    }
  }
  return events.filter((e) => e.type === "tool_result" && !uses.has(e.toolCallId)).map((e) => (e as Extract<Event, { type: "tool_result" }>).toolCallId);
}

describe("defaultKeepRecentTokens", () => {
  it("is capped at 15k with an 8k floor", () => {
    expect(defaultKeepRecentTokens(200_000)).toBe(15_000);
    expect(defaultKeepRecentTokens(1_000_000)).toBe(15_000);
    expect(defaultKeepRecentTokens(64_000)).toBe(9_600);
    expect(defaultKeepRecentTokens(32_000)).toBe(MIN_KEEP_RECENT_TOKENS);
    expect(defaultKeepRecentTokens(0)).toBe(MIN_KEEP_RECENT_TOKENS);
    expect(defaultKeepRecentTokens(Number.NaN)).toBe(MIN_KEEP_RECENT_TOKENS);
  });
});

describe("findCutoff with keepRecentTokens", () => {
  it("keeps more small turns than the message floor when tokens allow", () => {
    const events = chat(30);
    const byCount = findCutoff(events, 2);
    const byTokens = findCutoff(events, 2, {
      keepRecentTokens: 200,
      estimateTokens: est,
    });
    expect(byTokens).toBeLessThan(byCount);
    const tail = estimateEventTokens(events.slice(byTokens), est);
    expect(tail).toBeGreaterThanOrEqual(200);
    expect(tail).toBeLessThan(250);
    // The cut lands on a message boundary.
    expect(events[byTokens]!.type).toBe("message");
  });

  it("falls back to the message floor when one huge tool result fills the budget", () => {
    const events = toolTurns(12, 40_000);
    const floorOnly = findCutoff(events, 5);
    expect(findCutoff(events, 5, { keepRecentTokens: 1_000, estimateTokens: est })).toBe(floorOnly);
  });

  it("returns 0 when the whole transcript fits in the token budget", () => {
    const events = chat(30);
    expect(
      findCutoff(events, 2, {
        keepRecentTokens: 1_000_000,
        estimateTokens: est,
      }),
    ).toBe(0);
  });

  it("without keepRecentTokens behaves exactly like the legacy count cut", () => {
    const events = chat(10);
    // keep=3 → cut at the 4th-newest message (index 16 of 20).
    expect(findCutoff(events, 3)).toBe(16);
    expect(findCutoff(events, 3, {})).toBe(16);
  });
});

describe("snapCutoffToToolPairs", () => {
  // A steer lands between a tool_use and its result: a cut on the steer
  // would keep r0 and drop the assistant message that owns tc0.
  const events: Event[] = [
    {
      type: "message",
      id: "u0",
      role: "user",
      content: [{ type: "text", text: "go" }],
    },
    {
      type: "message",
      id: "a0",
      role: "assistant",
      content: [{ type: "tool_use", id: "tc0", name: "bash", input: {} }],
    },
    {
      type: "message",
      id: "s0",
      role: "user",
      steer: true,
      content: [{ type: "text", text: "also" }],
    },
    { type: "tool_result", toolCallId: "tc0", name: "bash", content: "ok" },
    {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    },
    {
      type: "message",
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "next" }],
    },
    {
      type: "message",
      id: "a2",
      role: "assistant",
      content: [{ type: "text", text: "sure" }],
    },
  ];

  it("pulls the cut back to the assistant message that owns a kept result", () => {
    expect(snapCutoffToToolPairs(events, 2)).toBe(1);
    expect(findCutoff(events, 3)).toBe(1);
  });

  it("is a no-op on a well-ordered log", () => {
    const ordered = toolTurns(4, 10);
    for (let cut = 0; cut <= ordered.length; cut++) {
      if (ordered[cut]?.type !== "message") continue;
      expect(snapCutoffToToolPairs(ordered, cut)).toBe(cut);
    }
  });
});

describe("compact / trim in token mode", () => {
  it("compact() without keepRecentMessages keeps tool pairs intact", async () => {
    const events = toolTurns(12, 4_000);
    const r = await compact(events, {
      contextWindow: 3_000,
      force: true,
      estimateTokens: est,
    });
    expect(r.events.length).toBeLessThan(events.length);
    expect(orphanResults(r.events)).toEqual([]);
    // The active user turn survives.
    expect(r.events.some((e) => e.type === "message" && e.id === "u11")).toBe(true);
  });

  it("explicit keepRecentTokens keeps a larger verbatim tail than the legacy count", async () => {
    // Short turns against a window that still forces a trim: the legacy
    // count keeps a handful of messages; a larger token tail keeps more.
    const events = chat(40);
    const legacy = await compact(events, {
      contextWindow: 400,
      force: true,
      keepRecentMessages: 2,
      estimateTokens: est,
    });
    const tokens = await compact(events, {
      contextWindow: 400,
      force: true,
      keepRecentMessages: 2,
      keepRecentTokens: 300,
      estimateTokens: est,
    });
    const kept = (r: { events: Event[] }) => r.events.filter((e) => e.type === "message" && (e.id.startsWith("u") || e.id.startsWith("a"))).length;
    expect(kept(tokens)).toBeGreaterThan(kept(legacy));
  });

  it("trimEventsToBudget still fits when keepRecentTokens exceeds the budget", () => {
    const events = toolTurns(10, 2_000);
    const budget = 1_500;
    const out = trimEventsToBudget(events, budget, {
      keepRecentMessages: 5,
      keepRecentTokens: 1_000_000,
      estimateTokens: est,
    });
    expect(out.trimmed).toBe(true);
    expect(orphanResults(out.events)).toEqual([]);
    expect(out.events.some((e) => e.type === "message" && e.id === "u9")).toBe(true);
  });
});
