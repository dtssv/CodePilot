// Path-scoped rules: glob semantics, frontmatter parsing, activation
// partitioning — the pure mechanics the volatile-injection wiring relies on.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadPathRules, partitionPathRules, pathGlobMatch } from "@codepilot/memory/pathRules.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-rules-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".codepilot", "rules"), { recursive: true });
  return dir;
}

describe("pathGlobMatch", () => {
  it("single star stays inside one segment", () => {
    expect(pathGlobMatch("src/*.ts", "src/a.ts")).toBe(true);
    expect(pathGlobMatch("src/*.ts", "src/deep/a.ts")).toBe(false);
  });

  it("globstar crosses segments including zero directories", () => {
    expect(pathGlobMatch("src/**/*.ts", "src/a/b/c.ts")).toBe(true);
    expect(pathGlobMatch("src/**/*.ts", "src/a.ts")).toBe(true);
    expect(pathGlobMatch("src/**/*.ts", "other/a.ts")).toBe(false);
  });

  it("question mark matches exactly one non-slash character", () => {
    expect(pathGlobMatch("src/?.ts", "src/a.ts")).toBe(true);
    expect(pathGlobMatch("src/?.ts", "src/ab.ts")).toBe(false);
  });

  it("special regex characters in patterns are literal", () => {
    expect(pathGlobMatch("src/(a).ts", "src/(a).ts")).toBe(true);
    expect(pathGlobMatch("src/(a).ts", "src/xa.ts")).toBe(false);
  });

  it("leading ./ is normalized away on both sides", () => {
    expect(pathGlobMatch("./src/*.ts", "./src/a.ts")).toBe(true);
  });
});

describe("loadPathRules", () => {
  it("parses frontmatter paths and body, sorted by file name", () => {
    const cwd = workspace();
    writeFileSync(join(cwd, ".codepilot", "rules", "b-testing.md"), '---\npaths: ["src/**/*.test.ts", "test/**"]\n---\nRun the tests before committing.\n');
    writeFileSync(join(cwd, ".codepilot", "rules", "a-always.md"), "Always be terse.\n");
    const rules = loadPathRules(cwd);
    expect(rules.map((r) => r.file)).toEqual(["a-always.md", "b-testing.md"]);
    expect(rules[0]!.paths).toEqual([]);
    expect(rules[0]!.body).toBe("Always be terse.");
    expect(rules[1]!.paths).toEqual(["src/**/*.test.ts", "test/**"]);
    expect(rules[1]!.body).toBe("Run the tests before committing.");
  });

  it("missing directory yields no rules, never throws", () => {
    expect(loadPathRules(join(tmpdir(), "cp-rules-nonexistent-xyz"))).toEqual([]);
  });

  it("reloads cached rules when a rule file changes", () => {
    const cwd = workspace();
    const file = join(cwd, ".codepilot", "rules", "always.md");
    writeFileSync(file, "First body.\n");
    expect(loadPathRules(cwd).map((r) => r.body)).toEqual(["First body."]);
    writeFileSync(file, "Second body is longer.\n");
    expect(loadPathRules(cwd).map((r) => r.body)).toEqual(["Second body is longer."]);
  });
});

describe("partitionPathRules", () => {
  it("always-on rules activate without any touched path", () => {
    const rules = [
      { file: "a.md", paths: [], body: "always" },
      { file: "b.md", paths: ["src/**/*.ts"], body: "ts only" },
    ];
    const { active, dormant } = partitionPathRules(rules, new Set());
    expect(active.map((r) => r.file)).toEqual(["a.md"]);
    expect(dormant.map((r) => r.file)).toEqual(["b.md"]);
  });

  it("a path-scoped rule activates when any touched path matches any glob", () => {
    const rules = [{ file: "b.md", paths: ["src/**/*.ts", "test/**"], body: "ts only" }];
    expect(partitionPathRules(rules, new Set(["test/foo/x.ts"])).active).toHaveLength(1);
    expect(partitionPathRules(rules, new Set(["README.md"])).active).toHaveLength(0);
  });
});
