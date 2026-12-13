// The delegation-depth guard is single-sourced: every spawn path (task,
// harness_bridge, any future delegation tool) must produce the same refusal
// shape so no path can silently sidestep the fork-bomb brake.

import { describe, expect, it } from "vitest";
import { DEFAULT_SUBAGENT_MAX_DEPTH, delegationDepthRefusal } from "@codepilot/subagent/subagentPrimitives.js";

describe("delegationDepthRefusal", () => {
  it("permits delegation below the limit", () => {
    expect(delegationDepthRefusal(0, 3, "spawning a sub-agent")).toBeNull();
    expect(delegationDepthRefusal(2, 3, "spawning a sub-agent")).toBeNull();
  });

  it("refuses at and past the limit with depth, cap, and the do-it-yourself guidance", () => {
    const refusal = delegationDepthRefusal(3, 3, "spawning a sub-agent");
    expect(refusal).toContain("depth 3");
    expect(refusal).toContain("depth 3");
    expect(refusal).toContain("do the work itself");
    expect(delegationDepthRefusal(5, 3, "harness_bridge")).not.toBeNull();
  });

  it("names the delegating path so refusals are attributable", () => {
    expect(delegationDepthRefusal(3, 3, "harness_bridge")).toContain("harness_bridge");
    expect(delegationDepthRefusal(3, 3, "spawning a sub-agent")).toContain("spawning a sub-agent");
  });

  it("the shared default cap is 3", () => {
    expect(DEFAULT_SUBAGENT_MAX_DEPTH).toBe(3);
  });
});
