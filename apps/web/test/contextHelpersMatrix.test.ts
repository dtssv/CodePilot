// Branch-matrix tests for the context-window gauge logic and pure app
// helpers — the shared numerator/severity logic the footer gauge and sidebar
// breakdown must agree on.

import { describe, it, expect } from "vitest";
import { effectiveContextTokens, contextFraction, contextSeverity, severityColor } from "../src/state/context.js";
import { scrollSignature, shortCwd, joinPath } from "../src/app/helpers.js";

type Report = Parameters<typeof effectiveContextTokens>[0];
function report(over: Partial<Report>): Report {
  return {
    totalTokens: 1000,
    window: 100_000,
    triggerThreshold: 92_000,
    ...over,
  } as Report;
}

describe("context gauge branch matrix", () => {
  it("provider-reported input wins over sent estimate, which wins over log total", () => {
    expect(effectiveContextTokens(report({ providerInputTokens: 5000, sentTokens: 3000 }))).toBe(5000);
    expect(effectiveContextTokens(report({ providerInputTokens: 0, sentTokens: 3000 }))).toBe(3000);
    expect(effectiveContextTokens(report({ providerInputTokens: 0, sentTokens: 0 }))).toBe(1000);
  });

  it("fraction clamps at 1 and zero-window yields 0", () => {
    expect(contextFraction(report({ providerInputTokens: 200_000 }))).toBe(1);
    expect(contextFraction(report({ window: 0 }))).toBe(0);
    expect(contextFraction(report({ providerInputTokens: 50_000 }))).toBeCloseTo(0.5);
  });

  it("severity bands: critical at trigger, warn within 85% of trigger, ok below", () => {
    expect(contextSeverity(report({ providerInputTokens: 92_000 }))).toBe("critical");
    expect(contextSeverity(report({ providerInputTokens: 80_000 }))).toBe("warn");
    expect(contextSeverity(report({ providerInputTokens: 50_000 }))).toBe("ok");
  });

  it("missing trigger falls back to 92% of the window", () => {
    expect(contextSeverity(report({ triggerThreshold: 0, providerInputTokens: 92_000 }))).toBe("critical");
    expect(contextSeverity(report({ triggerThreshold: 0, providerInputTokens: 91_000 }))).toBe("warn");
  });

  it("severity colours map to their CSS variables", () => {
    expect(severityColor("critical")).toBe("var(--color-remove)");
    expect(severityColor("warn")).toContain("warn");
    expect(severityColor("ok")).toBe("var(--color-ink-dim)");
  });
});

describe("app helpers pure matrix", () => {
  it("scrollSignature keys on row count and tail state", () => {
    const rows = [{ kind: "message", msg: { text: "hello" } }] as never[];
    expect(scrollSignature(rows)).toBe("1:5:0:0");
    const streaming = [{ kind: "message", msg: { text: "hello", reasoning: "why", streaming: true } }] as never[];
    expect(scrollSignature(streaming)).toBe("1:5:3:1");
    const tools = [{ kind: "tool", tool: { status: "running" } }] as never[];
    expect(scrollSignature(tools)).toBe("1:running:0:0");
    const liveTool = [{ kind: "tool", tool: { status: "running", liveOutput: { tail: "abc" } } }] as never[];
    expect(scrollSignature(liveTool)).toBe("1:running:0:3");
  });

  it("shortCwd keeps the last two segments across separators", () => {
    expect(shortCwd("/home/user/project")).toBe("user/project");
    expect(shortCwd("C:\\work\\repo")).toBe("work/repo");
    expect(shortCwd("repo")).toBe("repo");
  });

  it("joinPath passes absolute paths through and joins relative ones", () => {
    expect(joinPath("/base", "/abs/path")).toBe("/abs/path");
    expect(joinPath("/base", "C:\\win\\abs")).toBe("C:\\win\\abs");
    expect(joinPath("/base/", "rel/file")).toBe("/base/rel/file");
  });
});
