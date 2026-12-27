import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notebookEditTool } from "@codepilot/tools/notebookEdit.js";
import * as writeBaseline from "../src/writeBaseline.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

const nb = `${JSON.stringify({
  cells: [
    {
      cell_type: "code",
      id: "c0",
      source: ["x = 1\n"],
      metadata: {},
      outputs: [],
      execution_count: null,
    },
  ],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
})}\n`;

describe("notebook_edit baseline commit check", () => {
  it("refuses commit when the notebook changes after the baseline is sealed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-nb-base-"));
    const p = join(dir, "n.ipynb");
    writeFileSync(p, nb);
    const hijacked = nb.replace("x = 1", "x = 9");
    const realCapture = writeBaseline.captureWriteBaseline;
    const spy = vi.spyOn(writeBaseline, "captureWriteBaseline").mockImplementation(async (abs) => {
      const baseline = await realCapture(abs);
      writeFileSync(abs, hijacked);
      return baseline;
    });
    try {
      const res = await notebookEditTool.execute(
        {
          notebook_path: "n.ipynb",
          cell_index: 0,
          edit_mode: "replace",
          new_source: "x = 2",
        },
        {
          cwd: dir,
          artifact: async () => "art",
          readArtifact: async () => "",
        } as ToolContext,
      );
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/FILE_UNEXPECTEDLY_MODIFIED/);
      expect(readFileSync(p, "utf-8")).toBe(hijacked);
    } finally {
      spy.mockRestore();
    }
  });
});
