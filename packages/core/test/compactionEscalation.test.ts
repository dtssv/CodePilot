// Forced-shrink escalation ladder + precompute generation validation.
// The ladder: repeated compaction failures dig deeper rather than retrying a
// shrink that already proved insufficient. Generation validation: a staged
// precompute is adopted only while the transcript it summarizes is current.

import { describe, expect, it } from "vitest";
import { forcedShrinkTarget, FORCED_SHRINK_RUNG_RATIOS } from "@codepilot/context/geometry.js";
import { compact } from "@codepilot/context/compaction.js";
import { eventSequenceHash, precomputeKey, runCompaction } from "@codepilot/session/sessionCompaction.js";
import { CompactionState } from "@codepilot/session/compactionState.js";
import { UsageState } from "@codepilot/session/usageState.js";
import type { Event } from "../src/types.js";

function msg(id: string, role: "user" | "assistant", text: string): Event {
  return {
    type: "message",
    id,
    role,
    content: [{ type: "text", text }],
  } as Event;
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
    compactionState: new CompactionState(),
    usageState: new UsageState(),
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
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: staged as never,
    });
    const out = await runCompaction(host, 100_000, true);
    expect(out).toBe(staged);
  });

  it("appends after staging invalidate a metadata-less legacy record — a fresh compaction runs", async () => {
    // Records staged before the tail-tolerant reuse design carry no cutoff/
    // prefix proof, so the conservative fallback still applies to them.
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "stale")],
        summary: "stale",
      } as never,
    });
    events.push(msg("u-new", "user", "new input"), msg("a-new", "assistant", "new reply"));
    host.lastPersistedLinkId = "link-2";
    const out = await runCompaction(host, 100_000, true);
    expect(out).not.toBe(host.compactionState.precompact()?.result);
    expect(out.summary).not.toBe("stale");
    expect(host.compactionState.precompact()).toBeNull();
  });

  /** Build a properly-staged record the way precomputeCompaction does: cutoff
   * events summarized into one compaction event, the rest verbatim. */
  function stagedRecord(host: ReturnType<typeof fakeHost>, cutoff: number) {
    const events = host.events as Event[];
    const preLen = events.length;
    const ce = {
      type: "compaction",
      kind: "summary",
      summary: "precomputed-summary",
    } as unknown as Event;
    const tail = events.slice(cutoff);
    const replacement = [ce];
    return {
      record: {
        fingerprint: precomputeKey(host, undefined),
        result: {
          events: [...replacement, ...tail],
          summary: "precomputed-summary",
          foldedCount: 0,
          droppedRange: { from: 0, to: cutoff },
        } as never,
        cutoff,
        preLen,
        prefixHash: eventSequenceHash(events.slice(0, cutoff)),
        replacement,
      },
      ce,
    };
  }

  it("tail growth after staging does NOT invalidate: the live tail stays verbatim beside the summary", async () => {
    const events = longTranscript(4, 20); // 8 events
    const host = fakeHost(events, "link-1");
    const { record, ce } = stagedRecord(host, 5);
    host.compactionState.setPrecompact(record as never);
    // The user types the next message and the turn runs; the staged summary
    // remains reusable for this append-only tail growth.
    events.push(msg("u-new", "user", "new input"), msg("a-new", "assistant", "new reply"));
    host.lastPersistedLinkId = "link-2";
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).toBe("precomputed-summary");
    expect(out.events[0]).toBe(ce);
    // The live tail — including the post-staging events — survives verbatim.
    const ids = out.events.map((e) => (e as { id?: string }).id);
    expect(ids).toContain("u-new");
    expect(ids).toContain("a-new");
    expect(ids).toContain("a3");
    // Nothing summarized into the dropped range leaks back.
    expect(ids).not.toContain("u0");
  });

  it("a mid-history compaction voids the prefix proof — fresh compaction runs", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    const { record } = stagedRecord(host, 5);
    host.compactionState.setPrecompact(record as never);
    // Simulate another compaction rewriting the prefix: positions 0..4 now
    // hold different events.
    events.splice(0, 5, msg("cx", "user", "other compaction output"));
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("precomputed-summary");
  });

  it("an overgrown tail past the trigger rejects reuse — the stale cutoff cannot carry it", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    const { record } = stagedRecord(host, 5);
    host.compactionState.setPrecompact(record as never);
    // Tail balloons: reuse would splice a result still over the trigger.
    for (let i = 0; i < 60; i++) {
      // Varied word runs — the heuristic tokenizer counts words, not chars.
      const words = Array.from({ length: 3000 }, (_, j) => `w${(i * 13 + j) % 97}`).join(" ");
      events.push(msg(`big${i}`, "user", words));
    }
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("precomputed-summary");
  });

  it("a link-id change at constant length still invalidates (content moved)", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "stale")],
        summary: "stale",
      } as never,
    });
    host.lastPersistedLinkId = "link-9";
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("stale");
  });

  it("changed compact instructions invalidate the staged result", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "stale-instr")],
        summary: "stale-instr",
      } as never,
    });
    // The staged summary was written WITHOUT instructions; the reuse request
    // carries project/hook instructions — applying it would silently drop
    // mandated content from the handoff.
    const out = await runCompaction(host, 100_000, true, "preserve the migration plan");
    expect(out.summary).not.toBe("stale-instr");
  });

  it("a moved fail streak (shrink rung) invalidates the staged result", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setFailStreak(0);
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "stale-rung")],
        summary: "stale-rung",
      } as never,
    });
    // Escalation since staging: the cache targeted the wrong depth.
    host.compactionState.setFailStreak(2);
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("stale-rung");
  });

  it("a small-model switch invalidates the staged result", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "stale-model")],
        summary: "stale-model",
      } as never,
    });
    host.config = { ...host.config, smallModel: "other-small" } as never;
    const out = await runCompaction(host, 100_000, true);
    expect(out.summary).not.toBe("stale-model");
  });

  it("focus compactions never reuse the unfocused precompute", async () => {
    const events = longTranscript(4, 20);
    const host = fakeHost(events, "link-1");
    host.compactionState.setPrecompact({
      fingerprint: precomputeKey(host, undefined),
      result: {
        events: [msg("c", "user", "unfocused")],
        summary: "unfocused",
      } as never,
    });
    const out = await runCompaction(host, 100_000, true, "focus on the refactor", true);
    expect(out.summary).not.toBe("unfocused");
  });
});

describe("streak-driven escalation end to end", () => {
  it("runCompaction deepens the shrink as the fail streak climbs", async () => {
    const transcript = () => longTranscript(30);
    async function depthFor(streak: number): Promise<number> {
      const host = fakeHost(transcript(), "link-1") as Record<string, unknown>;
      host.compactionState.setFailStreak(streak);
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
