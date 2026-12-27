// Shared permission-trigger explanation: the user-language rendering of the
// server-computed provenance. Lives in ui-kit so TUI/Web/Desktop render the
// same sentence for the same decision — no client inventing its own copy.

import { describe, expect, it } from "vitest";
import { permissionTriggerLine } from "../src/permissionExplanation.js";

describe("permissionTriggerLine", () => {
  it("a rule-caused ask names the scope in user language", () => {
    expect(
      permissionTriggerLine({
        kind: "ask-rule",
        detail: "bash(make *)",
        ruleScope: "user",
      }),
    ).toBe('asked by user-config rule "bash(make *)" (applies in all projects)');
    expect(
      permissionTriggerLine({
        kind: "ask-rule",
        detail: "bash(make *)",
        ruleScope: "project",
      }),
    ).toBe('asked by project-config rule "bash(make *)" (applies in this project)');
    expect(
      permissionTriggerLine({
        kind: "deny-rule",
        detail: "bash(rm *)",
        ruleScope: "policy",
      }),
    ).toBe('denied by your organization\'s policy — rule "bash(rm *)"');
    expect(
      permissionTriggerLine({
        kind: "ask-rule",
        detail: "bash(make *)",
        ruleScope: "session",
      }),
    ).toBe('asked by session rule "bash(make *)" (applies until this session ends)');
  });

  it("rule-caused provenance without scope attribution says so honestly", () => {
    const line = permissionTriggerLine({
      kind: "ask-rule",
      detail: "bash(make *)",
    });
    expect(line).toContain('rule "bash(make *)"');
    expect(line).not.toContain("user-config");
    expect(line).not.toContain("project-config");
  });

  it("non-rule causes render their own user language or null when the reason text already covers it", () => {
    expect(
      permissionTriggerLine({
        kind: "sensitive-floor",
        detail: "sensitive-path",
      }),
    ).toBe("asked because the target is a sensitive path");
    expect(permissionTriggerLine({ kind: "default" })).toBeNull();
  });
});
