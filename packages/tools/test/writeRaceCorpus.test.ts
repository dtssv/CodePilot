import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { editFileTool } from "@codepilot/tools/editFile.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { applyPatchTool } from "@codepilot/tools/applyPatch.js";
import * as writeBaseline from "../src/writeBaseline.js";
import { assertWriteBaseline, captureWriteBaseline } from "../src/writeBaseline.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function ctx(dir: string, path: string, body: string): ToolContext {
  const hash = hashFileContent(Buffer.from(body, "utf-8"));
  return {
    cwd: dir,
    artifact: async () => "art",
    readArtifact: async () => "",
    observeFile: () => undefined,
    reobserveFile: () => undefined,
    isFileObserved: (p) => p === path || p.endsWith(path),
    observedFileHash: () => hash,
  } as ToolContext;
}

function foreignWrite(path: string, body: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(body)})`], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
  });
}

async function raceAfterCapture(path: string, foreign: string): Promise<void> {
  const realCapture = writeBaseline.captureWriteBaseline;
  vi.spyOn(writeBaseline, "captureWriteBaseline").mockImplementation(async (abs) => {
    const baseline = await realCapture(abs);
    if (abs === path) await foreignWrite(path, foreign);
    return baseline;
  });
}

describe("write race corpus", () => {
  it("refuses the commit when another process rewrites the file after the baseline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-race-base-"));
    const p = join(dir, "shared.txt");
    writeFileSync(p, "original\n");
    const baseline = await captureWriteBaseline(p);
    await foreignWrite(p, "editor\n");
    const check = await assertWriteBaseline(p, baseline);
    expect(check.ok).toBe(false);
    expect(readFileSync(p, "utf-8")).toBe("editor\n");
  });

  it("write_file does not clobber a concurrent foreign write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-race-wf-"));
    const p = join(dir, "shared.txt");
    writeFileSync(p, "original\n");
    await raceAfterCapture(p, "from-editor\n");
    const res = await writeFileTool.execute({ path: "shared.txt", content: "from-agent\n" }, ctx(dir, p, "original\n"));
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/FILE_UNEXPECTEDLY_MODIFIED/);
    expect(readFileSync(p, "utf-8")).toBe("from-editor\n");
  });

  it("edit_file fails closed when a second process lands between match and commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-race-ef-"));
    const p = join(dir, "shared.txt");
    writeFileSync(p, "alpha\n");
    await raceAfterCapture(p, "beta\n");
    const res = await editFileTool.execute({ path: "shared.txt", search: "alpha", replace: "gamma" }, ctx(dir, p, "alpha\n"));
    expect(res.isError).toBe(true);
    expect(readFileSync(p, "utf-8")).toBe("beta\n");
  });

  it("apply_patch fails closed when a second process lands after planning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-race-ap-"));
    const p = join(dir, "shared.txt");
    writeFileSync(p, "one\n");
    await raceAfterCapture(p, "two\n");
    const res = await applyPatchTool.execute(
      {
        patch: "*** Begin Patch\n*** Update File: shared.txt\n@@\n-one\n+three\n*** End Patch\n",
      },
      ctx(dir, p, "one\n"),
    );
    expect(res.isError).toBe(true);
    expect(readFileSync(p, "utf-8")).toBe("two\n");
  });
});
