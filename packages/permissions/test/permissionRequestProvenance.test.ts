// The approval card's machine-readable "why triggered": provenance is
// computed server-side at decision time but historically dropped at request
// construction — clients could only parse the English reason string. The
// wire payload must carry it so every client renders the same explanation.

import { describe, expect, it } from "vitest";
import { buildPermissionRequest } from "@codepilot/permissions/permissionRequestBuilder.js";
import { buildClassificationInput } from "@codepilot/permissions/permissionClassifier.js";
import { primaryArgOf } from "@codepilot/permissions/permissions.js";

const bashTool = { name: "bash", permission: "write" as const };

function deps() {
  return {
    rules: () => ({ allow: [], ask: [], deny: [] }),
    networkTargetFor: () => undefined,
    sandboxExpandFor: () => undefined,
  };
}

describe("permission request provenance", () => {
  it("carries the decision provenance onto the wire payload, rule scope included", () => {
    const req = buildPermissionRequest(
      deps() as never,
      "r1",
      bashTool as never,
      { command: "make deploy" },
      {
        provenance: {
          kind: "ask-rule",
          detail: "bash(make *)",
          ruleScope: "user",
        },
      },
    );
    expect((req as { provenance?: unknown }).provenance).toMatchObject({
      kind: "ask-rule",
      detail: "bash(make *)",
      ruleScope: "user",
    });
  });

  it("omits provenance when construction had none — absent never means guessed", () => {
    const req = buildPermissionRequest(deps() as never, "r2", bashTool as never, { command: "ls" });
    expect((req as { provenance?: unknown }).provenance).toBeUndefined();
  });

  it("exposes a code_mode script to the classifier as code rather than an opaque shell command", () => {
    const code = 'const res = await tools.search("");\nconsole.log(JSON.stringify(res));';
    const tool = { name: "code_mode", permission: "execute" as const };
    expect(primaryArgOf("code_mode", { code })).toBe(code);
    const req = buildPermissionRequest(deps() as never, "r3", tool as never, { code });
    expect(req.reason).toContain("JavaScript script");
    expect(req.reason).not.toContain("shell command");
    const classifyInput = buildClassificationInput(tool as never, primaryArgOf("code_mode", { code }), "/repo", req.reason);
    expect(classifyInput.primary).toContain("tools.search");
    expect(classifyInput.summary).toContain("nested tool calls are permission-checked separately");
  });

  it("does not treat text inside a code_mode script as a write target", () => {
    const tool = { name: "code_mode", permission: "execute" as const };
    const req = buildPermissionRequest(deps() as never, "r4", tool as never, { code: 'const secret = "/etc/passwd";' });
    expect(req.reason).not.toContain("SENSITIVE PATH");
    expect(req.sandboxExpand).toBeUndefined();
  });
});
