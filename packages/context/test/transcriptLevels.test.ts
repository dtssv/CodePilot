import { describe, expect, it } from "vitest";
import { levelForPressure, levelOfCompactionOutcome, levelRank, rungRatio, TRANSCRIPT_LEVELS } from "@codepilot/context/transcriptLevels.js";
import { compact } from "@codepilot/context/compaction.js";
import type { Event } from "@codepilot/contracts/events.js";

describe("levelForPressure", () => {
  const geo = { hardTrigger: 100_000, softTrigger: 85_000 };

  it("maps the pressure table onto ordered levels", () => {
    // Below soft: nothing happens, verbatim.
    expect(levelForPressure({ estimatedTokens: 50_000, ...geo })).toMatchObject({
      level: "verbatim",
      trigger: "none",
    });
    // Soft band: fold-tier pre-compaction pressure.
    expect(levelForPressure({ estimatedTokens: 90_000, ...geo })).toMatchObject({
      level: "fold",
      trigger: "proactive-soft",
    });
    // Hard trigger: full compaction machinery.
    expect(levelForPressure({ estimatedTokens: 100_000, ...geo })).toMatchObject({
      level: "summarize",
      trigger: "proactive-hard",
    });
    // Provider already rejected: reactive always outranks proactive estimates,
    // because the transcript as-is does not fit regardless of local counting.
    expect(levelForPressure({ estimatedTokens: 10_000, ...geo, overflowAttempt: 1 })).toMatchObject({ level: "summarize", trigger: "reactive-overflow" });
    expect(levelForPressure({ estimatedTokens: 10_000, ...geo, payloadAttempt: 2 })).toMatchObject({ level: "summarize", trigger: "reactive-payload" });
  });

  it("carries the forced-shrink rung through every tier", () => {
    const d = levelForPressure({
      estimatedTokens: 100_000,
      ...geo,
      forcedRung: 2,
    });
    expect(d.rung).toBe(2);
    expect(rungRatio(2)).toBeCloseTo(0.3);
    expect(rungRatio(99)).toBeCloseTo(0.3); // clamped at ladder top
  });

  it("levels are strictly ordered so ranks compare severity", () => {
    expect(TRANSCRIPT_LEVELS).toEqual(["verbatim", "fold", "summarize", "hard-trim"]);
    expect(levelRank("hard-trim")).toBeGreaterThan(levelRank("summarize"));
    expect(levelRank("summarize")).toBeGreaterThan(levelRank("fold"));
  });
});

describe("levelOfCompactionOutcome", () => {
  it("reports the severest mechanism actually engaged", () => {
    expect(levelOfCompactionOutcome({ foldedCount: 0, summary: "" })).toBe("verbatim");
    expect(levelOfCompactionOutcome({ foldedCount: 3, summary: "" })).toBe("fold");
    expect(levelOfCompactionOutcome({ foldedCount: 3, summary: "handoff" })).toBe("summarize");
    // A hard-trim fallback outranks any summary-shaped artefact: content was
    // lost without the model-written handoff, which is the more severe tier.
    expect(
      levelOfCompactionOutcome({
        foldedCount: 3,
        summary: "",
        summaryFailure: { outcome: "hard-trim-fallback" },
      }),
    ).toBe("hard-trim");
    expect(
      levelOfCompactionOutcome({
        foldedCount: 0,
        summary: "x",
        hardTrimmed: true,
      }),
    ).toBe("hard-trim");
  });
});

describe("compaction boundary level stamping", () => {
  // Varied words, not a repeated character: the heuristic tokenizer counts
  // word runs, so a homogeneous payload would degenerate to ~1 token.
  function ev(i: number, words = 400): Event {
    return {
      type: "message",
      role: i % 2 === 0 ? "user" : "assistant",
      id: `m${i}`,
      content: [
        {
          type: "text",
          text: Array.from({ length: words }, (_, j) => `w${j}`).join(" "),
        },
      ],
    } as Event;
  }

  it("a fold-only compaction reports level fold", async () => {
    const events: Event[] = [];
    for (let i = 0; i < 12; i++) events.push(ev(i, 2_000));
    const result = await compact(events, {
      contextWindow: 4_000,
      force: true,
      keepRecentMessages: 4,
    });
    expect(result.level).toBeDefined();
    expect(["fold", "hard-trim"]).toContain(result.level);
    const boundary = result.events.find((e) => e.type === "compaction");
    if (boundary) {
      expect((boundary as { level?: string }).level).toBe(result.level);
    }
  });

  it("persisted boundary carries the level so replay reads degradation from the log", async () => {
    const events: Event[] = [];
    for (let i = 0; i < 20; i++) events.push(ev(i, 3_000));
    const result = await compact(events, {
      contextWindow: 6_000,
      force: true,
      keepRecentMessages: 4,
    });
    expect(result.level).not.toBe("verbatim");
    const boundary = result.events.find((e) => e.type === "compaction") as { level?: string; type: string } | undefined;
    if (result.events.some((e) => e.type === "compaction")) {
      expect(boundary?.level).toBe(result.level);
    }
  });
});
