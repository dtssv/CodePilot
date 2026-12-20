// Memory entry bodies must be hard-capped at the write entry. Memory is a
// digest store: an extraction bug or runaway writer must not be able to
// persist unbounded bodies that every future recall/index rebuild then
// pays for. Overlong entries are truncated with an explicit marker so the
// stored content is self-describing.

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeAdHocMemoryNote, writeAutoMemoryNote } from "../src/autoMemory.ts";

let scratch = "";
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "memory-cap-test-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const enabled = () => ({ enabled: true, rootDir: scratch });

describe("memory entry hard cap", () => {
  it("stores under-cap bodies verbatim in notes", async () => {
    const id = await writeAdHocMemoryNote(
      scratch,
      { category: "project", summary: "small note", body: "short body" },
      enabled(),
    );
    expect(id).not.toBe("");
    const memDir = join(scratch, (await readdir(scratch))[0]);
    const notesDir = join(memDir, "notes");
    const files = await readdir(notesDir);
    const text = await readFile(join(notesDir, files[0]), "utf-8");
    expect(text).toContain("short body");
    expect(text).not.toContain("memory entry cap");
  });

  it("truncates overlong note bodies with an explicit marker", async () => {
    const big = "x".repeat(64 * 1024);
    const id = await writeAdHocMemoryNote(
      scratch,
      { category: "project", summary: "huge note", body: big },
      enabled(),
    );
    expect(id).not.toBe("");
    const memDir = join(scratch, (await readdir(scratch))[0]);
    const notesDir = join(memDir, "notes");
    const files = await readdir(notesDir);
    const text = await readFile(join(notesDir, files[0]), "utf-8");
    expect(text.length).toBeLessThan(16 * 1024);
    expect(text).toContain("memory entry cap");
    expect(text).not.toContain(big);
  });

  it("truncates overlong topic bodies in writeAutoMemory", async () => {
    const bigLines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    const id = await writeAutoMemoryNote(
      scratch,
      { category: "project", summary: "huge topic entry", body: bigLines },
      enabled(),
    );
    expect(id).not.toBe("");
    // Topic bodies land in a canonical topic file.
    const memDir = join(scratch, (await readdir(scratch))[0]);
    const topics = (await readdir(memDir)).filter((f) => f.endsWith(".md") && f !== "MEMORY.md" && f !== "memory_summary.md");
    expect(topics.length).toBeGreaterThan(0);
    const text = await readFile(join(memDir, topics[0]), "utf-8");
    expect(text).toContain("memory entry cap");
    expect(text).not.toContain("line 1999");
  });

  it("caps by lines even when bytes stay small", async () => {
    const manyLines = Array.from({ length: 1000 }, () => "ab").join("\n");
    const id = await writeAdHocMemoryNote(
      scratch,
      { category: "user", summary: "many tiny lines", body: manyLines },
      enabled(),
    );
    const memDir = join(scratch, (await readdir(scratch))[0]);
    const notesDir = join(memDir, "notes");
    const files = await readdir(notesDir);
    const text = await readFile(join(notesDir, files[0]), "utf-8");
    expect(text).toContain("memory entry cap");
  });
});
