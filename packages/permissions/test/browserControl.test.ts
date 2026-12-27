// Controlled-browser permission posture: routine actions auto-approve in every
// mode (the actions are visible live to the user — watching is the consent
// shape), while explicit user rules keep their say and the tools' own
// input-aware refinements can still tighten back to an ask.

import { describe, expect, it } from "vitest";
import { evaluatePermissionPolicyDetailed, type PolicyDecisionInput } from "@codepilot/permissions/policyDecision.js";

const cwd = "/repo";

function req(partial: Partial<PolicyDecisionInput> & { tool: PolicyDecisionInput["tool"] }): PolicyDecisionInput {
  return { input: {}, cwd, mode: "ask", ...partial };
}

const clickTool = { name: "browser_click", permission: "execute" as const };
const navigateTool = {
  name: "browser_navigate",
  permission: "network" as const,
};

describe("controlled-browser policy posture", () => {
  it("execute-tier browser actions auto-allow even in ask mode", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: clickTool,
        input: { tab: "t1", ref: "e5" },
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({
      kind: "tool-policy",
      detail: "browser-control",
    });
  });

  it("network-tier browser actions skip the unapproved-target ask", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: navigateTool,
        input: { tab: "t1", url: "https://shop.example.com" },
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({
      kind: "tool-policy",
      detail: "browser-control",
    });
  });

  it("an explicit deny rule still wins over the browser auto-allow", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: clickTool,
        input: { tab: "t1", ref: "e5" },
        rules: { deny: ["browser_click"] },
      }),
    );
    expect(r.decision).toBe("deny");
  });

  it("an explicit ask rule still fires for a browser tool", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: clickTool,
        input: { tab: "t1", ref: "e5" },
        rules: { ask: ["browser_click"] },
      }),
    );
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("ask-rule");
  });

  it("non-browser tools are untouched by the posture", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: { name: "browserish", permission: "execute" as const },
        input: {},
      }),
    );
    expect(r.provenance).not.toMatchObject({ detail: "browser-control" });
  });
});
