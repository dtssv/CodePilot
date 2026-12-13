// The merge report is deterministic evidence: every field derives from member
// results already on the TeamRunResult — a bad merge cannot be flattered by
// summary prose. Conflict entries carry WHY they matter; residual risks are
// never silent.

import { describe, expect, it } from "vitest";
import { buildTeamMergeReport, renderMergeReport } from "@codepilot/subagent/teamRender.js";
import type { TeamMemberResult, TeamRunResult } from "@codepilot/subagent/teams.js";

function member(name: string, files: string[], ok = true, failureKind?: "cancelled" | "timeout" | "failed"): TeamMemberResult {
  return {
    name,
    role: "worker",
    objective: `obj-${name}`,
    conclusion: "done",
    steps: 3,
    ok,
    failureKind,
    filesTouched: files,
  } as TeamMemberResult;
}

function result(members: TeamMemberResult[], conflicts: TeamRunResult["conflicts"]): TeamRunResult {
  return { members, conflicts, summary: "s", mergeStrategy: "verbatim" } as TeamRunResult;
}

describe("buildTeamMergeReport", () => {
  it("attributes the write surface per file and flags contested files", () => {
    const r = buildTeamMergeReport(result(
      [member("a", ["x.ts", "y.ts"]), member("b", ["y.ts", "z.ts"])],
      [{ file: "y.ts", members: ["a", "b"] }],
    ));
    expect(r.files).toEqual([
      { file: "x.ts", members: ["a"], contested: false },
      { file: "y.ts", members: ["a", "b"], contested: true },
      { file: "z.ts", members: ["b"], contested: false },
    ]);
  });

  it("semanticizes conflict reasons instead of listing files bare", () => {
    const markers = buildTeamMergeReport(result(
      [member("a", ["f"]), member("b", ["f"])],
      [{ file: "f", members: ["a", "b"], resolution: "conflict-markers" }],
    ));
    expect(markers.conflictReasons[0]!.reason).toContain("does not build until resolved");
    const lastWriter = buildTeamMergeReport(result(
      [member("a", ["f"]), member("b", ["f"])],
      [{ file: "f", members: ["a", "b"] }],
    ));
    expect(lastWriter.conflictReasons[0]!.reason).toContain("last writer won silently");
  });

  it("failed members surface as residual risk — scope absent, not empty", () => {
    const r = buildTeamMergeReport(result(
      [member("a", ["x.ts"]), member("b", [], false, "timeout")],
      [],
    ));
    expect(r.residualRisks.some((risk) => risk.includes("b: timeout") && risk.includes("absent from the merge"))).toBe(true);
  });

  it("unresolved markers and silent last-writer losses are both residual risks", () => {
    const r = buildTeamMergeReport(result(
      [member("a", ["m.ts", "l.ts"]), member("b", ["m.ts", "l.ts"])],
      [
        { file: "m.ts", members: ["a", "b"], resolution: "conflict-markers" },
        { file: "l.ts", members: ["a", "b"] },
      ],
    ));
    expect(r.residualRisks.some((x) => x.includes("m.ts") && x.includes("conflict markers"))).toBe(true);
    expect(r.residualRisks.some((x) => x.includes("l.ts") && x.includes("silently gone"))).toBe(true);
  });

  it("a clean merge carries no residual risks", () => {
    const r = buildTeamMergeReport(result(
      [member("a", ["x.ts"]), member("b", ["z.ts"])],
      [],
    ));
    expect(r.residualRisks).toEqual([]);
  });
});

describe("renderMergeReport", () => {
  it("renders write surface, conflict reasons, and risks in fixed order", () => {
    const r = buildTeamMergeReport(result(
      [member("a", ["x.ts"]), member("b", ["x.ts"], false, "failed")],
      [{ file: "x.ts", members: ["a", "b"] }],
    ));
    const text = renderMergeReport(r);
    expect(text).toContain("Write surface:");
    expect(text).toContain("⚠ contested");
    expect(text).toContain("Conflict reasons:");
    expect(text).toContain("Residual risks:");
    expect(text.indexOf("Write surface:")).toBeLessThan(text.indexOf("Conflict reasons:"));
    expect(text.indexOf("Conflict reasons:")).toBeLessThan(text.indexOf("Residual risks:"));
  });
});
