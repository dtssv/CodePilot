import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {
  createSnapshotFromContents,
  listSnapshots,
  rewindToSnapshot,
} from "@codepilot/session-store/snapshots.js";

async function freshCwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cp-snaprw-"));
}

describe("rewindToSnapshot guards", () => {
  it("throws for an unknown snapshot id", async () => {
    const cwd = await freshCwd();
    try {
      await expect(rewindToSnapshot(cwd, "nope1234")).rejects.toThrow(/not found/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("skips malformed manifests in listSnapshots", async () => {
    const cwd = await freshCwd();
    try {
      const contents = new Map([[join(cwd, "a.txt"), Buffer.from("a")]]);
      await createSnapshotFromContents(cwd, contents, "good", { sessionId: "s" });
      const root = join(cwd, ".codepilot-probe-nonexistent");
      void root;
      // Write a corrupt snapshot dir next to the valid one.
      const { projectStatePath } = await import("@codepilot/paths/projectState.js");
      const corrupt = join(projectStatePath(cwd, "snapshots"), "corrupt1");
      mkdirSync(corrupt, { recursive: true });
      writeFileSync(join(corrupt, "manifest.json"), "{ not json", "utf-8");
      const listed = await listSnapshots(cwd, { sessionId: "s" });
      expect(listed).toHaveLength(1);
      expect(listed[0]!.label).toBe("good");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("treats a missing guard snapshot as unguarded and rewinds", async () => {
    const cwd = await freshCwd();
    try {
      const file = join(cwd, "f.txt");
      await writeFile(file, "original", "utf-8");
      const contents = new Map([[file, Buffer.from("original")]]);
      const id = await createSnapshotFromContents(cwd, contents, "base", { sessionId: "s" });
      await writeFile(file, "changed", "utf-8");
      const r = await rewindToSnapshot(cwd, id, { guardSnapshotId: "missing0" });
      expect(r.restored).toContain("f.txt");
      expect(r.diverged).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("refuses to delete a tombstone-tracked file the user reshaped after the guard", async () => {
    const cwd = await freshCwd();
    try {
      const file = join(cwd, "created.txt");
      // Target snapshot: file did not exist (tombstone).
      const target = await createSnapshotFromContents(
        cwd,
        new Map([[file, null]]),
        "before-create",
        { sessionId: "s" },
      );
      // Guard snapshot: file existed with the post-turn bytes.
      await writeFile(file, "agent-version", "utf-8");
      const guard = await createSnapshotFromContents(
        cwd,
        new Map([[file, Buffer.from("agent-version")]]),
        "after-create",
        { sessionId: "s" },
      );
      // User reshaped the file after the guard — deleting it would destroy work.
      await writeFile(file, "user-version", "utf-8");
      const r = await rewindToSnapshot(cwd, target, { guardSnapshotId: guard });
      expect(r.diverged).toContain("created.txt");
      expect(r.deleted).not.toContain("created.txt");
      expect(existsSync(file)).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reports divergence when the user deleted a file the guard expects", async () => {
    const cwd = await freshCwd();
    try {
      const file = join(cwd, "gone.txt");
      await writeFile(file, "v1", "utf-8");
      const target = await createSnapshotFromContents(
        cwd,
        new Map([[file, Buffer.from("v1")]]),
        "target",
        { sessionId: "s" },
      );
      const guard = await createSnapshotFromContents(
        cwd,
        new Map([[file, Buffer.from("v2")]]),
        "guard",
        { sessionId: "s" },
      );
      await rm(file);
      const r = await rewindToSnapshot(cwd, target, { guardSnapshotId: guard });
      expect(r.diverged).toContain("gone.txt");
      expect(r.restored).not.toContain("gone.txt");
      expect(existsSync(file)).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
