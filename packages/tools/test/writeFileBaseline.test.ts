import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import * as writeBaseline from "../src/writeBaseline.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function ctx(dir: string): ToolContext {
  return {
    cwd: dir,
    artifact: async () => "art",
    readArtifact: async () => "",
  } as ToolContext;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("write_file baseline commit check", () => {
  it("refuses overwrite when disk changes after the baseline is sealed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-wf-base-"));
    const p = join(dir, "a.txt");
    writeFileSync(p, "before\n");
    const realCapture = writeBaseline.captureWriteBaseline;
    const spy = vi.spyOn(writeBaseline, "captureWriteBaseline").mockImplementation(async (abs) => {
      const baseline = await realCapture(abs);
      writeFileSync(abs, "hijacked\n");
      return baseline;
    });
    try {
      const res = await writeFileTool.execute({ path: "a.txt", content: "after\n" }, ctx(dir));
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/FILE_UNEXPECTEDLY_MODIFIED/);
      expect(readFileSync(p, "utf-8")).toBe("hijacked\n");
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses append when disk changes after the baseline is sealed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-wf-app-"));
    const p = join(dir, "log.txt");
    writeFileSync(p, "line1\n");
    const realCapture = writeBaseline.captureWriteBaseline;
    const spy = vi.spyOn(writeBaseline, "captureWriteBaseline").mockImplementation(async (abs) => {
      const baseline = await realCapture(abs);
      writeFileSync(abs, "hijacked\n");
      return baseline;
    });
    try {
      const res = await writeFileTool.execute({ path: "log.txt", content: "line2\n", append: true }, ctx(dir));
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/FILE_UNEXPECTEDLY_MODIFIED/);
      expect(readFileSync(p, "utf-8")).toBe("hijacked\n");
    } finally {
      spy.mockRestore();
    }
  });
});
