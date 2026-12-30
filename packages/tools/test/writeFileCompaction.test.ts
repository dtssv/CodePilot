// write_file overwrite after context compaction: the live-disk baseline still
// guards the call, but a dropped observation no longer blocks an overwrite.
// Surgical tools retain their re-read hint when their match misses.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { writeFileTool } from "../src/writeFile.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("write_file compaction behavior", () => {
  let dir: string;
  let store: FileObservationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-write-dropped-"));
    store = new FileObservationStore();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("still allows overwrite when an earlier observation was dropped by compaction", async () => {
    const path = join(dir, "a.ts");
    await writeFile(path, "original\n");
    const st = await stat(path);
    store.observe(path, { mtimeMs: st.mtimeMs, size: st.size });
    const ctx: ToolContext = {
      cwd: dir,
      sandbox: resolveSandbox({ mode: "off" }, dir),
      checkFileFresh: (p, s, h, opts) => store.checkFresh(p, s, h, opts),
      reobserveFile: (p, s, h) => store.reobserveAfterWrite(p, s, h),
      isCompactedDroppedPath: (p) => p === path,
    };
    const res = await writeFileTool.execute({ path: "a.ts", content: "replacement\n" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(await readFile(path, "utf8")).toBe("replacement\n");
  });
});
