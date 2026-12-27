// Rule-scope attribution: when a rule causes a decision, the provenance must
// say WHICH layer the rule lives in (policy / user / project / session) —
// the approval card's "why triggered" answer is incomplete without it, and
// clients must never reconstruct layer membership themselves.

import { describe, expect, it } from "vitest";
import { evaluatePermissionPolicyDetailed, type PolicyDecisionInput } from "@codepilot/permissions/policyDecision.js";

const cwd = "/repo";

function req(partial: Partial<PolicyDecisionInput> & { tool: PolicyDecisionInput["tool"] }): PolicyDecisionInput {
  return { input: {}, cwd, mode: "ask", ...partial };
}

const bashTool = { name: "bash", permission: "write" as const };

describe("rule-scope attribution", () => {
  it("a deny rule from the project layer is attributed to project scope", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: bashTool,
        input: { command: "rm -rf /tmp/x" },
        rules: { deny: ["bash(rm *)"] },
        ruleScopes: [
          { scope: "project", rules: { deny: ["bash(rm *)"] } },
          { scope: "user", rules: { deny: ["bash(rm --force *)"] } },
        ],
      }),
    );
    expect(r.decision).toBe("deny");
    expect(r.provenance).toMatchObject({
      kind: "deny-rule",
      detail: "bash(rm *)",
      ruleScope: "project",
    });
  });

  it("an ask rule from the user layer is attributed to user scope", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: bashTool,
        input: { command: "make deploy" },
        rules: { ask: ["bash(make *)"] },
        ruleScopes: [{ scope: "user", rules: { ask: ["bash(make *)"] } }],
      }),
    );
    expect(r.provenance).toMatchObject({ kind: "ask-rule", ruleScope: "user" });
  });

  it("an allow rule from the managed policy layer is attributed to policy scope", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: bashTool,
        input: { command: "ls -la" },
        rules: { allow: ["bash(ls *)"] },
        ruleScopes: [{ scope: "policy", rules: { allow: ["bash(ls *)"] } }],
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({
      kind: "allow-rule",
      ruleScope: "policy",
    });
  });

  it("first-listed scope wins when several layers define the same rule", () => {
    // Scan order is the caller's precedence order — the engine lists scopes
    // highest-precedence first, and a duplicate string attributes to the
    // strongest layer that defines it.
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: bashTool,
        input: { command: "rm -rf /tmp/x" },
        rules: { deny: ["bash(rm *)"] },
        ruleScopes: [
          { scope: "project", rules: { deny: ["bash(rm *)"] } },
          { scope: "user", rules: { deny: ["bash(rm *)"] } },
        ],
      }),
    );
    expect(r.provenance).toMatchObject({ ruleScope: "project" });
  });

  it("rule-caused provenance without attribution data carries no scope — never a guess", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: bashTool,
        input: { command: "rm -rf /tmp/x" },
        rules: { deny: ["bash(rm *)"] },
      }),
    );
    expect(r.provenance.kind).toBe("deny-rule");
    expect((r.provenance as { ruleScope?: unknown }).ruleScope).toBeUndefined();
  });

  it("non-rule provenance never carries a rule scope even when scopes are supplied", () => {
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool: { name: "read_file", permission: "read" as const },
        input: { path: "/etc/passwd" },
        rules: {},
        ruleScopes: [{ scope: "user", rules: { allow: ["read_file(*)"] } }],
      }),
    );
    expect((r.provenance as { ruleScope?: unknown }).ruleScope).toBeUndefined();
  });
});
