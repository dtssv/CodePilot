// Skill archive extraction: format dispatch plus the post-extraction escape
// scan. Extractor path sanitization is uneven across platforms, so the scan is
// part of the extraction contract, not an optional extra.

import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function archiveKind(filename: string): "zip" | "7z" | "tar" | "tgz" | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tgz";
  if (lower.endsWith(".tar")) return "tar";
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".7z")) return "7z";
  return null;
}

/** Extractor path sanitization is not uniform across platforms and binaries
 * (p7zip in particular has a zip-slip CVE history), so after extraction verify
 * the tree: no symlink inside dest may resolve outside it. A member written
 * outside dest outright is the extractor's own failure to sanitize — nothing
 * remains in dest to detect — but symlink write-through chains are exactly
 * the shape that survives sanitizers, and they are fully detectable here. */
export async function assertNoEscapingSymlinks(dest: string): Promise<void> {
  const realDest = await realpath(dest);
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await realpath(p).catch(() => null);
        if (target !== null && target !== realDest && !target.startsWith(realDest + sep)) {
          throw new Error(`archive member "${p.slice(realDest.length + 1)}" links outside the extraction target`);
        }
      } else if (entry.isDirectory()) {
        await walk(p);
      }
    }
  }
  await walk(realDest);
}

async function extractArchiveInner(archivePath: string, dest: string, kind: string): Promise<void> {
  if (kind === "zip") {
    await execFileAsync("unzip", ["-o", "-q", archivePath, "-d", dest], {
      timeout: 120_000,
    });
    return;
  }
  if (kind === "tgz") {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", dest], {
      timeout: 120_000,
    });
    return;
  }
  if (kind === "tar") {
    await execFileAsync("tar", ["-xf", archivePath, "-C", dest], {
      timeout: 120_000,
    });
    return;
  }
  if (kind === "7z") {
    for (const bin of ["7z", "7zz", "bsdtar"] as const) {
      try {
        if (bin === "bsdtar") {
          await execFileAsync(bin, ["-xf", archivePath, "-C", dest], {
            timeout: 120_000,
          });
        } else {
          await execFileAsync(bin, ["x", `-o${dest}`, "-y", archivePath], {
            timeout: 120_000,
          });
        }
        return;
      } catch {
        /* try next */
      }
    }
    throw new Error("无法解压 .7z：请安装 7z / 7zz，或改用 .zip");
  }
  throw new Error(`不支持的压缩格式：${kind}`);
}

export async function extractArchive(archivePath: string, dest: string, kind: string): Promise<void> {
  await extractArchiveInner(archivePath, dest, kind);
  await assertNoEscapingSymlinks(dest);
}
