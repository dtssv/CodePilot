/**
 * Skill installation from archives / remote sources: extract, validate the
 * SKILL.md tree, copy into the user skills dir with overwrite detection.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { assertInstallName, installChildPath } from "@codepilot/platform/installName.js";
import { promisify } from "node:util";
import { archiveKind, extractArchive } from "./skillArchive.js";
import { defaultSkillsDir } from "./skillManage.js";

const execFileAsync = promisify(execFile);

let skillInstallCrashAt: string | undefined;

export function _setSkillInstallCrashForTests(point?: string): void {
  skillInstallCrashAt = point;
}

function crashIf(point: string): void {
  if (skillInstallCrashAt === point) throw new Error(`skill install crash at ${point}`);
}

async function userSkillInstalled(name: string, skillsDir?: string): Promise<boolean> {
  try {
    await access(join(skillsDir ?? defaultSkillsDir(), name, "SKILL.md"));
    return true;
  } catch {
    return false;
  }
}

async function walkSkillMd(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 6) return;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "__MACOSX") continue;
    const full = join(dir, name);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      await walkSkillMd(full, out, depth + 1);
    } else if (st.isFile() && name === "SKILL.md") {
      out.push(full);
    }
  }
}

function skillNameFromMarkdown(md: string, fallback: string): string {
  const m = md.match(/^---\s*\n([\s\S]*?)\n---/);
  if (m) {
    const nameLine = (m[1] ?? "").match(/^name:\s*(.+)$/m);
    if (nameLine) {
      const n = (nameLine[1] ?? "").trim().replace(/^["']|["']$/g, "");
      if (n) return n.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
    }
  }
  return fallback;
}

export interface InstallSkillArchiveResult {
  names: string[];
  replaced: string[];
  skillPaths: string[];
  message: string;
}

/**
 * Install skill(s) from a uploaded archive (.zip / .7z / .tar / .tar.gz).
 * Finds every SKILL.md, copies its parent folder into ~/.codepilot/skills/<name>/,
 * replacing an existing skill of the same name.
 */
export async function installSkillFromArchive(
  input: { filename: string; dataBase64: string },
  opts?: { skillsDir?: string },
): Promise<InstallSkillArchiveResult> {
  const filename = (input.filename || "skill.zip").trim();
  const kind = archiveKind(filename);
  if (!kind) {
    throw new Error("仅支持 .zip、.7z、.tar、.tar.gz / .tgz");
  }
  const raw = input.dataBase64?.trim();
  if (!raw) throw new Error("空文件");
  const buf = Buffer.from(raw.replace(/^data:[^;]+;base64,/, ""), "base64");
  if (buf.length === 0) throw new Error("空文件");
  if (buf.length > 40 * 1024 * 1024) throw new Error("压缩包过大（上限 40MB）");

  const work = await mkdtemp(join(tmpdir(), "cp-skill-"));
  const archivePath = join(work, basename(filename).replace(/[^\w.-]+/g, "_") || `skill${extname(filename)}`);
  const extractDir = join(work, "out");
  try {
    await writeFile(archivePath, buf);
    await mkdir(extractDir, { recursive: true });
    await extractArchive(archivePath, extractDir, kind);

    return await installSkillsFromExtractedTree(extractDir, opts?.skillsDir);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Copy every SKILL.md folder found under `extractDir` into the skills root,
 * replacing any existing skill of the same name. Shared by the archive-upload
 * and remote-source install vectors so both derive names, dedup and report
 * identically. Throws when the tree contains no SKILL.md (not a skill package).
 */
async function installSkillsFromExtractedTree(extractDir: string, skillsDir?: string): Promise<InstallSkillArchiveResult> {
  const skillMds: string[] = [];
  await walkSkillMd(extractDir, skillMds);
  if (skillMds.length === 0) {
    throw new Error("来源内未找到 SKILL.md");
  }

  const root = skillsDir ?? defaultSkillsDir();
  await mkdir(root, { recursive: true });
  const names: string[] = [];
  const replaced: string[] = [];
  const skillPaths: string[] = [];

  for (const mdPath of skillMds) {
    const folder = join(mdPath, "..");
    const md = await readFile(mdPath, "utf-8");
    const fallback = basename(folder) || "skill";
    const name = assertInstallName(skillNameFromMarkdown(md, fallback));
    const dest = await installChildPath(root, name);
    const existed = await userSkillInstalled(name, root);
    const staging = `${dest}.staging-${process.pid}`;
    const backup = `${dest}.bak-${process.pid}`;
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await cp(folder, staging, { recursive: true });
    if (!existsSync(join(staging, "SKILL.md"))) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`staged skill ${name} has no SKILL.md`);
    }
    try {
      if (existed) {
        await rename(dest, backup);
        crashIf("backed-up");
      }
      await rename(staging, dest);
      crashIf("switched");
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    } catch (err) {
      if (existed) {
        try {
          await access(backup);
          await rm(dest, { recursive: true, force: true }).catch(() => undefined);
          await rename(backup, dest);
        } catch {
          /* backup missing — leave whatever is on disk */
        }
      }
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    names.push(name);
    skillPaths.push(join(dest, "SKILL.md"));
    if (existed) replaced.push(name);
  }

  const unique = [...new Set(names)];
  return {
    names: unique,
    replaced: [...new Set(replaced)],
    skillPaths,
    message: replaced.length > 0 ? `已安装技能：${unique.join(", ")}（替换：${[...new Set(replaced)].join(", ")}）` : `已安装技能：${unique.join(", ")}`,
  };
}

/** Whether a source string is a remote URL / git URL rather than a local path. */
function isRemoteSkillSource(source: string): boolean {
  return (
    source.startsWith("http://") || source.startsWith("https://") || source.startsWith("git@") || source.startsWith("git://") || source.startsWith("ssh://")
  );
}

/**
 * Install skill(s) from a SOURCE — a git repo URL, a downloadable archive URL,
 * or a local directory / archive path. This mirrors CodePilot's own plugin
 * install vector (`installPlugin` in `plugins.ts`) so the two feel the same:
 *
 * - `https://…/repo.git`, `git@…`, `git://…`, `ssh://…`, or any `https://…`
 *   that does not end in a known archive extension → `git clone --depth 1`.
 * - `https://…/pack.zip|.tar|.tar.gz|.tgz|.7z` → download the bytes and extract
 *   through the same archive path as an uploaded archive.
 * - A local directory → copy its tree.
 * - A local archive file → extract it.
 *
 * Every discovered SKILL.md folder is installed into the skills root. Unlike
 * `installPlugin`, remote fetches run through the normal network path (not the
 * sandbox): skill install is an explicit, host-initiated Settings action, the
 * same trust level as uploading an archive.
 */
export async function installSkillFromSource(source: string, opts?: { skillsDir?: string }): Promise<InstallSkillArchiveResult> {
  const src = (source || "").trim();
  if (!src) throw new Error("空来源");

  const work = await mkdtemp(join(tmpdir(), "cp-skill-src-"));
  const extractDir = join(work, "out");
  try {
    await mkdir(extractDir, { recursive: true });

    if (isRemoteSkillSource(src)) {
      const kind = archiveKind(src);
      if (kind) {
        // Remote archive: download the bytes, then extract like an upload.
        const res = await globalThis.fetch(src);
        if (!res.ok) {
          throw new Error(`下载失败：${res.status} ${res.statusText}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new Error("空文件");
        if (buf.length > 40 * 1024 * 1024) throw new Error("压缩包过大（上限 40MB）");
        const archivePath = join(work, basename(src).replace(/[^\w.-]+/g, "_") || `skill${extname(src)}`);
        await writeFile(archivePath, buf);
        await extractArchive(archivePath, extractDir, kind);
      } else {
        // Remote repo: shallow clone. `--depth 1` keeps it cheap; 120s cap
        // matches the archive extraction timeout.
        await execFileAsync("git", ["clone", "--depth", "1", src, extractDir], {
          timeout: 120_000,
        });
      }
    } else {
      // Local path: a directory tree or an archive file.
      const abs = isAbsolute(src) ? src : resolve(process.cwd(), src);
      if (!existsSync(abs)) throw new Error(`来源不存在：${abs}`);
      const kind = archiveKind(abs);
      if (kind) {
        await extractArchive(abs, extractDir, kind);
      } else {
        await cp(abs, extractDir, { recursive: true });
      }
    }

    return await installSkillsFromExtractedTree(extractDir, opts?.skillsDir);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
