/**
 * Workspace filesystem handlers: list/browse/read/write/stat/resolve/search/watch.
 * Split from handlers/workspace.ts.
 */

import { readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { maybeDownsampleImage, mediaTypeForImageBuffer } from "@codepilot/core";
import { parseReference } from "../../paths.js";
import { ErrorCode, RpcError } from "../../rpc.js";
import { WORKSPACE_MAX_BYTES, assertInitialized, workspacePath, type ServerContext } from "../context.js";
import {
  type WorkspaceBrowseParams,
  type WorkspaceBrowseResult,
  type WorkspaceChangedParams,
  type WorkspaceEntry,
  type WorkspaceListParams,
  type WorkspaceListResult,
  type WorkspacePickFolderResult,
  type WorkspaceReadParams,
  type WorkspaceReadResult,
  type WorkspaceResolveParams,
  type WorkspaceResolveResult,
  type WorkspaceSearchParams,
  type WorkspaceSearchResult,
  type WorkspaceStatParams,
  type WorkspaceStatResult,
  type WorkspaceWatchParams,
  type WorkspaceWatchResult,
  type WorkspaceWriteParams,
  type WorkspaceWriteResult,
} from "../wireTypes.js";
import { execFileAsync } from "./workspaceShared.js";

/** One level of `abs`, with entry paths expressed relative to the workspace
 * root (`rel` is the directory's own workspace-relative path). Shared by
 * workspace/list and the directory case of workspace/read so both list a
 * folder identically. */
async function readDirEntries(abs: string, rel: string): Promise<WorkspaceEntry[]> {
  const entries: WorkspaceEntry[] = [];
  for (const name of await readdir(abs)) {
    const child = join(abs, name);
    const info = await stat(child).catch(() => null);
    if (!info) continue; // dangling symlink / raced removal
    entries.push({
      name,
      path: join(rel, name).replaceAll("\\", "/"),
      kind: info.isDirectory() ? "directory" : "file",
      size: info.isFile() ? info.size : undefined,
    });
  }
  entries.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
  return entries;
}

export async function handleWorkspaceList(ctx: ServerContext, params: WorkspaceListParams): Promise<WorkspaceListResult> {
  assertInitialized(ctx);
  const target = workspacePath(ctx, params.path, params.cwd);
  return {
    path: target.rel,
    entries: await readDirEntries(target.abs, target.rel),
  };
}

/** Open a native folder chooser on the machine running `codepilot serve`. */
export async function handleWorkspacePickFolder(): Promise<WorkspacePickFolderResult> {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      const { stdout } = await execFileAsync("osascript", ["-e", 'POSIX path of (choose folder with prompt "Open workspace")']);
      const path = stdout.trim().replace(/\/+$/, "");
      return { path: path || null, supported: true };
    }
    if (platform === "linux") {
      try {
        const { stdout } = await execFileAsync("zenity", ["--file-selection", "--directory", "--title=Open workspace"]);
        const path = stdout.trim().replace(/\/+$/, "");
        return { path: path || null, supported: true };
      } catch {
        const { stdout } = await execFileAsync("kdialog", ["--getexistingdirectory", homedir(), "--title", "Open workspace"]);
        const path = stdout.trim().replace(/\/+$/, "");
        return { path: path || null, supported: true };
      }
    }
    if (platform === "win32") {
      const script =
        "Add-Type -AssemblyName System.Windows.Forms; " +
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog; " +
        "$d.Description = 'Open workspace'; " +
        "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }";
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", script]);
      const path = stdout.trim().replace(/\/+$/, "");
      return { path: path || null, supported: true };
    }
  } catch {
    // Cancel or missing dialog tool — fall through to in-app browser.
    return { path: null, supported: true };
  }
  return { path: null, supported: false };
}

export async function handleWorkspaceBrowse(ctx: ServerContext, params: WorkspaceBrowseParams): Promise<WorkspaceBrowseResult> {
  assertInitialized(ctx);
  const home = homedir();
  const roots = [
    { label: "Home", path: home },
    { label: "Serve cwd", path: resolve(ctx.defaultCwd) },
    { label: "/", path: "/" },
  ];
  const requested = (params.path ?? home).trim() || home;
  const abs = resolve(requested);
  const info = await stat(abs).catch(() => null);
  if (!info?.isDirectory()) {
    throw new RpcError(ErrorCode.InvalidRequest, `not a directory: ${abs}`);
  }
  const entries: WorkspaceBrowseResult["entries"] = [];
  for (const name of await readdir(abs)) {
    if (name.startsWith(".")) continue;
    const child = join(abs, name);
    const childInfo = await stat(child).catch(() => null);
    if (!childInfo) continue;
    entries.push({
      name,
      path: child,
      kind: childInfo.isDirectory() ? "directory" : "file",
    });
  }
  entries.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
  const parent = abs === "/" ? undefined : dirname(abs);
  return { path: abs, parent, entries, roots };
}

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

export async function handleWorkspaceRead(ctx: ServerContext, params: WorkspaceReadParams): Promise<WorkspaceReadResult> {
  assertInitialized(ctx);
  const target = workspacePath(ctx, params.path, params.cwd, {
    allowOutside: true,
  });
  let abs = target.abs;
  let rel = target.rel;
  // A folder is a legitimate preview target (transcript links cite directories
  // like `apps/web/src`). Reading one would throw EISDIR, so answer with its
  // listing instead and let the client render that.
  const info = await stat(abs).catch(() => null);
  if (info?.isDirectory()) {
    return {
      path: rel,
      content: "",
      size: 0,
      hash: "",
      truncated: false,
      kind: "directory",
      entries: await readDirEntries(abs, rel),
    };
  }
  let data: Buffer;
  try {
    data = await readFile(abs);
  } catch (err) {
    // The path didn't resolve. Common case: the model referenced a file by a
    // bare name or repo-relative path. Search the workspace for a file whose
    // path ends with the requested suffix and open the shallowest match.
    // Only for not-found; other errors propagate.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const root = resolve(params.cwd && params.cwd.trim() ? params.cwd : ctx.defaultCwd);
    const found = await resolveByBasename(root, params.path);
    if (!found) throw err;
    abs = found;
    rel = (relative(root, abs) || abs).replaceAll("\\", "/");
    data = await readFile(abs);
  }
  const truncated = data.byteLength > WORKSPACE_MAX_BYTES;
  const slice = data.subarray(0, WORKSPACE_MAX_BYTES);
  const hash = createHash("sha256").update(data).digest("hex");
  const ext = rel.includes(".") ? rel.slice(rel.lastIndexOf(".")).toLowerCase() : "";
  const mediaType = IMAGE_EXT_MIME[ext];
  if (mediaType) {
    // Images over the cap are downscaled, not byte-truncated: a cut base64
    // payload decodes to a corrupt image, while a resized one still previews.
    // When no host downsampler is available, fall back to the truncated slice.
    if (truncated) {
      const scaled = await maybeDownsampleImage(data, rel, WORKSPACE_MAX_BYTES);
      if (scaled.downscaled) {
        return {
          path: rel,
          content: scaled.buf.toString("base64"),
          size: data.byteLength,
          hash,
          truncated: false,
          encoding: "base64",
          mediaType: mediaTypeForImageBuffer(scaled.buf, mediaType),
        };
      }
    }
    return {
      path: rel,
      content: slice.toString("base64"),
      size: data.byteLength,
      hash,
      truncated,
      encoding: "base64",
      mediaType,
    };
  }
  return {
    path: rel,
    content: slice.toString("utf8"),
    size: data.byteLength,
    hash,
    truncated,
    encoding: "utf8",
  };
}

/** Resolve a (possibly bare / relative) path to an absolute one the host
 * should open. Direct join first; on miss falls back to the workspace basename
 * search. Source of truth for "turn a referenced path into something openable". */
export async function handleWorkspaceResolve(ctx: ServerContext, params: WorkspaceResolveParams): Promise<WorkspaceResolveResult> {
  assertInitialized(ctx);
  const root = resolve(params.cwd && params.cwd.trim() ? params.cwd : ctx.defaultCwd);
  const target = workspacePath(ctx, params.path, params.cwd, {
    allowOutside: true,
  });
  const direct = await stat(target.abs)
    .then(() => true)
    .catch(() => false);
  if (direct) {
    return { path: target.rel, absolute: target.abs, exists: true };
  }
  const found = await resolveByBasename(root, params.path);
  if (found) {
    return {
      path: (relative(root, found) || found).replaceAll("\\", "/"),
      absolute: found,
      exists: true,
    };
  }
  // Nothing matched: hand back the best-effort join so the caller can still
  // decide what to do (and show a sensible path), but mark it non-existent.
  return { path: target.rel, absolute: target.abs, exists: false };
}

/** Directory names the basename fallback never walks: VCS metadata, package
 * stores, build output and caches. A root-level `.pnpm-store` alone can hold
 * more entries than the visit budget, which starved the rest of the tree and
 * made a valid bare-name preview report ENOENT. Kept in step with the core
 * search walker (`DEFAULT_IGNORED_DIRS`) so preview and glob agree on noise. */
const RESOLVE_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".pnpm-store",
  ".yarn",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".idea",
  ".gradle",
  ".codepilot",
]);

interface WorkspaceFileRecord {
  abs: string;
  rel: string;
  base: string;
}

interface WorkspaceFileIndex {
  at: number;
  files: WorkspaceFileRecord[];
}

/** Short TTL so a burst of transcript path lookups shares one tree walk,
 * while a file the agent just wrote still becomes resolvable promptly. */
const WORKSPACE_FILE_INDEX_TTL_MS = 3_000;
const workspaceFileIndex = new Map<string, WorkspaceFileIndex>();
const workspaceFileIndexInflight = new Map<string, Promise<WorkspaceFileRecord[]>>();

async function walkWorkspaceFiles(root: string): Promise<WorkspaceFileRecord[]> {
  const files: WorkspaceFileRecord[] = [];
  let visited = 0;
  const MAX_VISIT = 20_000;
  const queue: string[] = [root];
  for (let i = 0; i < queue.length; i++) {
    if (visited >= MAX_VISIT) break;
    const dir = queue[i]!;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (visited >= MAX_VISIT) break;
      if (RESOLVE_IGNORED_DIRS.has(name)) continue;
      const abs = join(dir, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(abs);
      } catch {
        continue;
      }
      visited++;
      if (info.isDirectory()) {
        queue.push(abs);
      } else if (info.isFile()) {
        files.push({
          abs,
          rel: relative(root, abs).replace(/\\/g, "/"),
          base: name,
        });
      }
    }
  }
  return files;
}

async function workspaceFiles(root: string): Promise<WorkspaceFileRecord[]> {
  const hit = workspaceFileIndex.get(root);
  if (hit && Date.now() - hit.at < WORKSPACE_FILE_INDEX_TTL_MS) return hit.files;
  const pending = workspaceFileIndexInflight.get(root);
  if (pending) return pending;
  const task = walkWorkspaceFiles(root)
    .then((files) => {
      workspaceFileIndex.set(root, { at: Date.now(), files });
      return files;
    })
    .finally(() => {
      workspaceFileIndexInflight.delete(root);
    });
  workspaceFileIndexInflight.set(root, task);
  return task;
}

/** Best-effort fallback: search the workspace for a file whose path ends with
 * the requested suffix, returning the shallowest unique match. Returns null on
 * no match or ambiguity. Skips noise dirs; stays inside `root`. */
async function resolveByBasename(root: string, requested: string | undefined): Promise<string | null> {
  if (!requested) return null;
  const want = parseReference(requested)
    .path.replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
  if (!want || want.includes("..")) return null;
  const base = want.split("/").pop() ?? want;
  if (!base) return null;
  // Candidates ranked by: exact relative-suffix match first, then basename;
  // within a rank, shallowest path. The walk is cached briefly so opening a
  // transcript that mentions many paths does not restat the tree per mention.
  const files = await workspaceFiles(root);
  const suffixMatches: string[] = [];
  const baseMatches: string[] = [];
  for (const file of files) {
    if (file.rel === want || file.rel.endsWith(`/${want}`)) suffixMatches.push(file.abs);
    else if (file.base === base) baseMatches.push(file.abs);
  }
  const pick = (list: string[]): string | null => {
    if (list.length === 0) return null;
    // Shallowest path wins (closest to the workspace root is the likeliest
    // intended file); ties broken by locale order for determinism.
    return [...list].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0]!;
  };
  return pick(suffixMatches) ?? pick(baseMatches);
}

export async function handleWorkspaceSearch(ctx: ServerContext, params: WorkspaceSearchParams): Promise<WorkspaceSearchResult> {
  assertInitialized(ctx);
  const target = workspacePath(ctx, params.path, params.cwd);
  const root = target.abs;
  const rootInfo = await stat(root).catch(() => null);
  if (!rootInfo?.isDirectory()) {
    throw new RpcError(ErrorCode.InvalidRequest, `workspace search path is not a directory: ${target.rel}`);
  }
  const query = params.query.trim();
  if (!query) return { matches: [], truncated: false };
  const max = Math.min(Math.max(params.maxResults ?? 100, 1), 1000);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let stopped = false;
  async function walk(dir: string): Promise<void> {
    if (stopped) return;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git" || name === "node_modules" || name === ".codepilot") continue;
      const abs = join(dir, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(abs);
      } catch {
        continue;
      }
      if (info.isDirectory()) await walk(abs);
      else if (info.isFile() && info.size <= WORKSPACE_MAX_BYTES) {
        try {
          const text = await readFile(abs, "utf8");
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]!.toLowerCase().includes(query.toLowerCase())) {
              matches.push({
                path: relative(resolve(ctx.defaultCwd), abs).replaceAll("\\", "/"),
                line: i + 1,
                text: lines[i]!,
              });
              if (matches.length >= max) {
                stopped = true;
                break;
              }
            }
          }
        } catch {
          /* binary/unreadable files are skipped */
        }
      }
      if (stopped) return;
    }
  }
  await walk(root);
  return { matches, truncated: stopped };
}

export async function handleWorkspaceStat(ctx: ServerContext, params: WorkspaceStatParams): Promise<WorkspaceStatResult> {
  assertInitialized(ctx);
  const target = workspacePath(ctx, params.path, params.cwd, {
    allowOutside: true,
  });
  try {
    const info = await stat(target.abs);
    if (!info.isFile()) return { path: target.rel, exists: false, size: 0, hash: "" };
    const data = await readFile(target.abs);
    return {
      path: target.rel,
      exists: true,
      size: info.size,
      hash: createHash("sha256").update(data).digest("hex"),
      modifiedAt: info.mtimeMs,
    };
  } catch {
    return { path: target.rel, exists: false, size: 0, hash: "" };
  }
}

const WATCH_DEBOUNCE_MS = 150;

export function stopWatcher(ctx: ServerContext): void {
  const w = ctx.watcher;
  if (!w) return;
  ctx.watcher = undefined;
  if (w.debounce) clearTimeout(w.debounce);
  try {
    w.watcher.close();
  } catch {
    /* already closed */
  }
}

export async function handleWorkspaceWatch(ctx: ServerContext, params: WorkspaceWatchParams): Promise<WorkspaceWatchResult> {
  assertInitialized(ctx);
  stopWatcher(ctx);
  const target = workspacePath(ctx, params.path, params.cwd);
  const info = await stat(target.abs).catch(() => null);
  if (!info?.isDirectory()) {
    throw new RpcError(ErrorCode.InvalidRequest, `workspace watch path is not a directory: ${target.rel}`);
  }
  const root = resolve(ctx.defaultCwd);
  let watcher: FSWatcher;
  try {
    watcher = watch(target.abs, { recursive: true }, (kind, filename) => {
      if (!filename) return;
      const rel = relative(root, resolve(target.abs, filename)).replaceAll("\\", "/");
      if (!rel || rel.startsWith("..")) return;
      const top = rel.split("/")[0];
      if (top === ".git" || top === "node_modules" || top === ".codepilot") return;
      const entry = ctx.watcher;
      if (!entry) return;
      entry.kinds.add(kind === "rename" ? "rename" : "change");
      if (entry.debounce) clearTimeout(entry.debounce);
      entry.debounce = setTimeout(() => {
        entry.debounce = undefined;
        const kinds = Array.from(entry.kinds);
        entry.kinds.clear();
        void ctx.peer
          .notify<WorkspaceChangedParams>("workspace/changed", {
            path: entry.path,
            kinds,
          })
          .catch(() => {});
      }, WATCH_DEBOUNCE_MS);
    });
  } catch (err) {
    throw new RpcError(ErrorCode.InvalidRequest, `workspace watch unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entry = {
    watcher,
    kinds: new Set<"rename" | "change">(),
    path: target.rel,
  };
  ctx.watcher = entry;
  watcher.on("error", (err) => {
    // A broken watcher must not silently stop notifying: tell the client to
    // fall back to polling, then drop the watcher.
    if (ctx.watcher === entry) stopWatcher(ctx);
    void ctx.peer
      .notify<WorkspaceChangedParams>("workspace/changed", {
        path: target.rel,
        kinds: [],
        error: err instanceof Error ? err.message : String(err),
      })
      .catch(() => {});
  });
  return { watching: true, path: target.rel };
}

export async function handleWorkspaceWrite(ctx: ServerContext, params: WorkspaceWriteParams): Promise<WorkspaceWriteResult> {
  assertInitialized(ctx);
  const target = workspacePath(ctx, params.path, params.cwd);
  if (Buffer.byteLength(params.content, "utf8") > WORKSPACE_MAX_BYTES) {
    throw new RpcError(ErrorCode.InvalidRequest, "workspace file exceeds 512 KiB");
  }
  const current = await readFile(target.abs).catch(() => Buffer.alloc(0));
  const currentHash = createHash("sha256").update(current).digest("hex");
  if (params.expectedSize !== undefined && current.byteLength !== params.expectedSize) {
    throw new RpcError(ErrorCode.InvalidRequest, "file changed since it was loaded");
  }
  if (params.expectedHash !== undefined && currentHash !== params.expectedHash) {
    throw new RpcError(ErrorCode.InvalidRequest, "file changed since it was loaded");
  }
  const next = Buffer.from(params.content, "utf8");
  const hash = createHash("sha256").update(next).digest("hex");
  const temp = `${target.abs}.codepilot-${process.pid}-${Date.now()}.tmp`;
  await writeFile(temp, next, { mode: 0o600 });
  await rename(temp, target.abs);
  return { path: target.rel, size: next.byteLength, hash };
}
