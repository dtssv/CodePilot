// Engine-level scope threading: the composition root knows which config
// layer each permission rule came from; the engine must carry that
// decomposition into evaluation so decisions attributable to a rule name
// the layer. Session grants attribute structurally — the engine owns them.

import { describe, expect, it } from "vitest";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";

function makeEngine() {
  return new PermissionEngine(
    {
      permissionMode: "ask",
      permissions: {
        deny: ["bash(rm *)"],
        ask: ["bash(make *)"],
        allow: [],
      },
    },
    {
      ruleScopes: [
        {
          scope: "project",
          rules: { deny: ["bash(rm *)"], ask: [], allow: [] },
        },
        {
          scope: "user",
          rules: { deny: [], ask: ["bash(make *)"], allow: [] },
        },
      ],
    },
  );
}

const bashTool = { name: "bash", permission: "write" as const };

describe("engine rule-scope threading", () => {
  it("a config deny hit carries the layer scope into evaluation", () => {
    const engine = makeEngine();
    const r = engine.preflightDetailed(bashTool as never, {
      command: "rm -rf /tmp/x",
    });
    const prov = (r as { provenance?: { ruleScope?: string; kind?: string } }).provenance;
    expect(prov).toMatchObject({ kind: "deny-rule", ruleScope: "project" });
  });

  it("a user-layer ask rule attributes to user scope", () => {
    const engine = makeEngine();
    const r = engine.preflightDetailed(bashTool as never, {
      command: "make deploy",
    });
    const prov = (r as { provenance?: { ruleScope?: string; kind?: string } }).provenance;
    expect(prov).toMatchObject({ kind: "ask-rule", ruleScope: "user" });
  });

  it("an engine without attribution data produces no scope — never a guess", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: { deny: ["bash(rm *)"], ask: [], allow: [] },
    });
    const r = engine.preflightDetailed(bashTool as never, {
      command: "rm -rf /tmp/x",
    });
    const prov = (r as { provenance?: { ruleScope?: unknown; kind?: string } }).provenance;
    expect(prov?.kind).toBe("deny-rule");
    expect(prov?.ruleScope).toBeUndefined();
  });
});
