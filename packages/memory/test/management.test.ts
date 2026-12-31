import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { autoMemoryDir, NOTES_DIRNAME } from "../src/autoMemory.js";
import { deleteMemoryFile, listMemoryFiles } from "../src/management.js";
import { projectMemoryPath } from "../src/memory.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "memory-manage-"));
  dirs.push(dir);
  return dir;
}

function put(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf-8");
}

describe("memory management", () => {
  it("lists project MEMORY.md, progressive topics, and inbox notes while skipping non-memory files", async () => {
    const cwd = makeCwd();
    put(projectMemoryPath(cwd), "project memory");
    const autoDir = autoMemoryDir(cwd);
    put(join(autoDir, "overview.md"), "overview body");
    put(join(autoDir, NOTES_DIRNAME, "inbox.md"), "inbox body");
    put(join(autoDir, "memory_summary.md"), "summary is internal");
    put(join(autoDir, "not-a-topic.txt"), "ignored");
    put(join(autoDir, "bad name.md"), "ignored");

    const entries = await listMemoryFiles(cwd);
    const names = entries.map((entry) => `${entry.scope}:${entry.name}`);
    expect(names).toContain("project:MEMORY.md");
    expect(names).toContain("progressive:overview.md");
    expect(names).toContain(`progressive:${NOTES_DIRNAME}/inbox.md`);
    expect(names).not.toContain("progressive:memory_summary.md");
    expect(names).not.toContain("progressive:not-a-topic.txt");
    expect(names).not.toContain("progressive:bad name.md");
    expect(entries.find((entry) => entry.name === "overview.md")?.preview).toBe("overview body");
  });

  it("deletes project, topic, and note files exactly once and rejects traversal", async () => {
    const cwd = makeCwd();
    const projectPath = projectMemoryPath(cwd);
    const topicPath = join(autoMemoryDir(cwd), "standards.md");
    const notePath = join(autoMemoryDir(cwd), NOTES_DIRNAME, "inbox.md");
    put(projectPath, "project");
    put(topicPath, "standards");
    put(notePath, "inbox");

    await expect(deleteMemoryFile(cwd, "project", "MEMORY.md")).resolves.toBe(true);
    await expect(deleteMemoryFile(cwd, "project", "MEMORY.md")).resolves.toBe(false);
    expect(existsSync(projectPath)).toBe(false);

    await expect(deleteMemoryFile(cwd, "progressive", "standards.md")).resolves.toBe(true);
    expect(existsSync(topicPath)).toBe(false);
    await expect(deleteMemoryFile(cwd, "progressive", `${NOTES_DIRNAME}/inbox.md`)).resolves.toBe(true);
    expect(existsSync(notePath)).toBe(false);

    await expect(deleteMemoryFile(cwd, "progressive", "../escape.md")).rejects.toThrow();
    await expect(deleteMemoryFile(cwd, "progressive", `${NOTES_DIRNAME}/../escape.md`)).rejects.toThrow();
    await expect(deleteMemoryFile(cwd, "project", "../MEMORY.md")).rejects.toThrow();
    await expect(deleteMemoryFile(cwd, "user", "../MEMORY.md")).rejects.toThrow();
    await expect(deleteMemoryFile(cwd, "progressive", "memory_summary.md")).rejects.toThrow();
  });
});
