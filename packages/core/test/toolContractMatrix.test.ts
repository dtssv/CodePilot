// Tool contract matrix: every built-in tool's concurrency posture and output
// contract, verified against the REAL registry assembly — not a restated copy.
// The matrix is the machine-checkable form of the per-tool concurrency audit:
// control-mutating read-tier tools must carry an explicit exclusive override;
// everything else resolves by its permission tier.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerBuiltinsForTest } from "./builtinHostHarness.js";
import { parallelSafeFromTools } from "@codepilot/agentloop/toolScheduler.js";
import { validateToolOutput } from "@codepilot/toolkernel/types.js";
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
    hasOverride: typeof t.concurrencySafe === "function",
    hasOutputSchema: !!t.outputSchema,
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
    const mustBeExclusive = [
      "start_new_task",
      "goal",
      "suggest_mode",
      "ask_user_question",
      "plan",
      "bash_output",
    ];
    const rows = matrix();
    for (const name of mustBeExclusive) {
      const row = rows.find((r) => r.name === name);
      expect(row, `${name} registered`).toBeDefined();
      expect(row!.hasOverride, `${name} carries an explicit concurrencySafe override`).toBe(true);
    }
  });

  it("structured-output tools validate their channel with outputSchema", () => {
    const rows = matrix();
    const withSchema = rows.filter((r) => r.hasOutputSchema).map((r) => r.name).sort();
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

describe("scheduler consumption of concurrencySafe", () => {
  it("override false wins over the parallel read-tier default", () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-toolmatrix-"));
    const { registry } = registerBuiltinsForTest({}, cwd);
    const isSafe = parallelSafeFromTools((name) => registry.get(name) as never);
    // bash_output is read-tier (parallel by default) but its override must
    // force exclusivity in the scheduler predicate.
    expect(isSafe({ name: "bash_output", input: { job_id: "j1" } } as never)).toBe(false);
    expect(isSafe({ name: "plan", input: { action: "update" } } as never)).toBe(false);
    // A pure read without an override still parallelizes by tier.
    expect(isSafe({ name: "read_file", input: { path: "x" } } as never)).toBe(true);
  });

  it("bash keeps its input-dependent override both ways", () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-toolmatrix-"));
    const { registry } = registerBuiltinsForTest({}, cwd);
    const isSafe = parallelSafeFromTools((name) => registry.get(name) as never);
    expect(isSafe({ name: "bash", input: { command: "ls -la" } } as never)).toBe(true);
    expect(isSafe({ name: "bash", input: { command: "rm -rf x" } } as never)).toBe(false);
  });

  it("a throwing override fails closed to exclusive", () => {
    const isSafe = parallelSafeFromTools(() => ({
      concurrencySafe: () => { throw new Error("broken"); },
      permission: "read",
    }) as never);
    expect(isSafe({ name: "x", input: {} } as never)).toBe(false);
  });
});

describe("outputSchema enforcement", () => {
  it("a schema violation surfaces as a tool error, not silent corruption", () => {
    const tool = { name: "demo", outputSchema: z.object({ path: z.string() }) };
    const bad = validateToolOutput(tool, { content: "ok", structuredContent: { path: 42 } });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("outputSchema");
    const good = validateToolOutput(tool, { content: "ok", structuredContent: { path: "x" } });
    expect(good.isError).toBeUndefined();
  });
});
