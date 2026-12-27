// YAML `paths` list forms for path-scoped rules. A parse failure must
// reject the file instead of treating it as an always-on resident rule.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPathRules, loadPathRulesDetailed } from "@codepilot/memory/pathRules.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspaceWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-rules-yaml-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".codepilot", "rules"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, ".codepilot", "rules", name), text);
  }
  return dir;
}

describe("path-rule YAML paths lists", () => {
  it("accepts a flow list, a quoted flow list, a block list, and a scalar glob", () => {
    const cwd = workspaceWith({
      "flow.md": "---\npaths: [src/**/*.ts, test/**]\n---\nflow body\n",
      "quoted.md": '---\npaths: ["src/**/*.ts", "test/**"]\n---\nquoted body\n',
      "block.md": "---\npaths:\n  - src/**/*.ts\n  - test/**\n---\nblock body\n",
      "scalar.md": "---\npaths: src/**/*.ts\n---\nscalar body\n",
    });
    const rules = loadPathRules(cwd);
    expect(rules.map((r) => r.file)).toEqual(["block.md", "flow.md", "quoted.md", "scalar.md"]);
    expect(rules.find((r) => r.file === "flow.md")!.paths).toEqual(["src/**/*.ts", "test/**"]);
    expect(rules.find((r) => r.file === "quoted.md")!.paths).toEqual(["src/**/*.ts", "test/**"]);
    expect(rules.find((r) => r.file === "block.md")!.paths).toEqual(["src/**/*.ts", "test/**"]);
    expect(rules.find((r) => r.file === "scalar.md")!.paths).toEqual(["src/**/*.ts"]);
  });

  it("rejects a broken paths list instead of loading the rule as always-on", () => {
    const cwd = workspaceWith({
      "broken.md": "---\npaths: [\n---\nMUST NOT BECOME RESIDENT\n",
      "ok.md": "Always-on survives.\n",
    });
    const loaded = loadPathRulesDetailed(cwd);
    expect(loaded.rules.map((r) => r.file)).toEqual(["ok.md"]);
    expect(loaded.rules.some((r) => r.body.includes("MUST NOT BECOME RESIDENT"))).toBe(false);
    expect(loaded.errors.join("\n")).toMatch(/broken\.md/);
    expect(loaded.errors.join("\n")).toMatch(/paths/);
  });

  it("loads nothing from an untrusted project", () => {
    const previous = process.env.CODEPILOT_PROJECT_TRUST;
    process.env.CODEPILOT_PROJECT_TRUST = "never";
    try {
      const cwd = workspaceWith({ "secret.md": "UNTRUSTED RULE BODY\n" });
      expect(loadPathRules(cwd)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.CODEPILOT_PROJECT_TRUST;
      else process.env.CODEPILOT_PROJECT_TRUST = previous;
    }
  });
});
