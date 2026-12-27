// apply_patch transactional commit: a mid-commit write failure must roll
// every already-committed byte back — the workspace never lands half-patched.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { readFileTool } from "../src/readFile.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { describe, expect, it, vi } from "vitest";

vi.mock("@codepilot/platform/atomicWrite.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@codepilot/platform/atomicWrite.js")>();
  return {
    ...orig,
    atomicWriteFile: vi.fn(async (p: string, content: string, enc?: string) => {
      // fail only the FIRST write to a FAILME path — rollback writes must pass,
      // otherwise we are testing rollback-of-rollback, not commit rollback
      if (String(p).includes("FAILME") && !fired.has(String(p))) {
        fired.add(String(p));
        throw new Error("injected write failure");
      }
      return orig.atomicWriteFile(p, content, enc as BufferEncoding);
    }),
  };
});

const fired = new Set<string>();

const { applyPatchTool } = await import("../src/applyPatch.js");

function patchCtx(dir: string, store: FileObservationStore): ToolContext {
  return {
    cwd: dir,
    artifact: async () => "art_test",
    readArtifact: async () => "",
    observeFile: (p, s, h) => store.observe(p, s, h),
    checkFileFresh: (p, s, h, opts) => store.checkFresh(p, s, h, opts),
    reobserveFile: (p, s, h) => store.reobserveAfterWrite(p, s, h),
  } as unknown as ToolContext;
}

describe("apply_patch transactional commit", () => {
  it("advertises the rollback contract in its tool description", () => {
    expect(applyPatchTool.description).toMatch(/no writes if any hunk fails/i);
    expect(applyPatchTool.description).toMatch(/rolls every touched path back if a mid-commit write fails/i);
  });

  it("removes already-added files when a later add fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-ap-tx-add-"));
    mkdirSync(join(dir, "FAILME_now_dir"), { recursive: true });
    const store = new FileObservationStore();
    const patch = `*** Begin Patch
*** Add File: first.txt
+hello
*** Add File: FAILME_target.txt
+never written anyway — but dir collision is not needed; mock fires on name
*** End Patch`;
    const res = await applyPatchTool.execute({ patch }, patchCtx(dir, store));
    expect(res.isError).toBe(true);
    expect(res.content).toContain("rollback complete");
    expect(existsSync(join(dir, "first.txt"))).toBe(false);
  });

  it("restores original bytes of an already-committed update when a later write fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-ap-tx-upd-"));
    writeFileSync(join(dir, "a.js"), "const a = 1;\n");
    writeFileSync(join(dir, "FAILME_b.js"), "const b = 1;\n");
    const store = new FileObservationStore();
    const ctx = patchCtx(dir, store);
    // read both files first so the write baseline passes
    await readFileTool.execute({ path: join(dir, "a.js") }, ctx);
    await readFileTool.execute({ path: join(dir, "FAILME_b.js") }, ctx);
    const patch = `*** Begin Patch
*** Update File: a.js
@@
-const a = 1;
+const a = 2;
*** Update File: FAILME_b.js
@@
-const b = 1;
+const b = 2;
*** End Patch`;
    const res = await applyPatchTool.execute({ patch }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("rollback complete");
    // a.js committed as +2 then rolled back to the original bytes
    expect(readFileSync(join(dir, "a.js"), "utf-8")).toBe("const a = 1;\n");
    expect(readFileSync(join(dir, "FAILME_b.js"), "utf-8")).toBe("const b = 1;\n");
  });

  it("keeps the success path byte-identical (no rollback noise)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-ap-tx-ok-"));
    const store = new FileObservationStore();
    const patch = `*** Begin Patch
*** Add File: clean.txt
+done
*** End Patch`;
    const res = await applyPatchTool.execute({ patch }, patchCtx(dir, store));
    expect(res.isError).toBeUndefined();
    expect(res.content).not.toContain("rollback");
    expect(readFileSync(join(dir, "clean.txt"), "utf-8")).toContain("done");
  });
});

describe("runPatchRollback delete restoration (unit)", () => {
  it("restores bytes of files deleted before the failure point", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-ap-tx-del-"));
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "precious original bytes\n");
    // Simulate the commit having already deleted the file, then rolling back.
    const { capturePatchRollback, runPatchRollback } = await import("../src/patchRollback.js");
    const entries = await capturePatchRollback([{ absPath: victim }]);
    const { rmSync } = await import("node:fs");
    rmSync(victim);
    expect(existsSync(victim)).toBe(false);
    const note = await runPatchRollback(entries, []);
    expect(note).toContain("rollback complete");
    expect(readFileSync(victim, "utf-8")).toBe("precious original bytes\n");
  });

  it("reports uncertain paths honestly when restoration itself fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-ap-tx-unc-"));
    const { runPatchRollback } = await import("../src/patchRollback.js");
    // Entry for a path whose parent no longer exists and cannot be written —
    // use a path inside a file (not a dir) so the write must fail.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "file not dir");
    const impossible = join(blocker, "child.txt");
    const note = await runPatchRollback([{ path: impossible, original: "x" }], []);
    expect(note).not.toContain("rollback complete");
    expect(note).toContain("INCOMPLETE");
    expect(note).toContain("manual inspection");
  });
});
