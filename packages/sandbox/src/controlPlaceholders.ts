// Bind-mount and ACL backends can only carve a control path that already
// exists. A missing `.mcp.json` or `.codepilot` would otherwise be creatable
// inside the jail. Valid-empty placeholders are created for the life of the
// process so every later wrap sees the same objects; cleanup removes only the
// unchanged objects this module created.

import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

interface CreatedPlaceholder {
  kind: "file" | "dir";
  ino: number;
  size: number;
}

const FILE_PLACEHOLDER = "{}\n";

const created = new Map<string, CreatedPlaceholder>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    releaseControlPlaceholders();
  });
}

function placeholderKind(path: string): "file" | "dir" {
  return basename(path) === ".mcp.json" ? "file" : "dir";
}

/** Create missing control paths so an object-bound backend can carve them.
 * Throws when a placeholder cannot be created — the caller must fail closed. */
export function ensureControlPlaceholders(paths: readonly string[]): void {
  installExitHook();
  for (const path of paths) {
    if (existsSync(path)) continue;
    // A fictional or not-yet-created workspace has no parent to hold the
    // placeholder, and the jail cannot write a root that was never bound.
    if (!existsSync(dirname(path))) continue;
    const kind = placeholderKind(path);
    if (kind === "dir") {
      mkdirSync(path);
    } else {
      // mode 0o444 maps to the Windows READ_ONLY attribute, which blocks the
      // later unlink cleanup (and edits by the user); apply it on POSIX only.
      writeFileSync(path, FILE_PLACEHOLDER, {
        flag: "wx",
        ...(process.platform === "win32" ? {} : { mode: 0o444 }),
      });
    }
    const st = lstatSync(path);
    created.set(path, { kind, ino: st.ino, size: st.size });
  }
}

/** Remove placeholders this process created, and only while they are still
 * the same empty objects. A path the user or a host tool replaced is left. */
export function releaseControlPlaceholders(): void {
  for (const [path, meta] of created) {
    try {
      const st = lstatSync(path);
      if (st.ino !== meta.ino) continue;
      if (meta.kind === "file" && st.isFile() && st.size === meta.size) unlinkSync(path);
      else if (meta.kind === "dir" && st.isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
    } catch {
      /* already gone or replaced */
    }
  }
  created.clear();
}
