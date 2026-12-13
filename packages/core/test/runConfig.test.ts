import { describe, expect, it } from "vitest";
import { resolveRunConfig } from "@codepilot/agentloop/agent-run/runConfig.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";

function deps(overrides: {
  config?: Record<string, unknown>;
  maxTurns?: number;
  convergenceCap?: number;
  agentMode?: "agent" | "plan" | "chat";
} = {}): AgentDeps {
  return {
    config: { model: "claude-sonnet-4-5", ...overrides.config },
    maxTurns: overrides.maxTurns,
    convergenceCap: overrides.convergenceCap,
    agentMode: overrides.agentMode,
  } as unknown as AgentDeps;
}

describe("resolveRunConfig", () => {
  it("treats unset and 0 maxTurns as unlimited", () => {
    expect(resolveRunConfig(deps()).maxTurns).toBe(Number.POSITIVE_INFINITY);
    expect(resolveRunConfig(deps({ maxTurns: 0 })).maxTurns).toBe(Number.POSITIVE_INFINITY);
    expect(resolveRunConfig(deps({ maxTurns: 25 })).maxTurns).toBe(25);
  });

  it("keeps the raw configured ceiling for diagnostics", () => {
    expect(resolveRunConfig(deps({ maxTurns: 25 })).configuredMax).toBe(25);
    expect(resolveRunConfig(deps()).configuredMax).toBeUndefined();
  });

  it("windDownAt is the lower of the two ceilings", () => {
    const r = resolveRunConfig(deps({ maxTurns: 10, convergenceCap: 4 }));
    expect(r.windDownAt).toBe(4);
    const r2 = resolveRunConfig(deps({ maxTurns: 3, convergenceCap: 8 }));
    expect(r2.windDownAt).toBe(3);
  });

  it("explicit convergence cap of 0 means unlimited, never locks tools on turn 0", () => {
    const r = resolveRunConfig(deps({ convergenceCap: 0 }));
    expect(r.convergenceCap).toBe(Number.POSITIVE_INFINITY);
    expect(r.windDownAt).toBe(Number.POSITIVE_INFINITY);
  });

  it("plan mode stalls sooner than agent mode", () => {
    expect(resolveRunConfig(deps({ agentMode: "plan" })).planStallTurns).toBe(3);
    expect(resolveRunConfig(deps({ agentMode: "agent" })).planStallTurns).toBe(4);
    expect(resolveRunConfig(deps()).planStallTurns).toBe(4);
  });

  it("hardBudget leaves headroom for system prompt and output", () => {
    const r = resolveRunConfig(deps({ config: { contextWindow: 100_000 } }));
    expect(r.contextWindow).toBe(100_000);
    expect(r.hardBudget).toBeGreaterThan(4_000);
    expect(r.hardBudget).toBeLessThan(100_000);
  });

  it("contextBudget is undefined unless explicitly configured positive", () => {
    expect(resolveRunConfig(deps()).contextBudget).toBeUndefined();
    expect(resolveRunConfig(deps({ config: { maxContextTokens: 0 } })).contextBudget).toBeUndefined();
    const r = resolveRunConfig(deps({ config: { maxContextTokens: 50_000 } }));
    expect(r.contextBudget).toBeDefined();
    expect(r.contextBudget!).toBeLessThanOrEqual(r.hardBudget);
    expect(r.contextBudget!).toBeGreaterThanOrEqual(8_000);
  });

  it("convergence config overlay beats built-in constants", () => {
    const r = resolveRunConfig(
      deps({ config: { convergence: { noProgressSoft: 9, hardSlack: 7 } } }),
    );
    expect(r.noProgressSoft).toBe(9);
    expect(r.hardSlack).toBe(7);
    expect(r.noProgressStrong).toBeGreaterThan(0);
  });

  it("uses the bound preparation for window metadata when it matches the adapter", () => {
    const adapter = {
      name: "stub",
      defaultModel: "prepared-model",
      smallModel: "prepared-model",
      async *stream() {},
    };
    const d = deps({ config: { model: "prepared-model" } });
    d.provider = adapter;
    d.providerCall = {
      purpose: "primary",
      adapter,
      model: "prepared-model",
      wireModel: "prepared-model",
      contextWindow: 64_000,
      defaults: { maxOutputTokens: 2_048 },
      headers: {},
    };
    const r = resolveRunConfig(d);
    expect(r.contextWindow).toBe(64_000);
    expect(r.autoTrigger).not.toBe(Number.MAX_SAFE_INTEGER);
  });

  it("ignores window metadata from a preparation bound to another adapter", () => {
    const adapter = {
      name: "stub",
      defaultModel: "unlisted-model",
      smallModel: "unlisted-model",
      async *stream() {},
    };
    const other = { ...adapter, name: "other" };
    const d = deps({ config: { model: "definitely-unlisted-model-xyz" } });
    d.provider = adapter;
    d.providerCall = {
      purpose: "primary",
      adapter: other,
      model: "prepared-model",
      wireModel: "prepared-model",
      contextWindow: 64_000,
      defaults: {},
      headers: {},
    };
    const r = resolveRunConfig(d);
    expect(r.contextWindow).toBe(200_000);
    expect(r.autoTrigger).toBe(Number.MAX_SAFE_INTEGER);
  });
});
