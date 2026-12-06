// Forced-shrink escalation ladder + precompute generation validation.
// The ladder: repeated compaction failures dig deeper rather than retrying a
// shrink that already proved insufficient. Generation validation: a staged
// precompute is adopted only while the transcript it summarizes is current.

import { describe, expect, it } from "vitest";
import { forcedShrinkTarget, FORCED_SHRINK_RUNG_RATIOS } from "../src/compaction/geometry.js";
import { compact } from "../src/compaction/compaction.js";
import { runCompaction } from "../src/session/session-compaction.js";
import type { Event } from "../src/types.js";

function msg(id: string, role: "user" | "assistant", text: string): Event {
  return { type: "message", id, role, content: [{ type: "text", text }] } as Event;
}

function longTranscript(n: number, size = 400): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < n; i++) {
    const varied = Array.from({ length: size }, (_, j) => `w${(i * 31 + j * 7) % 53}`).join(" ");
    out.push(msg(`u${i}`, "user", varied));
    out.push(msg(`a${i}`, "assistant", varied));
  }
  return out;
}

describe("forcedShrinkTarget ladder", () => {
  it("rung 0 reproduces the standard half-trigger gear", () => {
    expect(forcedShrinkTarget(100_000, 0)).toBe(50_000);
    expect(forcedShrinkTarget(100_000)).toBe(50_000);
  });

  it("higher rungs dig monotonically deeper", () => {
    const r0 = forcedShrinkTarget(100_000, 0);
    const r1 = forcedShrinkTarget(100_000, 1);
    const r2 = forcedShrinkTarget(100_000, 2);
    expect(r1).toBeLessThan(r0);
    expect(r2).toBeLessThan(r1);
    expect(r1).toBe(Math.floor(100_000 * FORCED_SHRINK_RUNG_RATIOS[1]!));
    expect(r2).toBe(Math.floor(100_000 * FORCED_SHRINK_RUNG_RATIOS[2]!));
  });

  it("rungs clamp at the ladder end and never below the 8k floor", () => {
    expect(forcedShrinkTarget(100_000, 99)).toBe(forcedShrinkTarget(100_000, FORCED_SHRINK_RUNG_RATIOS.length - 1));
    expect(forcedShrinkTarget(10_000, 2)).toBe(8_000);
  });

  it("never exceeds the trigger even for tiny windows", () => {
    expect(forcedShrinkTarget(5_000, 0)).toBeLessThanOrEqual(5_000);
  });
});

describe("compaction escalation", () => {
  it("a forced compact at a deeper rung shrinks further than the standard gear", async () => {
    const events = longTranscript(30);
    const base = await compact(events, {
      contextWindow: 20_000,
      force: true,
      shrinkRung: 0,
      keepRecentTokens: 500,
    } as never);
    const deep = await compact(events, {
      contextWindow: 20_000,
      force: true,
      shrinkRung: 2,
      keepRecentTokens: 500,
    } as never);
    const count = (es: Event[]) => es.length;
    expect(count(deep.events)).toBeLessThanOrEqual(count(base.events));
    // The deeper gear's target is strictly smaller, so the retained verbatim
    // plus replacement content must fit a tighter budget.
    expect(deep.events.length).toBeLessThan(events.length);
  });
});

function fakeHost(events: Event[], linkId: string) {
    return {
      events,
      lastPersistedLinkId: linkId,
      precompact: null as { fingerprint: string; result: { events: Event[]; summary: string } } | null,
      config: { model: "mock" },
      model: "mock",
      id: "sess",
      cwd: "/tmp",
      cancelController: null,
      systemPromptCache: null,
      toolRegistry: { all: () => [] },
      providerOverride: {
        name: "mock-small",
        smallModel: "mock-small",
        async *stream() {
          yield { kind: "text_delta", messageId: "m", text: "summary" };
          yield { kind: "done", finishReason: "stop" };
        },
      },
    } as never;
}

describe("precompute generation validation", () => {
  it("a staged candidate is adopted while the transcript generation matches", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    const staged = { events: [msg("c", "user", "summary-stub")], summary: "s" };
    host.precompact = {
      fingerprint: `${events.length}:link-1`,
      result: staged as never,
    };
    const out = await runCompaction(host, 100_000, true);
    expect(out).toBe(staged);
  });

  it("appends after staging invalidate the candidate — a fresh compaction runs", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.precompact = {
      fingerprint: `${events.length}:link-1`,
      result: { events: [msg("c", "user", "stale")], summary: "stale" } as never,
    };
    // The conversation moved on: two more events persisted under a new link.
    events.push(msg("u-new", "user", "new input"), msg("a-new", "assistant", "new reply"));
    host.lastPersistedLinkId = "link-2";
    const out = await runCompaction(host, 100_000, true);
    expect(out).not.toBe(host.precompact?.result);
    expect(out.summary).not.toBe("stale");
    expect(host.precompact).toBeNull();
  });

  it("a link-id change at constant length still invalidates (content moved)", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.precompact = {
      fingerprint: `${events.length}:link-1`,
      result: { events: [msg("c", "user", "stale")], summary: "stale" } as never,
    };
    host.lastPersistedLinkId = "link-9";
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("stale");
  });

  it("focus compactions never reuse the unfocused precompute", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.precompact = {
      fingerprint: `${events.length}:link-1`,
      result: { events: [msg("c", "user", "unfocused")], summary: "unfocused" } as never,
    };
    const out = await runCompaction(host, 100_000, true, "focus on the refactor", true);
    expect(out.summary).not.toBe("unfocused");
  });
});

describe("streak-driven escalation end to end", () => {
  it("runCompaction deepens the shrink as the fail streak climbs", async () => {
    const transcript = () => longTranscript(30);
    async function depthFor(streak: number): Promise<number> {
      const host = fakeHost(transcript(), "link-1") as Record<string, unknown>;
      host.compactFailStreak = streak;
      const out = await runCompaction(host as never, 20_000, true);
      return out.events.length;
    }
    const clean = await depthFor(0);
    const deep = await depthFor(2);
    expect(deep).toBeLessThanOrEqual(clean);
    // The deeper target must actually bite: a transcript far over both rung
    // budgets retains strictly less at rung 2 than at rung 0.
    expect(deep).toBeLessThan(clean);
  });
});
