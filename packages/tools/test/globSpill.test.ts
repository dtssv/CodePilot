// Broad glob listings must not dump thousands of paths inline: keep a bounded
// head preview and spill the complete list to an artifact for paging.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { globTool } from "../src/glob.js";

describe("glob inline output budget", () => {
  it("spills an oversized file listing to an artifact and shows a bounded preview", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-glob-spill-"));
    try {
      const dir = join(cwd, "src", "main", "java", "com", "example", "service");
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 260; i++) {
        writeFileSync(join(dir, `LongDescriptiveServiceComponentName${String(i).padStart(3, "0")}.java`), "class X {}\n");
      }
      let saved = "";
      const ctx = {
        cwd,
        artifact: async (text: string) => {
          saved = text;
          return "art_glob_spill";
        },
      } as unknown as ToolContext;
      const result = await globTool.execute({ pattern: "src/**/*.java", maxResults: 500 }, ctx);
      expect(result.artifactRef).toBe("art_glob_spill");
      expect(result.content.length).toBeLessThan(7_000);
      expect(result.content).toContain("full file list in artifact art_glob_spill");
      expect(saved.split("\n").length).toBe(260);
      expect(result.structuredContent && (result.structuredContent as { files: string[] }).files.length).toBe(260);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
