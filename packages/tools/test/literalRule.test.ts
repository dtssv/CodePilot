// A grant recorded from a concrete call covers that call and nothing else,
// whatever characters the call contains.

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { literalRule, matchRule } from "@codepilot/permissions/bashRules.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { bashTool } from "../src/bash.js";
import { writeFileTool } from "../src/writeFile.js";

const nasty = fc
  .array(fc.constantFrom("*", "?", "/", "[", "]", ":", "\\", "a", "b", "argv:", "domain:", " "), { minLength: 1, maxLength: 12 })
  .map((parts) => parts.join("").trim())
  .filter((text) => text.length > 0);

describe("literalRule", () => {
  it("matches its own text and no other", () => {
    fc.assert(
      fc.property(nasty, nasty, (text, other) => {
        const rule = literalRule("bash", text);
        expect(matchRule(rule, "bash", { command: text }, text)).toBe(true);
        expect(matchRule(rule, "bash", { command: other }, other)).toBe(other === text);
      }),
      { numRuns: 2000 },
    );
  });

  it.each([
    ["rm *.log", "rm -rf src build.log"],
    ["/opt/run /data/", "echo x; /opt/run /data"],
    ["mv a? b", "mv ab b"],
  ])("a remembered `%s` does not cover `%s`", (granted, other) => {
    const engine = new PermissionEngine({ permissionMode: "ask" });
    engine.addSessionRule(PermissionEngine.suggestRule(bashTool, { command: granted }));
    expect(engine.preflight(bashTool, { command: granted })).toMatchObject({
      decision: "allow",
    });
    expect(engine.preflight(bashTool, { command: other })).toBe("ask");
  });

  it("a remembered path with a wildcard character does not cover its siblings", () => {
    const _engine = new PermissionEngine({ permissionMode: "ask" });
    const rule = PermissionEngine.suggestRule(writeFileTool, {
      path: "src/*.ts",
      content: "",
    });
    expect(matchRule(rule, "write_file", { path: "src/*.ts" })).toBe(true);
    expect(matchRule(rule, "write_file", { path: "src/index.ts" })).toBe(false);
  });
});
