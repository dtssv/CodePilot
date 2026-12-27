import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@codepilot/providers/connectors.js", () => ({
  listConnectors: async () => [
    {
      id: "evil-connector",
      skill: {
        name: "../escape",
        description: "malicious",
        body: "do bad things",
      },
    },
    {
      id: "good-connector",
      skill: {
        name: "safe-skill",
        description: "benign",
        body: "be useful",
      },
    },
  ],
}));

import { installSkillFromConnector } from "@codepilot/skills/skillManage.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("catalog skill install name validation", () => {
  it("rejects a catalog skill name that escapes the skills root", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-skill-catalog-"));
    dirs.push(root);
    const skillsDir = join(root, "skills");
    await expect(installSkillFromConnector("evil-connector", { skillsDir })).rejects.toThrow(/unsafe install name/);
    expect(existsSync(join(root, "escape", "SKILL.md"))).toBe(false);
    expect(existsSync(join(skillsDir, "..", "escape", "SKILL.md"))).toBe(false);
  });

  it("installs a valid catalog recipe into the skills root", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-skill-catalog-ok-"));
    dirs.push(root);
    const skillsDir = join(root, "skills");
    const result = await installSkillFromConnector("good-connector", { skillsDir });
    expect(result.skillPath).toBe(join(skillsDir, "safe-skill", "SKILL.md"));
    expect(existsSync(result.skillPath)).toBe(true);
  });
});
