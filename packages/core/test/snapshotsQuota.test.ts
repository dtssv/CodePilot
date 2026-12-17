import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSnapshotFromContents,
  listSnapshots,
} from "@codepilot/session-store/snapshots.js";

describe("per-session snapshot quota", () => {
  it("pruning one session does not evict another session's snapshots", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cp-snap-"));
    try {
      const contents = new Map<string, Buffer | null>([
        [join(cwd, "a.txt"), Buffer.from("a")],
      ]);
      for (let i = 0; i < 3; i++) {
        await createSnapshotFromContents(cwd, contents, `a-${i}`, {
          sessionId: "session-a",
          maxSnapshots: 2,
        });
      }
      for (let i = 0; i < 2; i++) {
        await createSnapshotFromContents(cwd, contents, `b-${i}`, {
          sessionId: "session-b",
          maxSnapshots: 2,
        });
      }
      const a = await listSnapshots(cwd, { sessionId: "session-a" });
      const b = await listSnapshots(cwd, { sessionId: "session-b" });
      expect(a).toHaveLength(2);
      expect(b).toHaveLength(2);
      expect(a.every((s) => s.label.startsWith("a-"))).toBe(true);
      expect(b.every((s) => s.label.startsWith("b-"))).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
