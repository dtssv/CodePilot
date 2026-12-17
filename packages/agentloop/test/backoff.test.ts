// backoffDelayMs acceptance: exponential doubling, the 8s cap, and jitter
// bounds — pinned with deterministic randomness.

import { describe, expect, it } from "vitest";
import { backoffDelayMs } from "@codepilot/agentloop/agent-run/backoff.js";

describe("backoffDelayMs", () => {
  it("exponent 0 centers on 1.5s", () => {
    expect(backoffDelayMs(0, () => 0.5)).toBeCloseTo(1_500, 0);
  });

  it("doubles per exponent until the cap", () => {
    expect(backoffDelayMs(1, () => 0.5)).toBeCloseTo(3_000, 0);
    expect(backoffDelayMs(2, () => 0.5)).toBeCloseTo(6_000, 0);
  });

  it("the 8s cap binds at high exponents — a stuck provider cannot stall a turn", () => {
    expect(backoffDelayMs(3, () => 0.5)).toBeCloseTo(8_000, 0);
    expect(backoffDelayMs(10, () => 0.5)).toBeCloseTo(8_000, 0);
  });

  it("jitter stays within ±10% at both random extremes", () => {
    const lo = backoffDelayMs(0, () => 0);
    const hi = backoffDelayMs(0, () => 0.999999);
    expect(lo).toBeCloseTo(1_500 * 0.9, 0);
    expect(hi).toBeLessThan(1_500 * 1.1);
    expect(hi).toBeGreaterThan(1_500 * 1.09);
  });

  it("jitter decorrelates: two independent draws differ", () => {
    let x = 0.3;
    const rand = () => (x = (x + 0.37) % 1);
    const a = backoffDelayMs(2, rand);
    const b = backoffDelayMs(2, rand);
    expect(a).not.toBe(b);
  });
});
