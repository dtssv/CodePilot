import { describe, expect, it } from "vitest";
import { PREFLIGHT_POLICY_MATRIX_STEPS } from "../src/policyDecision.js";

describe("preflight policy matrix order", () => {
  it("keeps stable unique stage names with overrides before mode defaults", () => {
    expect(PREFLIGHT_POLICY_MATRIX_STEPS).toEqual([
      "deny-rules",
      "sensitive-write-floor",
      "workspace-boundary",
      "ask-rules",
      "sandbox-escalation",
      "allow-rules",
      "read-before-write",
      "collaboration-memory-policy",
      "mode-network-sandbox-defaults",
    ]);
    expect(new Set(PREFLIGHT_POLICY_MATRIX_STEPS).size).toBe(PREFLIGHT_POLICY_MATRIX_STEPS.length);
    expect(PREFLIGHT_POLICY_MATRIX_STEPS.indexOf("ask-rules")).toBeLessThan(
      PREFLIGHT_POLICY_MATRIX_STEPS.indexOf("allow-rules"),
    );
  });
});
