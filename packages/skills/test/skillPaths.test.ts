import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillMd, SkillParseError } from "@codepilot/skills/skillParse.js";
import { skillPathGlobMatch } from "../src/skillPaths.js";
import { discoverSkills, skillsMatchingPath, skillsPromptSection } from "@codepilot/skills/skills.js";

describe("skill paths frontmatter", () => {
  it("parses flow and block path lists", () => {
    expect(parseSkillMd('---\nname: a\npaths: ["src/**/*.ts", docs/*.md]\n---\nbody\n').paths).toEqual(["src/**/*.ts", "docs/*.md"]);
    expect(parseSkillMd("---\nname: a\npaths:\n  - src/**/*.ts\n  - README.md\n---\nbody\n").paths).toEqual(["src/**/*.ts", "README.md"]);
  });

  it("rejects an empty or unparseable paths list instead of treating the skill as always-on", () => {
    expect(() => parseSkillMd("---\nname: a\npaths: []\n---\n")).toThrow(SkillParseError);
    expect(() => parseSkillMd("---\nname: a\npaths:\n---\n")).toThrow(SkillParseError);
  });

  it("matches gitignore-style globs", () => {
    expect(skillPathGlobMatch("src/**/*.ts", "src/a/b.ts")).toBe(true);
    expect(skillPathGlobMatch("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(skillPathGlobMatch("*.md", "README.md")).toBe(true);
  });
});

describe("path-triggered skill discovery", () => {
  it("keeps path-scoped skills out of the always-on catalog and matches touched files", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-skill-paths-"));
    const dir = join(root, ".codepilot", "skills", "ts-only");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: ts-only\ndescription: typescript files\npaths:\n  - src/**/*.ts\n---\nUse strict types.\n");
    const skills = await discoverSkills(root, {
      userDir: join(root, "no-user"),
      builtinDir: join(root, "no-builtin"),
      trusted: true,
      includeCompatDirs: false,
    });
    const hit = skills.find((s) => s.name === "ts-only");
    expect(hit?.paths).toEqual(["src/**/*.ts"]);
    expect(skillsPromptSection(skills)).not.toContain("ts-only");
    expect(skillsMatchingPath(skills, "src/app.ts").map((s) => s.name)).toEqual(["ts-only"]);
    expect(skillsMatchingPath(skills, "README.md")).toEqual([]);
  });
});
