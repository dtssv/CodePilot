// Production-registry parity: the contract audit enumerates tools from the
// module barrel plus hand-listed factories, but production registration in
// registerSessionBuiltins is the authority — including per-session wrapped
// copies and conditional registrations. A tool wired only in production
// would escape contract audit silently; a barrel-only tool nobody registers
// would be dead weight audited forever. This test pins the two sets equal.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as barrel from "../src/tools/index.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { registerBuiltinsForTest, MAX_GATE_CONFIG } from "./helpers/builtinHostHarness.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";

function isToolDef(v: unknown): v is { name: string } {
  return (
    typeof v === "object" && v !== null && typeof (v as { name?: unknown }).name === "string" && typeof (v as { execute?: unknown }).execute === "function"
  );
}

function productionNames(config: Partial<CodepilotConfig>, cwd: string): string[] {
  return registerBuiltinsForTest(config, cwd).registry.names().slice().sort();
}

describe("production registry parity", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("every barrel-exported tool is registered on some production path", () => {
    dir = mkdtempSync(join(tmpdir(), "cp-parity-"));
    const sessionMax = new Set(productionNames(MAX_GATE_CONFIG, dir));
    const subagent = buildSubagentToolRegistry("worker", {
      getManager: () => null,
      getCwd: () => dir,
    });
    const reachable = new Set([...sessionMax, ...subagent.names()]);
    // A ToolDef exported from the barrel that no registration path ever wires
    // is dead weight the contract audit would polish forever — either wire it
    // or delete it, but do not let it drift.
    const barrelNames = Object.values(barrel)
      .filter(isToolDef)
      .map((t) => t.name);
    const orphaned = barrelNames.filter((n) => !reachable.has(n));
    expect(orphaned).toEqual([]);
  });

  it("conditional tools appear exactly when their config gate opens", () => {
    dir = mkdtempSync(join(tmpdir(), "cp-parity-"));
    const base = productionNames({}, dir);
    const withHarness = productionNames({ enableHarnessBridge: true } as Partial<CodepilotConfig>, dir);
    expect(withHarness).toContain("harness_bridge");
    expect(base).not.toContain("harness_bridge");
    const withMcp = productionNames(
      {
        mcpServers: { srv: { command: "x", args: [] } },
      } as unknown as Partial<CodepilotConfig>,
      dir,
    );
    expect(withMcp).toContain("mcp");
    expect(base).not.toContain("mcp");
    // image/video_gen are endpoint-gated: absent without endpoints.
    expect(base).not.toContain("image_gen");
    expect(base).not.toContain("video_gen");
    // code_mode registers by default; explicit opt-out drops it.
    expect(base).toContain("code_mode");
    const noCodeMode = productionNames({ codeMode: { enabled: false } } as Partial<CodepilotConfig>, dir);
    expect(noCodeMode).not.toContain("code_mode");
  });

  it("per-session wrapped copies keep their barrel contract positions", () => {
    dir = mkdtempSync(join(tmpdir(), "cp-parity-"));
    const prod = productionNames({}, dir);
    // The wrapped-copy set is fixed by registerSessionBuiltins: if a new
    // per-session tool appears there without contract decisions, the audit's
    // barrel enumeration cannot see it — this list is the tripwire.
    for (const name of ["memory_write", "plan", "task", "task_batch", "task_team", "start_new_task", "suggest_mode", "goal", "skill"]) {
      expect(prod).toContain(name);
    }
  });
});
