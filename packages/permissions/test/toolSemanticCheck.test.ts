// Per-tool semantic permission refinements are monotonic: they may make the
// generic policy stricter for input shapes only the tool understands, but they
// never authorize anything the generic rules, floors, sandbox, network, or
// mode matrix did not already allow.
import { describe, expect, it } from "vitest";
import { evaluatePermissionPolicyDetailed, type PolicyDecisionInput } from "@codepilot/permissions/policyDecision.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";

const cwd = "/repo";
const checkCtx = { cwd, permissionMode: "ask" as const };

function req(partial: Partial<PolicyDecisionInput> & { tool: PolicyDecisionInput["tool"] }): PolicyDecisionInput {
  return {
    input: {},
    cwd,
    mode: "ask",
    permissionCheckContext: checkCtx,
    ...partial,
  };
}

describe("per-tool semantic permission refinement", () => {
  it("a semantic deny is outermost even when an allow rule matches", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "deny" as const,
        reason: "template output is immutable",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "generated.lock" },
        rules: { allow: ["semantic_write"] },
      }),
    );
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("template output is immutable");
    expect(r.provenance.kind).toBe("tool-semantic");
  });

  it("a semantic ask tightens a mode allow and defaults to soft severity", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "generated artifact needs review",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "out artifact" },
        mode: "yolo",
      }),
    );
    expect(r.decision).toBe("ask");
    expect(r.reason).toBe("generated artifact needs review");
    expect(r.provenance.kind).toBe("tool-semantic");
    expect(r.severity).toBe("soft");
  });

  it("a semantic ask cannot replace or weaken a sensitive-floor ask", () => {
    const tool = {
      name: "write_file",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "tool-specific concern",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "/etc/passwd", content: "x" },
        mode: "yolo",
      }),
    );
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("sensitive-floor");
    expect(r.severity).toBe("hard");
    expect(r.reason).toContain("sensitive");
    expect(r.reason).toContain("tool-specific concern");
  });

  it("session fallback allows can vouch for a settleable semantic ask", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "binary payload needs review",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "blob.bin" },
        fallbackAllow: ["semantic_write"],
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("fallback-allow");
  });

  it("a configured allow rule can vouch for a settleable semantic ask", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "binary payload needs review",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "blob.bin" },
        rules: { allow: ["semantic_write"] },
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("allow-rule");
  });

  it("an explicit rule cannot settle a semantic ask marked non-settleable", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "opaque generated payload",
        ruleSettleable: false,
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "blob.bin" },
        rules: { allow: ["semantic_write"] },
      }),
    );
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("tool-semantic");
  });

  it("a configured deny still outranks a semantic ask", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => ({
        decision: "ask" as const,
        reason: "tool-specific concern",
      }),
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "forbidden.txt" },
        rules: { deny: ["semantic_write"] },
      }),
    );
    expect(r.decision).toBe("deny");
    expect(r.provenance.kind).toBe("deny-rule");
  });

  it("a throwing semantic check fails closed as a hard ask", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => {
        throw new Error("cannot inspect payload");
      },
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "out.txt" },
        mode: "yolo",
      }),
    );
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("tool-semantic");
    expect(r.severity).toBe("hard");
    expect(r.reason).toContain("cannot inspect payload");
  });

  it("undefined means no semantic constraint and the generic matrix decides", () => {
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: () => undefined,
    };
    const r = evaluatePermissionPolicyDetailed(
      req({
        tool,
        input: { path: "out.txt" },
        mode: "yolo",
      }),
    );
    expect(r.decision).toBe("allow");
    expect(r.provenance).toMatchObject({ kind: "mode", detail: "yolo" });
  });
  it("PermissionEngine wires the live policy context into the semantic seam", () => {
    const engine = new PermissionEngine({ permissionMode: "yolo" });
    let seenMode = "";
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: (_input: unknown, ctx: { permissionMode: string }) => {
        seenMode = ctx.permissionMode;
        return {
          decision: "ask" as const,
          reason: "engine-scoped semantic review",
        };
      },
    };
    const r = engine.preflightDetailed(tool, { path: "out.txt" });
    expect(seenMode).toBe("yolo");
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("tool-semantic");
    expect(engine.askSeverity(tool, { path: "out.txt" })).toBe("soft");
  });

  it("the semantic context keeps the session cwd even when sandboxing is off", () => {
    const engine = new PermissionEngine({ permissionMode: "yolo" });
    engine.setSandbox(undefined, "/session-cwd");
    let seenCwd = "";
    const tool = {
      name: "semantic_write",
      permission: "write" as const,
      checkPermissions: (_input: unknown, ctx: { cwd: string }) => {
        seenCwd = ctx.cwd;
        return undefined;
      },
    };
    engine.preflightDetailed(tool, { path: "out.txt" });
    expect(seenCwd).toBe("/session-cwd");
  });
});
