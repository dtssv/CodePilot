// Memory file listing and deletion for user-facing management surfaces.

import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { autoMemoryDir, MEMORY_SUMMARY_NAME, NOTES_DIRNAME, rebuildAutoMemoryIndex } from "./autoMemory.js";
import { projectMemoryPath, USER_MEMORY_PATH } from "./memory.js";

export type MemoryFileScope = "project" | "user" | "progressive";

export interface MemoryFileInfo {
  scope: MemoryFileScope;
  /** Display name: `MEMORY.md` for project/user, topic filename or `notes/<file>` for progressive. */
  name: string;
  size: number;
  updatedAt: number;
  preview: string;
}

async function describe(scope: MemoryFileScope, name: string, path: string): Promise<MemoryFileInfo | null> {
  try {
    // lstat keeps symlinked entries out of the listing preview/delete surface.
    const st = await lstat(path);
    if (!st.isFile()) return null;
    const text = await readFile(path, "utf-8");
    return {
      scope,
      name,
      size: st.size,
      updatedAt: st.mtimeMs,
      preview: text.slice(0, 600),
    };
  } catch {
    return null;
  }
}

function topicNameValid(name: string): boolean {
  return /^[A-Za-z0-9_.-]+\.md$/.test(name) && name !== "MEMORY.md" && name !== MEMORY_SUMMARY_NAME && !name.includes("..");
}

function noteNameValid(name: string): boolean {
  const base = name.slice(`${NOTES_DIRNAME}/`.length);
  return /^[A-Za-z0-9_.-]+\.md$/.test(base) && !base.includes("..");
}

/** Files under this project's progressive memory directory (topic bodies and inbox notes). */
export async function listMemoryFiles(cwd: string): Promise<MemoryFileInfo[]> {
  const out: MemoryFileInfo[] = [];
  const project = await describe("project", "MEMORY.md", projectMemoryPath(cwd));
  if (project) out.push(project);
  const user = await describe("user", "MEMORY.md", USER_MEMORY_PATH);
  if (user) out.push(user);
  const dir = autoMemoryDir(cwd);
  try {
    const entries = await readdir(dir);
    for (const name of entries.sort()) {
      if (!topicNameValid(name)) continue;
      const info = await describe("progressive", name, join(dir, name));
      if (info) out.push(info);
    }
  } catch {
    /* no progressive memory yet */
  }
  try {
    const notes = await readdir(join(dir, NOTES_DIRNAME));
    for (const file of notes.sort()) {
      if (!noteNameValid(`${NOTES_DIRNAME}/${file}`)) continue;
      const name = `${NOTES_DIRNAME}/${file}`;
      const info = await describe("progressive", name, join(dir, NOTES_DIRNAME, file));
      if (info) out.push(info);
    }
  } catch {
    /* no inbox notes */
  }
  return out;
}

/** Delete one project/user memory file or progressive topic/note. Rejects
 * traversal and unknown files. Returns whether a file was removed. */
export async function deleteMemoryFile(cwd: string, scope: MemoryFileScope, name: string): Promise<boolean> {
  if (scope === "project") {
    if (name !== "MEMORY.md") throw new Error("invalid memory file name");
    return unlinkIfPresent(projectMemoryPath(cwd));
  }
  if (scope === "user") {
    if (name !== "MEMORY.md") throw new Error("invalid memory file name");
    return unlinkIfPresent(USER_MEMORY_PATH);
  }
  if (scope === "progressive") {
    const dir = autoMemoryDir(cwd);
    let target: string;
    if (name.startsWith(`${NOTES_DIRNAME}/`)) {
      if (!noteNameValid(name)) throw new Error("invalid memory note name");
      target = join(dir, NOTES_DIRNAME, basename(name));
    } else {
      if (!topicNameValid(name)) throw new Error("invalid memory topic name");
      target = join(dir, name);
    }
    const removed = await unlinkIfPresent(target);
    if (removed) await rebuildAutoMemoryIndex(dir, cwd).catch(() => undefined);
    return removed;
  }
  throw new Error("invalid memory scope");
}

async function unlinkIfPresent(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
