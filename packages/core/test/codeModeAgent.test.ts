// code_mode agent() orchestration: sub-agent spawning from inside scripts —
// value passing, schema parsing, retries, option validation, depth tracking,
// and the subprocess IPC path end to end.

import { describe, it, expect } from "vitest";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import type { SubagentRunner, SubagentRunSpec } from "@codepilot/subagent/task.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string, runtime: "vm" | "subprocess"): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox(
      { mode: "workspace-write", fallback: "allow-unsandboxed" },
      cwd,
    ),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    config: { codeMode: { runtime } },
  } as ToolContext;
}

function runnerWith(impl: (spec: SubagentRunSpec) => { conclusion: string; ok: boolean }): {
  runner: SubagentRunner;
  calls: SubagentRunSpec[];
} {
  const calls: SubagentRunSpec[] = [];
  const runner: SubagentRunner = {
    run: async (spec) => {
      calls.push(spec);
      const r = impl(spec);
      return { conclusion: r.conclusion, steps: 1, ok: r.ok };
    },
  };
  return { runner, calls };
}

function makeTool(runner: SubagentRunner | undefined) {
  return makeCodeModeTool(undefined, { getRunner: () => runner });
}

for (const runtime of ["vm", "subprocess"] as const) {
  describe(`agent() orchestration (${runtime} runtime)`, () => {
    it("spawns a sub-agent and resolves with its text conclusion", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith(() => ({ conclusion: "auth uses jwt in src/auth", ok: true }));
        const tool = makeTool(runner);
        const r = await tool.execute(
          { code: 'const out = await agent("summarize auth"); return out;' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("auth uses jwt in src/auth");
        expect(calls).toHaveLength(1);
        expect(calls[0]!.objective).toBe("summarize auth");
        expect(calls[0]!.depth).toBe(1);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("parses fenced JSON when a schema is given", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith(() => ({
          conclusion: '```json\n{"fixed": true, "count": 3}\n```',
          ok: true,
        }));
        const tool = makeTool(runner);
        const r = await tool.execute(
          {
            code:
              'const v = await agent("fix it", { schema: { type: "object" } }); return v.count * 2;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("6");
        expect(calls[0]!.outputSchema).toEqual({ type: "object" });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("retries failed runs up to the cap and then succeeds", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        let n = 0;
        const { runner, calls } = runnerWith(() => {
          n += 1;
          return n < 3
            ? { conclusion: "", ok: false }
            : { conclusion: "third time lucky", ok: true };
        });
        const tool = makeTool(runner);
        const r = await tool.execute(
          { code: 'return await agent("flaky work", { retries: 3 });' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("third time lucky");
        expect(calls).toHaveLength(3);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("exhausting retries throws inside the script", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner } = runnerWith(() => ({ conclusion: "", ok: false }));
        const tool = makeTool(runner);
        const r = await tool.execute(
          { code: 'return await agent("doomed", { retries: 1 });' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBe(true);
        expect(r.content).toContain("without a usable result");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("rejects unknown options loudly rather than ignoring them", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner } = runnerWith(() => ({ conclusion: "x", ok: true }));
        const tool = makeTool(runner);
        const r = await tool.execute(
          { code: 'return await agent("work", { label: "nope" });' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBe(true);
        expect(r.content).toContain('unsupported option "label"');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("parallel fan-out awaits independent agents", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith((spec) => ({
          conclusion: `done:${spec.objective}`,
          ok: true,
        }));
        const tool = makeTool(runner);
        const r = await tool.execute(
          {
            code:
              'const rs = await Promise.all([agent("a"), agent("b"), agent("c")]); return rs.join("|");',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("done:a|done:b|done:c");
        expect(calls).toHaveLength(3);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("agent() run is refused at max delegation depth — runner never called", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith(() => ({ conclusion: "should never happen", ok: true }));
        const tool = makeTool(runner);
        const ctx = { ...makeCtx(cwd, runtime), subagentDepth: 3 };
        const r = await tool.execute(
          { code: 'try { await agent("x"); return "spawned"; } catch (e) { return "refused"; }' },
          ctx,
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("refused");
        expect(calls).toHaveLength(0);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("agents.start() is refused at max delegation depth — runner never called", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith(() => ({ conclusion: "should never happen", ok: true }));
        const tool = makeTool(runner);
        const ctx = { ...makeCtx(cwd, runtime), subagentDepth: 3 };
        const r = await tool.execute(
          { code: 'try { await agents.start({}); return "spawned"; } catch (e) { return "refused"; }' },
          ctx,
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("refused");
        expect(calls).toHaveLength(0);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("depth 2 (below max) still delegates — guard is not a blanket ban", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
      try {
        const { runner, calls } = runnerWith(() => ({ conclusion: "deep ok", ok: true }));
        const tool = makeTool(runner);
        const ctx = { ...makeCtx(cwd, runtime), subagentDepth: 2 };
        const r = await tool.execute(
          { code: 'const out = await agent("deep"); return out;' },
          ctx,
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("deep ok");
        expect(calls).toHaveLength(1);
        expect(calls[0]!.depth).toBe(3);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);
  });
}

describe("agent() sandbox presence", () => {
  it("the global simply does not exist when no runner is wired", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "cm-agent-"));
    try {
      const tool = makeTool(undefined);
      const r = await tool.execute(
        { code: 'return typeof agent === "undefined" ? "absent" : "present";' },
        makeCtx(cwd, "vm"),
      );
      expect(r.isError).toBeFalsy();
      expect(r.content).toContain("absent");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30000);
});
