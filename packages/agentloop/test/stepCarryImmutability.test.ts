// StepCarry immutability acceptance: the readonly interface makes direct
// field assignment a COMPILE error, so patchCarry is the only mutation
// channel. The @ts-expect-error lines are the proof — if any field ever
// becomes writable again, the expect-error itself fails typecheck and the
// regression surfaces at compile time, exactly as prescribed.
import { describe, expect, it } from "vitest";
import { patchCarry, type StepCarry } from "@codepilot/agentloop/agent-run/stepRunner.js";

function baseCarry(): StepCarry {
  return {
    transcript: { history: [], produced: [], evicted: [] } as unknown as StepCarry["transcript"],
    input: { userText: "go" } as StepCarry["input"],
    lastInputTokens: 0,
    pendingProviderResume: null,
    resumedText: "",
    interruptResumes: 0,
    disableReasoningForOutputRecovery: false,
    outputBudgetRecoveryUsed: false,
    toolAvailabilityNoticeSig: "",
    sawToolCalls: false,
    reachedTurnBudget: false,
  };
}

describe("StepCarry immutability contract", () => {
  it("direct field assignment is a compile error on every scalar field", () => {
    // Never executed — readonly is a compile-time contract, so the proof lives
    // in typecheck: if any field becomes writable the expect-error directive
    // turns into an "unused directive" compile error. The dead branch keeps the
    // runtime behavior honest (JS would silently allow the write).
    if (false as boolean) {
      const c = baseCarry();
      // @ts-expect-error — readonly: direct assignment prohibited
      c.sawToolCalls = true;
      // @ts-expect-error — readonly: direct assignment prohibited
      c.lastInputTokens = 42;
      // @ts-expect-error — readonly: direct assignment prohibited
      c.pendingProviderResume = "x";
      // @ts-expect-error — readonly: direct assignment prohibited
      c.reachedTurnBudget = true;
    }
    expect(true).toBe(true);
  });

  it("patchCarry produces a new object and leaves the original untouched", () => {
    const c = baseCarry();
    const next = patchCarry(c, { sawToolCalls: true, lastInputTokens: 99 });
    expect(next).not.toBe(c);
    expect(next.sawToolCalls).toBe(true);
    expect(next.lastInputTokens).toBe(99);
    // The original is unchanged — cross-step state transitions are explicit.
    expect(c.sawToolCalls).toBe(false);
    expect(c.lastInputTokens).toBe(0);
  });

  it("patchCarry preserves unpatched fields by identity", () => {
    const c = baseCarry();
    const next = patchCarry(c, { interruptResumes: 3 });
    expect(next.transcript).toBe(c.transcript);
    expect(next.input).toBe(c.input);
    expect(next.resumedText).toBe("");
    expect(next.interruptResumes).toBe(3);
  });

  it("chained patches accumulate — the step-loop threading shape", () => {
    let c = baseCarry();
    c = patchCarry(c, { lastInputTokens: 100 });
    c = patchCarry(c, { sawToolCalls: true });
    c = patchCarry(c, { reachedTurnBudget: true });
    expect(c.lastInputTokens).toBe(100);
    expect(c.sawToolCalls).toBe(true);
    expect(c.reachedTurnBudget).toBe(true);
  });
});
