// Characterization tests pinning the documented skill-scope precedence
// (skills.ts: project > user > compat > extraDirs/plugins > builtin) and the
// trust gate on project-local dirs. These behaviors pre-exist in the
// discovery implementation; this file gives them leaf-level ownership.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverSkills } from "../src/skills.ts";

let scratch = "";
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "skill-scope-test-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function writeSkill(dir: string, name: string, description: string): Promise<void> {
  const skillDir = join(dir, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nbody of ${name} from ${description}\n`,
  );
}

function setupDirs() {
  return {
    projectDir: join(scratch, "project"),
    userDir: join(scratch, "user"),
    builtinDir: join(scratch, "builtin"),
    extraDir: join(scratch, "extra"),
  };
}

describe("skill scope precedence", () => {
  it("project shadows user and builtin same-name skills", async () => {
    const d = setupDirs();
    await writeSkill(d.projectDir, "shared", "project-version");
    await writeSkill(d.userDir, "shared", "user-version");
    await writeSkill(d.builtinDir, "shared", "builtin-version");
    const skills = await discoverSkills(scratch, {
      projectDir: d.projectDir,
      userDir: d.userDir,
      builtinDir: d.builtinDir,
      includeCompatDirs: false,
      trusted: true,
    });
    const shared = skills.filter((s) => s.name === "shared");
    expect(shared).toHaveLength(1);
    expect(shared[0].source).toBe("project");
  });

  it("user shadows builtin when no project skill exists", async () => {
    const d = setupDirs();
    await writeSkill(d.userDir, "shared", "user-version");
    await writeSkill(d.builtinDir, "shared", "builtin-version");
    const skills = await discoverSkills(scratch, {
      projectDir: d.projectDir,
      userDir: d.userDir,
      builtinDir: d.builtinDir,
      includeCompatDirs: false,
      trusted: true,
    });
    const shared = skills.filter((s) => s.name === "shared");
    expect(shared).toHaveLength(1);
    expect(shared[0].source).toBe("user");
  });

  it("project dir is skipped entirely when the project is untrusted", async () => {
    const d = setupDirs();
    await writeSkill(d.projectDir, "proj-only", "project-version");
    await writeSkill(d.userDir, "user-only", "user-version");
    const skills = await discoverSkills(scratch, {
      projectDir: d.projectDir,
      userDir: d.userDir,
      builtinDir: d.builtinDir,
      includeCompatDirs: false,
      trusted: false,
    });
    expect(skills.map((s) => s.name)).not.toContain("proj-only");
    expect(skills.map((s) => s.name)).toContain("user-only");
  });

  it("extra dirs override builtins but yield to project and user", async () => {
    const d = setupDirs();
    await writeSkill(d.extraDir, "x-vs-builtin", "extra-version");
    await writeSkill(d.builtinDir, "x-vs-builtin", "builtin-version");
    await writeSkill(d.extraDir, "x-vs-user", "extra-version");
    await writeSkill(d.userDir, "x-vs-user", "user-version");
    const skills = await discoverSkills(scratch, {
      projectDir: d.projectDir,
      userDir: d.userDir,
      builtinDir: d.builtinDir,
      extraDirs: [d.extraDir],
      includeCompatDirs: false,
      trusted: true,
    });
    const byName = new Map(skills.map((s) => [s.name, s]));
    expect(byName.get("x-vs-builtin")?.source).toBe("project"); // extra scans as project-source
    expect(byName.get("x-vs-user")?.source).toBe("user"); // user scanned first, wins
  });
});
