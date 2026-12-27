import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { installSkillFromSource, _setSkillInstallCrashForTests } from "@codepilot/skills/skillInstall.js";

const dirs: string[] = [];
afterEach(() => {
  _setSkillInstallCrashForTests(undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempdir(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-skill-atomic-"));
  dirs.push(d);
  return d;
}

describe("skill install atomic switch", () => {
  it("restores the previous skill when the switch crashes after backup", async () => {
    const skills = tempdir();
    const src = tempdir();
    writeFileSync(join(src, "SKILL.md"), "---\nname: keep\n---\nold\n");
    await installSkillFromSource(src, { skillsDir: skills });
    writeFileSync(join(src, "SKILL.md"), "---\nname: keep\n---\nnew\n");
    _setSkillInstallCrashForTests("backed-up");
    await expect(installSkillFromSource(src, { skillsDir: skills })).rejects.toThrow(/crash/);
    expect(existsSync(join(skills, "keep", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(skills, "keep", "SKILL.md"), "utf8")).toContain("old");
  });
});
