import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { describe, expect, it } from "vitest";
import { setupSubagentIsolation } from "@codepilot/subagent/subagentIsolation.js";

describe("setupSubagentIsolation", () => {
  it("re-anchors sandbox and delivery roots for a shared team worktree", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-iso-parent-"));
    const shared = mkdtempSync(join(tmpdir(), "cp-iso-shared-"));
    const baseSandbox = resolveSandbox({ mode: "off" }, cwd);
    const result = await setupSubagentIsolation({
      isolation: undefined,
      sharedWorktreePath: shared,
      isResume: false,
      store: null,
      ownerId: "owner",
      cwd,
      label: "team",
      hooks: undefined,
      resolveBaseSandbox: () => baseSandbox,
      parentDeliveryRoots: () => [],
    });
    expect(result.effectiveCwd).toBe(shared);
    expect(result.isolationNote).toContain("shared team worktree");
    expect(result.worktreeDeliveryRoots?.[0]).toBe(shared);
    expect(result.worktreeSandbox?.writableRoots).toContain(shared);
    expect(result.worktreeHandle).toBeNull();
  });

  it("leaves the parent cwd unchanged when no isolation is requested", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-iso-parent-"));
    const baseSandbox = resolveSandbox({ mode: "off" }, cwd);
    const result = await setupSubagentIsolation({
      isolation: undefined,
      sharedWorktreePath: undefined,
      isResume: false,
      store: null,
      ownerId: "owner",
      cwd,
      label: "plain",
      hooks: undefined,
      resolveBaseSandbox: () => baseSandbox,
      parentDeliveryRoots: () => [],
    });
    expect(result.effectiveCwd).toBe(cwd);
    expect(result.isolationFellBack).toBe(false);
    expect(result.isolationNote).toBe("");
  });
});
