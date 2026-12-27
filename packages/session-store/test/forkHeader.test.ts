import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forkChainStampSync, forkParentIdSync, readSessionHeaderLineSync } from "../src/forkChain.js";

function writeSession(dir: string, id: string, parentId: string | undefined, bodyLines: number): void {
  const header = parentId
    ? JSON.stringify({
        type: "format",
        version: 1,
        forkedFrom: { sessionId: parentId },
      })
    : JSON.stringify({ type: "format", version: 1 });
  const lines = [header];
  for (let i = 0; i < bodyLines; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${i}`,
        role: "assistant",
        content: [{ type: "text", text: "x".repeat(200) }],
      }),
    );
  }
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
}

describe("fork header reads", () => {
  it("reads parent id from the header without depending on later events", () => {
    const dir = mkdtempSync(join(tmpdir(), "fork-header-"));
    try {
      writeSession(dir, "root", undefined, 40);
      writeSession(dir, "child", "root", 40);
      expect(readSessionHeaderLineSync(dir, "child")).toContain('"forkedFrom"');
      expect(forkParentIdSync(dir, "root")).toBeUndefined();
      expect(forkParentIdSync(dir, "child")).toBe("root");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("raises the child chain stamp when the parent mtime moves forward", () => {
    const dir = mkdtempSync(join(tmpdir(), "fork-stamp-"));
    try {
      writeSession(dir, "root", undefined, 8);
      writeSession(dir, "child", "root", 8);
      const past = new Date(Date.now() - 60_000);
      utimesSync(join(dir, "root.jsonl"), past, past);
      utimesSync(join(dir, "child.jsonl"), past, past);
      const stale = forkChainStampSync(dir, "child");
      const now = new Date();
      utimesSync(join(dir, "root.jsonl"), now, now);
      const stamp = forkChainStampSync(dir, "child");
      expect(stamp).toBeGreaterThan(stale);
      expect(stamp).toBeGreaterThanOrEqual(now.getTime() - 5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
