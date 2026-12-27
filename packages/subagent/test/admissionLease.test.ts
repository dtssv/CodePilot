import { describe, expect, it } from "vitest";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { SubagentAdmission, resolveSubagentPermissions } from "../src/subagentAdmission.js";
import { createTreeCostLedger } from "../src/subagentCostLedger.js";

describe("unified sub-agent admission", () => {
  it("task, team, code_mode, and detached share one total cap", () => {
    const admission = new SubagentAdmission({
      maxTotal: 3,
      maxThreads: 6,
      maxDepth: 3,
    });
    expect(admission.admit({ via: "task", count: 1, depth: 0, atomic: true }).ok).toBe(true);
    expect(admission.admit({ via: "code_mode", count: 1, depth: 0, atomic: true }).ok).toBe(true);
    expect(admission.admit({ via: "detached", count: 1, depth: 0, atomic: true }).ok).toBe(true);
    const team = admission.admit({
      via: "team",
      count: 2,
      depth: 0,
      atomic: true,
    });
    expect(team.ok).toBe(false);
    expect(admission.spawnedCount).toBe(3);
  });

  it("refuses a team roster that would exceed the remaining cap", () => {
    const admission = new SubagentAdmission({ maxTotal: 2 });
    expect(admission.admit({ via: "task", count: 1, depth: 0, atomic: true }).ok).toBe(true);
    const team = admission.admit({
      via: "team",
      count: 2,
      depth: 0,
      atomic: true,
    });
    expect(team.ok).toBe(false);
    expect(admission.spawnedCount).toBe(1);
  });

  it("trims a non-atomic fan-out to the remaining cap", () => {
    const admission = new SubagentAdmission({ maxTotal: 2 });
    const fan = admission.admit({
      via: "task",
      count: 5,
      depth: 0,
      atomic: false,
    });
    expect(fan.ok).toBe(true);
    if (fan.ok) expect(fan.lease.granted).toBe(2);
  });

  it("refuses spawn after the parent cancels", () => {
    const admission = new SubagentAdmission({ maxTotal: 10 });
    const first = admission.admit({
      via: "task",
      count: 1,
      depth: 0,
      atomic: true,
    });
    expect(first.ok).toBe(true);
    admission.cancelAll();
    if (first.ok) expect(first.lease.signal.aborted).toBe(true);
    expect(admission.admit({ via: "detached", count: 1, depth: 0, atomic: true }).ok).toBe(false);
  });

  it("refuses spawn after the tree cost ceiling is exhausted", () => {
    const tree = createTreeCostLedger(1);
    tree.track(1);
    const admission = new SubagentAdmission({ treeCostLedger: tree });
    expect(admission.admit({ via: "code_mode", count: 1, depth: 0, atomic: true }).ok).toBe(false);
  });

  it("independent children still carry the parent's deny and ask rules", () => {
    const parent = new PermissionEngine({
      permissionMode: "yolo",
      permissions: { deny: ["bash(rm *)"], ask: ["write_file"] },
    });
    const child = resolveSubagentPermissions({
      parent,
      policy: "independent",
      customPermissionMode: "auto-edit",
    });
    expect(child.rules().deny).toContain("bash(rm *)");
    expect(child.rules().ask).toContain("write_file");
  });
});
