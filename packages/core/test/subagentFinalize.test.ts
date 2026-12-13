import { describe, expect, it } from "vitest";
import { SUBAGENT_AUTHORITY_DISCLAIMER } from "@codepilot/subagent/outputScan.js";
import { finalizeSubagentReport } from "@codepilot/subagent/subagentFinalize.js";

describe("finalizeSubagentReport", () => {
  it("prepends the authority disclaimer after all other annotations", async () => {
    const result = await finalizeSubagentReport({
      finalText: "work complete",
      outcome: { conclusion: "work complete", steps: 1, ok: true },
      worktreeHandle: null,
      reusedWorktree: false,
      isolationFellBack: false,
      effectiveCwd: "/tmp/project",
      costLedger: { exceeded: false, usd: 0 } as never,
      costBudget: undefined,
      reachedTurnBudget: false,
      effectiveMaxSteps: undefined,
      droppedTools: [],
      effectiveType: "explore",
    });
    expect(result.finalText.startsWith(SUBAGENT_AUTHORITY_DISCLAIMER)).toBe(true);
    expect(result.finalText).toContain("work complete");
    expect(result.worktreeSnapshot).toBeUndefined();
  });

  it("marks cost-ceiling trips as failed handoffs", async () => {
    const result = await finalizeSubagentReport({
      finalText: "partial",
      outcome: { conclusion: "partial", steps: 2, ok: true },
      worktreeHandle: null,
      reusedWorktree: false,
      isolationFellBack: false,
      effectiveCwd: "/tmp/project",
      costLedger: { exceeded: true, usd: 0.0123 } as never,
      costBudget: 0.01,
      reachedTurnBudget: false,
      effectiveMaxSteps: undefined,
      droppedTools: [],
      effectiveType: "explore",
    });
    expect(result.outcome.ok).toBe(false);
    expect(result.finalText).toContain("cost budget exceeded");
    expect(result.finalText.indexOf(SUBAGENT_AUTHORITY_DISCLAIMER)).toBe(0);
  });

  it("keeps isolation, turn-budget, and dropped-tool signals ahead of the report", async () => {
    const result = await finalizeSubagentReport({
      finalText: "partial",
      outcome: { conclusion: "partial", steps: 3, ok: true },
      worktreeHandle: null,
      reusedWorktree: false,
      isolationFellBack: true,
      effectiveCwd: "/tmp/project",
      costLedger: { exceeded: false, usd: 0 } as never,
      costBudget: undefined,
      reachedTurnBudget: true,
      effectiveMaxSteps: 5,
      droppedTools: ["bash"],
      effectiveType: "explore",
    });
    expect(result.finalText).toContain("isolation fell back to parent cwd");
    expect(result.finalText).toContain("turn budget reached: 5, 3 tool step(s)");
    expect(result.finalText).toContain("dropped tools not in explore/plan pool");
    expect(result.finalText.indexOf(SUBAGENT_AUTHORITY_DISCLAIMER)).toBe(0);
  });
});
