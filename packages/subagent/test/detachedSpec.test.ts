// Detached-subagent wire spec: strict schema surface, traceparent carrier,
// secret-safety — proven in the package that owns the schemas.

import { DetachedSubagentResultSchema, DetachedSubagentSpecSchema } from "@codepilot/subagent/detachedSpec.js";
import { describe, expect, it } from "vitest";

describe("DetachedSubagentSpec schema", () => {
  const valid = {
    version: 1,
    cwd: "/repo",
    objective: "survey the auth module",
    permissions: { mode: "auto-edit", rules: [] },
    sandbox: { mode: "workspace-write" },
    sessionId: "sub_1",
    parentSessionId: "parent_1",
    ownerId: "sub_1",
  };

  it("accepts a minimal valid spec with defaults applied", () => {
    const parsed = DetachedSubagentSpecSchema.parse(valid);
    expect(parsed.depth).toBe(1);
    expect(parsed.isolation).toBe("none");
    expect(parsed.context).toBe("fresh");
  });

  it("accepts every permission mode including dont-ask", () => {
    for (const mode of ["ask", "auto-edit", "yolo", "auto", "dont-ask"] as const) {
      const parsed = DetachedSubagentSpecSchema.parse({ ...valid, permissions: { mode, rules: [] } });
      expect(parsed.permissions.mode).toBe(mode);
    }
  });

  it("rejects wrong version, missing ownership, unknown keys", () => {
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, version: 2 })).toThrow();
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, sessionId: undefined })).toThrow();
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, apiKey: "leak-attempt" })).toThrow();
  });

  it("accepts a W3C traceparent carrier and rejects malformed ones", () => {
    const carrier = "00-11111111111111111111111111111111-2222222222222222-01";
    expect(DetachedSubagentSpecSchema.parse({ ...valid, traceparent: carrier }).traceparent).toBe(carrier);
    expect(() =>
      DetachedSubagentSpecSchema.parse({
        ...valid,
        traceparent: "sess-1:turn3",
      }),
    ).toThrow();
  });

  it("strict surface is the secret-safety property: no credential fields can smuggle through", () => {
    for (const key of ["apiKey", "token", "secret", "password", "providerKey"]) {
      expect(() => DetachedSubagentSpecSchema.parse({ ...valid, [key]: "x" })).toThrow();
    }
  });

  it("result schema covers every terminal outcome", () => {
    for (const outcome of ["completed", "failed", "cancelled", "timeout", "budget"]) {
      const parsed = DetachedSubagentResultSchema.parse({
        sessionId: "s",
        outcome,
        conclusion: "",
        finishedAt: Date.now(),
      });
      expect(parsed.outcome).toBe(outcome);
    }
  });
});
