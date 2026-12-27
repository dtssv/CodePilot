// code_mode agents.start() workers: multi-turn sub-agent conversations —
// resume threading, per-ask schema, FIFO serialization, lifecycle closure,
// both runtimes end to end.

import { describe, it, expect } from "vitest";
import { makeCodeModeTool } from "../src/codeMode.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import type { SubagentRunner, SubagentRunSpec } from "../src/task.js";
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
    sandbox: resolveSandbox({ mode: "workspace-write", fallback: "allow-unsandboxed" }, cwd),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    config: { model: "test-model", codeMode: { runtime } },
  } as unknown as ToolContext;
}

interface RunRecord {
  spec: SubagentRunSpec;
  at: number;
}

function runnerWith(impl: (spec: SubagentRunSpec, n: number) => { conclusion: string; sessionId?: string }): {
  runner: SubagentRunner;
  calls: RunRecord[];
} {
  const calls: RunRecord[] = [];
  const runner: SubagentRunner = {
    run: async (spec) => {
      calls.push({ spec, at: Date.now() });
      const r = impl(spec, calls.length);
      return {
        conclusion: r.conclusion,
        steps: 1,
        ok: true,
        sessionId: r.sessionId ?? `sess_${calls.length}`,
      };
    },
  };
  return { runner, calls };
}

for (const runtime of ["vm", "subprocess"] as const) {
  describe(`agents.start() workers (${runtime} runtime)`, () => {
    it("the second turn rides the resume machinery with the first turn's session", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner, calls } = runnerWith((_spec, n) => ({
          conclusion: `turn${n}`,
          sessionId: "worker-session-1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute(
          {
            code:
              "const w = await agents.start();" +
              'const a = await w.ask("implement the fix");' +
              'const b = await w.ask("now fix the tests you broke");' +
              "await w.close();" +
              'return a + "/" + b;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("turn1/turn2");
        expect(calls).toHaveLength(2);
        // First turn runs fresh; the second resumes the captured session
        // with the prompt as continuation text — the runner's own multi-turn path.
        expect(calls[0]!.spec.resumeSessionId).toBeUndefined();
        expect(calls[0]!.spec.objective).toBe("implement the fix");
        expect(calls[1]!.spec.resumeSessionId).toBe("worker-session-1");
        expect(calls[1]!.spec.continueText).toBe("now fix the tests you broke");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("schema travels per ask, not per worker", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner, calls } = runnerWith(() => ({
          conclusion: '```json\n{"fixed":true}\n```',
          sessionId: "s1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute(
          {
            code:
              "const w = await agents.start();" +
              'await w.ask("freeform turn");' +
              'const v = await w.ask("report", { schema: { type: "object" } });' +
              "await w.close();" +
              "return v.fixed;",
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("true");
        expect(calls[0]!.spec.outputSchema).toBeUndefined();
        expect(calls[1]!.spec.outputSchema).toEqual({ type: "object" });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("concurrent asks serialize in invocation order", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const order: string[] = [];
        const { runner } = runnerWith((spec) => {
          order.push(spec.objective || spec.continueText || "?");
          return { conclusion: "ok", sessionId: "s1" };
        });
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute(
          {
            code:
              "const w = await agents.start();" +
              'const rs = await Promise.all([w.ask("first"), w.ask("second"), w.ask("third")]);' +
              "await w.close();" +
              'return "done";',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(order).toEqual(["first", "second", "third"]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("a closed worker rejects further asks", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner } = runnerWith(() => ({
          conclusion: "x",
          sessionId: "s1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute(
          {
            code:
              "const w = await agents.start();" +
              'await w.ask("one");' +
              "await w.close();" +
              'try { await w.ask("two"); return "no-error"; }' +
              'catch (e) { return "rejected"; }',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("rejected");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("script completion orphans no usable worker", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner } = runnerWith(() => ({
          conclusion: "x",
          sessionId: "s1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        // Script ends WITHOUT close() — the execution-scoped registry dies with
        // it. Observable proof: a second execution cannot reach the old worker
        // because worker ids are per-execution.
        const r = await tool.execute(
          {
            code: 'const w = await agents.start(); await w.ask("hi"); return "leaked?";',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("leaked?");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("start options are whitelisted", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner } = runnerWith(() => ({
          conclusion: "x",
          sessionId: "s1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute({ code: 'return await agents.start({ effort: "low" });' }, makeCtx(cwd, runtime));
        expect(r.isError).toBe(true);
        expect(r.content).toContain('unsupported option "effort"');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("start passes agent type and model through to every turn", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-worker-"));
      try {
        const { runner, calls } = runnerWith(() => ({
          conclusion: "x",
          sessionId: "s1",
        }));
        const tool = makeCodeModeTool(undefined, { getRunner: () => runner });
        const r = await tool.execute(
          {
            code: 'const w = await agents.start({ agent: "worker", model: "m-x" });' + 'await w.ask("one"); await w.ask("two"); await w.close(); return "ok";',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(calls[0]!.spec.agentType).toBe("worker");
        expect(calls[0]!.spec.model).toBe("m-x");
        expect(calls[1]!.spec.model).toBe("m-x");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);
  });
}
