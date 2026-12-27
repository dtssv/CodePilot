// The approval card's machine-readable "why triggered": provenance is
// computed server-side at decision time but historically dropped at request
// construction — clients could only parse the English reason string. The
// wire payload must carry it so every client renders the same explanation.

import { describe, expect, it } from "vitest";
import { buildPermissionRequest } from "@codepilot/permissions/permissionRequestBuilder.js";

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
});
