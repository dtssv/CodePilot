// Long-session FTS coverage: before the char-cap fix, only the first 200
// message-bearing lines were indexed — a session whose unique content sat
// past that line was invisible to search. The parse reads the whole file
// regardless, so the line cap saved nothing while silently dropping coverage.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSessionIndex } from "@codepilot/session-store/derivedIndex.js";

function sessionLines(count: number, needleAt: number, needle: string): string {
  const rows: string[] = [];
  rows.push(JSON.stringify({ type: "format", version: 1 }));
  rows.push(JSON.stringify({ type: "cwd", cwd: "/tmp/project" }));
  for (let i = 0; i < count; i++) {
    const text = i === needleAt ? `unique token ${needle} deep in the transcript` : `ordinary turn ${i}`;
    rows.push(
      JSON.stringify({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text }],
        timestamp: i,
      }),
    );
    rows.push(
      JSON.stringify({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `reply ${i}` }],
        timestamp: i,
      }),
    );
  }
  return `${rows.join("\n")}\n`;
}

describe("derivedIndex FTS long-session coverage", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fts-long-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds content past the historical 200-line cap", async () => {
    const id = "sess_long";
    writeFileSync(join(dir, `${id}.jsonl`), sessionLines(150, 120, "zebra_needle"));
    const index = openSessionIndex(dir);
    expect(index, "better-sqlite3 should be available in tests").not.toBeNull();
    try {
      const hits = await index.search("zebra_needle");
      expect(hits.some((h) => h.id === id)).toBe(true);
    } finally {
      index.close();
    }
  });
});
