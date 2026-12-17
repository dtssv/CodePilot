// code_mode llm() primitive: bare model calls from inside scripts — text
// accumulation, model override routing, validation, both runtimes.

import { describe, it, expect } from "vitest";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function fakeProvider(chunks: string[], seen?: { models: string[] }): ChatProvider {
  return {
    id: "fake",
    stream: async function* (opts: { model: string }) {
      seen?.models.push(opts.model);
      for (const c of chunks) {
        yield { kind: "text_delta" as const, messageId: "m1", text: c };
      }
    },
  } as unknown as ChatProvider;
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
    config: { model: "test-model", codeMode: { runtime } },
  } as unknown as ToolContext;
}

for (const runtime of ["vm", "subprocess"] as const) {
  describe(`llm() primitive (${runtime} runtime)`, () => {
    it("accumulates streamed text into one resolved string", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-"));
      try {
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: () => fakeProvider(["the answer", " is 42"]),
        });
        const r = await tool.execute(
          { code: 'return await llm("what is the answer?");' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("the answer is 42");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("a model override reaches the provider factory", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-"));
      try {
        const seen: string[] = [];
        const overrides: Array<string | undefined> = [];
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: (override) => {
            overrides.push(override);
            return fakeProvider(["ok"], { models: seen });
          },
        });
        const r = await tool.execute(
          { code: 'return await llm("hi", { model: "big-model" });' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(overrides).toEqual(["big-model"]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("rejects unknown options loudly", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-"));
      try {
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: () => fakeProvider(["x"]),
        });
        const r = await tool.execute(
          { code: 'return await llm("hi", { temperature: 0.5 });' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBe(true);
        expect(r.content).toContain('unsupported option "temperature"');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("empty model output throws inside the script", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-"));
      try {
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: () => fakeProvider([]),
        });
        const r = await tool.execute(
          { code: 'return await llm("say nothing");' },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBe(true);
        expect(r.content).toContain("no text");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("scripts compose llm judgments mid-flow", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-"));
      try {
        let n = 0;
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: () => fakeProvider([++n % 2 === 1 ? "yes" : "no"]),
        });
        const r = await tool.execute(
          {
            code:
              'const a = await llm("q1"); const b = await llm("q2"); return a + "/" + b;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("yes/no");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);
  });
}
