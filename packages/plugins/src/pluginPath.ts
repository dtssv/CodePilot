import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** Resolve a manifest-declared module path inside the plugin tree. Absolute
 * paths, drive/UNC prefixes, null bytes, and `..` escapes are rejected. */
export function resolvePluginRelativePath(pluginRoot: string, relativePath: string): string | null {
  if (!relativePath || relativePath.includes("\0")) return null;
  if (isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath) || relativePath.startsWith("\\\\") || relativePath.startsWith("//")) {
    return null;
  }
  const root = resolve(pluginRoot);
  const abs = resolve(root, relativePath);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return abs;
}

/** True when an existing path resolves (after symlinks) to a file inside the
 * plugin tree rather than escaping through a link. */
export function isPluginRealPathInside(pluginRoot: string, absPath: string): boolean {
  try {
    const root = realpathSync(pluginRoot);
    const target = realpathSync(absPath);
    const rel = relative(root, target);
    return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}
