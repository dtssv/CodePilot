import { describe, expect, it } from "vitest";

import { DetachedSubagentSpecSchema, DetachedSubagentResultSchema } from "../src/subagent/detachedSpec.js";
import { applyDetachedPermissionSnapshot } from "../src/subagent/detachedRunner.js";
import { PermissionEngine } from "../src/permissions/permissions.js";

describe("DetachedSubagentSpec schema", () => {
  const valid = {
    version: 1,
    cwd: "/repo",
    objective: "survey the auth module",
    permissions: { mode: "auto", rules: [] },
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

  it("rejects wrong version, missing ownership, unknown keys", () => {
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, version: 2 })).toThrow();
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, sessionId: undefined })).toThrow();
    expect(() => DetachedSubagentSpecSchema.parse({ ...valid, apiKey: "leak-attempt" })).toThrow();
  });

  it("strict surface is the secret-safety property: no credential fields can smuggle through", () => {
    for (const key of ["apiKey", "token", "secret", "password", "providerKey"]) {
      expect(() => DetachedSubagentSpecSchema.parse({ ...valid, [key]: "x" })).toThrow();
    }
  });

  it("permission snapshot round-trips effect buckets into a child engine", () => {
    const parsed = DetachedSubagentSpecSchema.parse({
      ...valid,
      permissions: {
        mode: "auto",
        rules: ["bash(npm test)"],
        ruleBuckets: {
          allow: ["bash(git status)"],
          ask: ["bash(npm publish *)"],
          deny: ["bash(rm -rf *)"],
        },
      },
    });
    const engine = new PermissionEngine({ permissionMode: "auto" });
    applyDetachedPermissionSnapshot(engine, parsed.permissions);
    expect(engine.rules().allow).toEqual(["bash(npm test)", "bash(git status)"]);
    expect(engine.rules().ask).toEqual(["bash(npm publish *)"]);
    expect(engine.rules().deny).toEqual(["bash(rm -rf *)"]);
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
