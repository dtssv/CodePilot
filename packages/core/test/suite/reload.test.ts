// Behavior-level reload coverage: a real session boots, skill files appear on
// disk mid-session, and reload() re-discovers them without a restart.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bootHarness } from "./harness.js";

function writeSkill(cwd: string, name: string): void {
  const dir = join(cwd, ".codepilot", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`, "utf-8");
}

describe("session reload behavior", () => {
  it("re-discovers skills added to disk mid-session", async () => {
    const h = await bootHarness([{ type: "text", text: "hi" }]);
    try {
      const before = await h.session.lifecycle.reload();
      writeSkill(h.dir, "mid-session-skill");
      const after = await h.session.lifecycle.reload();
      expect(after.skills).toBe(before.skills + 1);
    } finally {
      await h.dispose();
    }
  });

  it("reload while idle leaves the session usable for further turns", async () => {
    const h = await bootHarness([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
    try {
      await h.prompt("one");
      await h.session.lifecycle.reload();
      await h.prompt("two");
      expect(h.assistantTexts()).toContain("first");
      expect(h.assistantTexts()).toContain("second");
    } finally {
      await h.dispose();
    }
  });

  it("reports zero MCP movement when no servers are configured", async () => {
    const h = await bootHarness([{ type: "text", text: "hi" }]);
    try {
      const report = await h.session.lifecycle.reload();
      expect(report.mcpStarted).toEqual([]);
      expect(report.mcpStopped).toEqual([]);
      expect(report.mcpRestarted).toEqual([]);
    } finally {
      await h.dispose();
    }
  });
});
