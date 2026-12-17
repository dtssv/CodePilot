// Machine-readable permission decision provenance. Every terminal verdict
// carries which input decided it (rule / floor / boundary / mode / sandbox …)
// so audit, severity classification, and UI grouping never parse English
// reason strings. Also pins the compat shim: legacy shape is preserved exactly.

import { describe, expect, it } from "vitest";
import {
  evaluatePermissionPolicy,
  evaluatePermissionPolicyDetailed,
  type PolicyDecisionInput,
} from "@codepilot/permissions/policyDecision.js";

const cwd = "/repo";

function req(partial: Partial<PolicyDecisionInput> & { tool: PolicyDecisionInput["tool"] }): PolicyDecisionInput {
  return { input: {}, cwd, mode: "ask", ...partial };
}

const bashTool = { name: "bash", permission: "write" as const };
const writeTool = { name: "write_file", permission: "write" as const };
const readTool = { name: "read_file", permission: "read" as const };

describe("policy decision provenance", () => {
  it("deny rule → deny-rule with the matched pattern", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: bashTool,
      input: { command: "rm -rf /tmp/x" },
      rules: { deny: ["bash(rm *)"] },
    }));
    expect(r.decision).toBe("deny");
    expect(r.provenance).toMatchObject({ kind: "deny-rule", detail: "bash(rm *)" });
  });

  it("allow rule → allow-rule with the matched pattern", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: bashTool,
      input: { command: "ls -la" },
      rules: { allow: ["bash(ls *)"] },
    }));
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "allow-rule", detail: "bash(ls *)" });
  });

  it("ask rule → ask-rule, and the ask is not marked dangerous for a benign command", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: writeTool,
      input: { path: "a.txt", content: "x" },
      rules: { ask: ["write_file"] },
    }));
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("ask-rule");
    expect(r.dangerousCommand).toBeUndefined();
  });

  it("sensitive-path write floor → sensitive-floor with the offending path as subject", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: writeTool,
      input: { path: "/etc/passwd", content: "x" },
      mode: "yolo",
    }));
    expect(r.decision).toBe("ask");
    expect(r.provenance).toMatchObject({ kind: "sensitive-floor", detail: "sensitive-path", subject: "/etc/passwd" });
  });

  it("workspace boundary write deny → workspace-boundary with access detail", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: writeTool,
      input: { path: "/outside/x.txt", content: "x" },
      workspaceBoundary: "deny-write",
    }));
    expect(r.decision).toBe("deny");
    expect(r.provenance.kind).toBe("workspace-boundary");
    expect(r.provenance.subject).toBe("/outside/x.txt");
  });

  it("yolo terminal allow → mode provenance", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: writeTool,
      input: { path: "a.txt", content: "x" },
      mode: "yolo",
    }));
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "mode", detail: "yolo" });
  });

  it("read-only tool → read-only provenance", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: readTool,
      input: { path: "a.txt" },
    }));
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "read-only" });
  });

  it("uncovered write in ask mode → default provenance", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: writeTool,
      input: { path: "a.txt", content: "x" },
    }));
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("default");
  });

  it("dangerous bash command asking on a soft reason still carries dangerousCommand", () => {
    // recursive delete of the working directory matches no rule and hits no
    // path floor, so it falls through to the terminal default ask (soft) —
    // but the severity flag must still mark it hard for auto-mode.
    const r = evaluatePermissionPolicyDetailed(req({
      tool: bashTool,
      input: { command: "rm -rf ." },
    }));
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("default");
    expect(r.dangerousCommand).toBe(true);
  });

  it("sandbox-confined bash allow → sandbox-confined provenance", () => {
    const r = evaluatePermissionPolicyDetailed(req({
      tool: bashTool,
      input: { command: "touch newfile" },
      sandboxOsEnforced: true,
      sandboxNetworkRestricted: true,
    }));
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "sandbox-confined", detail: "os-jail" });
  });

  it("network pre-approved host → network provenance with host subject", () => {
    const fetchTool = {
      name: "web_fetch",
      permission: "network" as const,
      networkTarget: () => ({ kind: "fetch" as const, hosts: ["docs.python.org"], method: "GET" as const }),
    };
    const r = evaluatePermissionPolicyDetailed(req({
      tool: fetchTool as never,
      input: { url: "https://docs.python.org/3/" },
    }));
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "network", detail: "preapproved-host", subject: "docs.python.org" });
  });
});

describe("legacy compat shim", () => {
  it("ask collapses to the bare sentinel", () => {
    const r = evaluatePermissionPolicy(req({
      tool: writeTool,
      input: { path: "a.txt", content: "x" },
    }));
    expect(r).toBe("ask");
  });

  it("allow/deny keep exactly {decision, reason}", () => {
    const r = evaluatePermissionPolicy(req({
      tool: readTool,
      input: { path: "a.txt" },
    }));
    expect(r).toEqual({ decision: "allow", reason: "read-only tool" });
  });
});
