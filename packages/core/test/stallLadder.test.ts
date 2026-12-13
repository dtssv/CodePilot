import { describe, expect, it } from "vitest";
import {
  evaluateStallLadder,
  STALL_LADDERS,
  NO_PROGRESS_LOCK_TURNS,
  NO_EXPLORATION_LOCK_TURNS,
} from "@codepilot/agentloop/agent-convergence.js";
import {
  shrinkStepsFor,
  OVERFLOW_SHRINK_STEPS,
  PAYLOAD_SHRINK_STEPS,
  RESUME_LIMITS,
} from "@codepilot/agentloop/agent-resume.js";
import {
  detectOutputIssue,
  detectDegenerateText,
  looksLikePseudoToolCall,
} from "@codepilot/context/textDegeneration.js";

describe("evaluateStallLadder", () => {
  it("returns none / soft / strong / lock by threshold", () => {
    const ladder = { soft: 5, strong: 8, lock: 12 };
    expect(evaluateStallLadder(0, ladder)).toBe("none");
    expect(evaluateStallLadder(4, ladder)).toBe("none");
    expect(evaluateStallLadder(5, ladder)).toBe("soft");
    expect(evaluateStallLadder(8, ladder)).toBe("strong");
    expect(evaluateStallLadder(12, ladder)).toBe("lock");
  });

  it("keeps lock off when lock threshold is 0 (default)", () => {
    expect(NO_PROGRESS_LOCK_TURNS).toBe(0);
    expect(NO_EXPLORATION_LOCK_TURNS).toBe(0);
    expect(
      evaluateStallLadder(100, { soft: 5, strong: 8, lock: 0 }),
    ).toBe("strong");
  });

  it("declares the two soft→strong→lock ladders (failure is notice-only)", () => {
    expect(STALL_LADDERS.map((l) => l.name)).toEqual([
      "no_progress",
      "no_exploration",
    ]);
  });
});

describe("shrinkStepsFor", () => {
  it("parameterises overflow vs payload ladders", () => {
    expect([...shrinkStepsFor("overflow")]).toEqual(OVERFLOW_SHRINK_STEPS);
    expect([...shrinkStepsFor("payload")]).toEqual(PAYLOAD_SHRINK_STEPS);
    expect(shrinkStepsFor("overflow")).not.toEqual(shrinkStepsFor("payload"));
  });

  it("exposes resume caps in one table", () => {
    expect(RESUME_LIMITS.truncation).toBeGreaterThan(0);
    expect(RESUME_LIMITS.pseudoTool).toBeGreaterThan(0);
  });
});

describe("detectOutputIssue modes", () => {
  it("unit mode matches detectDegenerateText", () => {
    const text = "}`".repeat(5000);
    expect(detectDegenerateText(text)).not.toBeNull();
    expect(detectOutputIssue(text, "unit")?.mode).toBe("unit");
  });

  it("pseudo_tool mode matches looksLikePseudoToolCall", () => {
    const markup = "<tool_call>read_file</tool_call>";
    expect(looksLikePseudoToolCall(markup)).toBe(true);
    expect(detectOutputIssue(markup, "pseudo_tool")?.mode).toBe("pseudo_tool");
    expect(detectOutputIssue("plain prose", "pseudo_tool")).toBeNull();
  });
});
