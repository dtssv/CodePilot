// code_mode llm() primitive: bare model calls from inside scripts — text
// accumulation, model override routing, validation, both runtimes.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { makeCodeModeTool } from "../src/codeMode.js";
import { SubagentAdmission } from "../src/subagentAdmission.js";
import { createTreeCostLedger } from "../src/subagentCostLedger.js";
import { describe, expect, it, vi } from "vitest";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function fakeProvider(chunks: string[], seen?: { models: string[] }, usage?: UsageInfo): ChatProvider {
  return {
    id: "fake",
    stream: async function* (opts: { model: string }) {
      seen?.models.push(opts.model);
      for (const c of chunks) {
        yield { kind: "text_delta" as const, messageId: "m1", text: c };
      }
      if (usage) yield { kind: "usage" as const, usage };
    },
  } as unknown as ChatProvider;
}

function makeCtx(cwd: string, runtime: "vm" | "subprocess", events?: Event[]): ToolContext {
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
    ...(events ? { emitEvent: (e: Event) => void events.push(e) } : {}),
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
        const r = await tool.execute({ code: 'return await llm("what is the answer?");' }, makeCtx(cwd, runtime));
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
        const r = await tool.execute({ code: 'return await llm("hi", { model: "big-model" });' }, makeCtx(cwd, runtime));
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
        const r = await tool.execute({ code: 'return await llm("hi", { temperature: 0.5 });' }, makeCtx(cwd, runtime));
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
        const r = await tool.execute({ code: 'return await llm("say nothing");' }, makeCtx(cwd, runtime));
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
            code: 'const a = await llm("q1"); const b = await llm("q2"); return a + "/" + b;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("yes/no");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("accounts provider usage into the usage event and host sink, estimating cost when absent", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-usage-"));
      try {
        const events: Event[] = [];
        const onLlmUsage = vi.fn();
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: () => fakeProvider(["ok"], undefined, { input: 1_000_000, output: 0 }),
          onLlmUsage,
        });
        const r = await tool.execute({ code: 'return await llm("hi", { model: "claude-opus-5.5" });' }, makeCtx(cwd, runtime, events));
        expect(r.isError).toBeFalsy();
        const usageEvent = events.find((e): e is Extract<Event, { type: "usage" }> => e.type === "usage");
        expect(usageEvent).toBeDefined();
        expect(usageEvent?.model).toBe("claude-opus-5.5");
        expect(usageEvent?.rollup).toBe(true);
        expect(usageEvent?.usage).toMatchObject({ input: 1_000_000, output: 0 });
        expect(usageEvent?.usage.costUSD).toBeCloseTo(4, 6);
        expect(onLlmUsage).toHaveBeenCalledTimes(1);
        const info = onLlmUsage.mock.calls[0]?.[0] as { model: string; usage: UsageInfo };
        expect(info.model).toBe("claude-opus-5.5");
        expect(info.usage.costUSD).toBeCloseTo(4, 6);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("feeds reported costUSD into the shared tree ledger and refuses once exhausted", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-quota-"));
      try {
        const ledger = createTreeCostLedger(0.01);
        const admission = new SubagentAdmission({ treeCostLedger: ledger });
        const provider = vi.fn(() => fakeProvider(["ok"], undefined, { input: 1, output: 1, costUSD: 0.02 }));
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: provider,
          getAdmission: () => admission,
        });
        const first = await tool.execute({ code: 'return await llm("hi");' }, makeCtx(cwd, runtime));
        expect(first.isError).toBe(true);
        expect(first.content).toMatch(/exhausted its \$0\.01/);
        expect(ledger.usd).toBeCloseTo(0.02, 6);
        expect(ledger.exceeded).toBe(true);
        // A second call is refused before issuing another provider request.
        const second = await tool.execute({ code: 'return await llm("again");' }, makeCtx(cwd, runtime));
        expect(second.isError).toBe(true);
        expect(second.content).toMatch(/Refused: the delegation tree already exhausted/);
        expect(provider).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("honours a host quota refusal gate before calling the provider", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "cm-llm-gate-"));
      try {
        const provider = vi.fn(() => fakeProvider(["ok"]));
        const tool = makeCodeModeTool(undefined, {
          buildLlmProvider: provider,
          llmQuotaRefusal: () => "Refused: session cost ceiling reached",
        });
        const r = await tool.execute({ code: 'return await llm("hi");' }, makeCtx(cwd, runtime));
        expect(r.isError).toBe(true);
        expect(r.content).toContain("Refused: session cost ceiling reached");
        expect(provider).not.toHaveBeenCalled();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);
  });
}
