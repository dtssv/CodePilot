// Tool contract matrix: every built-in tool's concurrency posture and output
// contract, verified against the REAL registry assembly — not a restated copy.
// The matrix is the machine-checkable form of the per-tool concurrency audit:
// control-mutating read-tier tools must carry an explicit exclusive override;
// everything else resolves by its permission tier.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerBuiltinsForTest } from "./helpers/builtinHostHarness.js";
import { parallelSafeFromTools, sideEffectsFromTools } from "@codepilot/agentloop/toolScheduler.js";
import { validateToolOutput } from "@codepilot/kernel/types.js";
import { z } from "zod";

let cwd: string;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

function matrix() {
  cwd = mkdtempSync(join(tmpdir(), "cp-toolmatrix-"));
  const { tools } = registerBuiltinsForTest({}, cwd);
  return tools.map((t) => ({
    name: t.name,
    permission: t.permission,
    hasOverride: typeof t.mayOverlap === "function" || typeof t.hasSideEffects === "function",
    hasOutputSchema: !!t.outputSchema,
    hasTimeout: t.timeoutMs !== undefined,
    replay: t.replay,
  }));
}

describe("tool contract matrix", () => {
  it("every built-in tool declares a valid permission tier", () => {
    for (const row of matrix()) {
      expect(["read", "write", "execute", "network"]).toContain(row.permission);
    }
  });

  it("control-mutating read-tier tools are explicitly exclusive", () => {
    // The audit set: each mutates session control state, user-interaction
    // ordering, or a shared consumption cursor despite its read tier.
    const mustBeExclusive = ["start_new_task", "goal", "suggest_mode", "ask_user_question", "plan", "bash_output"];
    const rows = matrix();
    for (const name of mustBeExclusive) {
      const row = rows.find((r) => r.name === name);
      expect(row, `${name} registered`).toBeDefined();
      expect(row!.hasOverride, `${name} carries an explicit schedule override`).toBe(true);
    }
  });

  it("structured-output tools validate their channel with outputSchema", () => {
    const rows = matrix();
    const withSchema = rows
      .filter((r) => r.hasOutputSchema)
      .map((r) => r.name)
      .sort();
    // The write-tier file tools contract their mutation summaries; the
    // read-tier paginated tools contract their result sets. A regression that
    // drops a schema fails this snapshot.
    expect(withSchema).toMatchSnapshot();
  });

  it("concurrency posture snapshot — the audit artifact", () => {
    const rows = matrix()
      .map((r) => `${r.permission}:${r.hasOverride ? "override" : "tier"}:${r.name}`)
      .sort();
    expect(rows).toMatchSnapshot();
  });
});

describe("timeout and replay contracts", () => {
  it("every network/execute-tier tool declares a wall-clock timeout", () => {
    // Undeclared means unbounded: a hung network or execute call would pin a
    // scheduler slot forever. The declaration may be a constant or an
    // input-dependent function — either proves the author bounded the call.
    const missing = matrix()
      .filter((r) => (r.permission === "network" || r.permission === "execute") && !r.hasTimeout)
      .map((r) => r.name)
      .sort();
    expect(missing).toEqual([]);
  });

  it("mutation-tier tools carry an output schema and an explicit replay posture", () => {
    const rows = matrix().filter((r) => r.permission === "write" || r.permission === "execute");
    const noSchema = rows
      .filter((r) => !r.hasOutputSchema)
      .map((r) => r.name)
      .sort();
    const noReplay = rows
      .filter((r) => r.replay === undefined)
      .map((r) => r.name)
      .sort();
    expect(noSchema).toEqual([]);
    expect(noReplay).toEqual([]);
  });

  it("contract coverage counts only go up", () => {
    const rows = matrix();
    // Baselines measured when the dimension was introduced; lowering means a
    // tool dropped its contract (or a contracted tool was removed without
    // updating the baseline deliberately).
    const timeoutCount = rows.filter((r) => r.hasTimeout).length;
    const schemaCount = rows.filter((r) => r.hasOutputSchema).length;
    expect(timeoutCount).toBeGreaterThanOrEqual(7);
    expect(schemaCount).toBeGreaterThanOrEqual(21);
  });
});

describe("scheduler consumption of schedule predicates", () => {
  it("override false wins over the parallel read-tier default", () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-toolmatrix-"));
    const { registry } = registerBuiltinsForTest({}, cwd);
    const isSafe = parallelSafeFromTools((name) => registry.get(name) as never);
    expect(isSafe({ name: "bash_output", input: { job_id: "j1" } } as never)).toBe(false);
    expect(isSafe({ name: "plan", input: { action: "update" } } as never)).toBe(false);
    expect(isSafe({ name: "read_file", input: { path: "x" } } as never)).toBe(true);
  });

  it("only proven read-only bash overlaps and has no side effects", () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-toolmatrix-"));
    const { registry } = registerBuiltinsForTest({}, cwd);
    const lookup = (name: string) => registry.get(name) as never;
    const isSafe = parallelSafeFromTools(lookup);
    const effects = sideEffectsFromTools(lookup);
    expect(isSafe({ name: "bash", input: { command: "ls -la" } } as never)).toBe(true);
    expect(effects({ name: "bash", input: { command: "ls -la" } } as never)).toBe(false);
    expect(isSafe({ name: "bash", input: { command: "rm -rf x" } } as never)).toBe(false);
    expect(effects({ name: "bash", input: { command: "rm -rf x" } } as never)).toBe(true);
  });

  it("a throwing override fails closed to exclusive", () => {
    const isSafe = parallelSafeFromTools(
      () =>
        ({
          mayOverlap: () => {
            throw new Error("broken");
          },
          permission: "read",
        }) as never,
    );
    expect(isSafe({ name: "x", input: {} } as never)).toBe(false);
  });
});

describe("outputSchema enforcement", () => {
  it("a schema violation surfaces as a tool error, not silent corruption", () => {
    const tool = { name: "demo", outputSchema: z.object({ path: z.string() }) };
    const bad = validateToolOutput(tool, {
      content: "ok",
      structuredContent: { path: 42 },
    });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("outputSchema");
    const good = validateToolOutput(tool, {
      content: "ok",
      structuredContent: { path: "x" },
    });
    expect(good.isError).toBeUndefined();
  });
});
