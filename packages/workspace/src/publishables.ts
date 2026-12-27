// Published artifacts: multi-file bundles (a page, a report, a small app)
// the agent assembles and the user opens in a browser. Files live under the
// shared data root and the local daemon serves them as-is; updates replace
// the whole bundle at the same id and URL, so iterating on a page never
// breaks a link already handed out. Storage layout:
//
//   <root>/art_<id>/        file tree, served verbatim
//   <root>/art_<id>.json    metadata sidecar (title, entry, provenance)
//
// Writes swap atomically through a staging directory plus backup rename, so
// a crash mid-publish never leaves a half-written bundle behind.

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface ArtifactInfo {
  id: string;
  title: string;
  entry: string;
  sessionId?: string | undefined;
  /** Project cwd the artifact was published from — list scoping key. */
  cwd?: string | undefined;
  createdAt: number;
  updatedAt: number;
}

interface ArtifactStoreOptions {
  /** Storage root override (tests). Defaults to ~/.codepilot/artifacts. */
  root?: string | undefined;
}

export class ArtifactError extends Error {}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".csv": "text/csv; charset=utf-8",
};

function artifactRoot(opts?: ArtifactStoreOptions): string {
  if (opts?.root) return opts.root;
  const override = process.env.CODEPILOT_HOME?.trim();
  return join(override || join(homedir(), ".codepilot"), "artifacts");
}

/** Normalize a caller-supplied relative path. Rejects anything absolute,
 * empty, NUL-bearing, or escaping via `..` — artifact trees never contain
 * paths that could resolve outside their root when served. */
export function normalizeArtifactPath(raw: string): string {
  // Leading slashes are rejected rather than stripped: an absolute path in a
  // generated bundle is always a mistake, and silently converting it into a
  // relative one would publish the file at a location the author never meant.
  if (raw.startsWith("/") || raw.startsWith("\\")) {
    throw new ArtifactError(`artifact file path must be relative: ${JSON.stringify(raw)}`);
  }
  const trimmed = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  if (!trimmed || trimmed.includes("\0")) {
    throw new ArtifactError(`invalid artifact file path: ${JSON.stringify(raw)}`);
  }
  const segments = trimmed.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) {
    throw new ArtifactError(`artifact file path must stay relative: ${JSON.stringify(raw)}`);
  }
  return segments.join("/");
}

function normalizeFiles(files: Record<string, string>): Map<string, string> {
  const entries = Object.entries(files);
  if (entries.length === 0) throw new ArtifactError("artifact must include at least one file");
  const normalized = new Map<string, string>();
  for (const [rawPath, content] of entries) {
    normalized.set(normalizeArtifactPath(rawPath), content);
  }
  return normalized;
}

function resolveEntry(files: Map<string, string>, requested?: string): string {
  if (requested !== undefined) {
    const clean = normalizeArtifactPath(requested);
    if (!files.has(clean)) throw new ArtifactError(`entry file not found in files: ${clean}`);
    return clean;
  }
  if (files.has("index.html")) return "index.html";
  if (files.has("index.md")) return "index.md";
  if (files.size === 1) return [...files.keys()][0]!;
  throw new ArtifactError('include "index.html" or "index.md", or specify "entry" when publishing multiple files');
}

function mimeForPath(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Atomically replace the file tree at dir with the given files: stage in a
 * sibling directory, swap by rename, roll back on failure. A reader hitting
 * the tree mid-update always sees a complete old or new bundle. */
async function replaceDirectoryFiles(dir: string, files: Map<string, string>): Promise<void> {
  const nonce = randomUUID();
  const staging = `${dir}.staging-${nonce}`;
  const backup = `${dir}.backup-${nonce}`;
  await mkdir(dirname(dir), { recursive: true });
  try {
    await mkdir(staging, { recursive: true });
    await Promise.all(
      [...files.entries()].map(async ([rel, content]) => {
        const dest = join(staging, ...rel.split("/"));
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content, "utf-8");
      }),
    );
    const hadExisting = existsSync(dir);
    if (hadExisting) await rename(dir, backup);
    try {
      await rename(staging, dir);
    } catch (err) {
      if (hadExisting) await rename(backup, dir).catch(() => undefined);
      throw err;
    }
    if (hadExisting) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export class ArtifactStore {
  // Millisecond timestamps tie constantly in practice (two artifacts created in
  // one agent turn land in the same ms). Ordering must still reflect the real
  // sequence of operations, so stamps are monotonic per store instance: each
  // one is at least one tick after the previous. Cross-process ties fall back
  // to the deterministic id comparison in the listing sort.
  private lastStamp = 0;
  private stamp(): number {
    const now = Date.now();
    this.lastStamp = Math.max(now, this.lastStamp + 1);
    return this.lastStamp;
  }

  private readonly root: string;
  constructor(opts?: ArtifactStoreOptions) {
    this.root = artifactRoot(opts);
  }

  private dir(id: string): string {
    return join(this.root, id);
  }

  private sidecar(id: string): string {
    return join(this.root, `${id}.json`);
  }

  private async writeMeta(info: ArtifactInfo): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const tmp = `${this.sidecar(info.id)}.tmp-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(info, null, 2), "utf-8");
    await rename(tmp, this.sidecar(info.id));
  }

  /** Null instead of throwing when the id is unknown — callers decide how
   * strict to be; list scans use the lenient path for corrupt sidecars. */
  async info(id: string): Promise<ArtifactInfo | null> {
    try {
      const parsed = JSON.parse(await readFile(this.sidecar(id), "utf-8")) as ArtifactInfo;
      return typeof parsed?.id === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  async create(input: {
    title: string;
    files: Record<string, string>;
    entry?: string | undefined;
    sessionId?: string | undefined;
    cwd?: string | undefined;
  }): Promise<ArtifactInfo> {
    const title = input.title.trim();
    if (!title) throw new ArtifactError("artifact title must not be empty");
    const files = normalizeFiles(input.files);
    const entry = resolveEntry(files, input.entry);
    const id = `art_${randomBytes(9).toString("hex")}`;
    const now = this.stamp();
    await replaceDirectoryFiles(this.dir(id), files);
    const info: ArtifactInfo = {
      id,
      title,
      entry,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeMeta(info);
    return info;
  }

  /** Replace the whole bundle at the same id. Title and entry carry over
   * when omitted; a file absent from the new map stops being served. */
  async update(
    id: string,
    input: {
      title?: string | undefined;
      files: Record<string, string>;
      entry?: string | undefined;
    },
  ): Promise<ArtifactInfo> {
    const existing = await this.info(id);
    if (!existing) throw new ArtifactError(`artifact not found: ${id}`);
    const title = input.title === undefined ? existing.title : input.title.trim();
    if (!title) throw new ArtifactError("artifact title must not be empty");
    const files = normalizeFiles(input.files);
    const entry = resolveEntry(files, input.entry ?? (files.has(existing.entry) ? existing.entry : undefined));
    await replaceDirectoryFiles(this.dir(id), files);
    const info: ArtifactInfo = {
      ...existing,
      title,
      entry,
      updatedAt: this.stamp(),
    };
    await this.writeMeta(info);
    return info;
  }

  async delete(id: string): Promise<void> {
    const existing = await this.info(id);
    if (!existing) throw new ArtifactError(`artifact not found: ${id}`);
    await rm(this.dir(id), { recursive: true, force: true });
    await rm(this.sidecar(id), { force: true });
  }

  /** Newest first. `cwd` filters to one project's artifacts. */
  async list(filter?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<ArtifactInfo[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const infos = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => this.info(n.slice(0, -".json".length))));
    return infos
      .filter((i): i is ArtifactInfo => i !== null)
      .filter((i) => (filter?.cwd === undefined || i.cwd === filter.cwd) && (filter?.sessionId === undefined || i.sessionId === filter.sessionId))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  }

  /** Resolve a file inside the bundle for serving. Returns null when the id
   * is unknown, the path escapes normalization, or the file does not exist. */
  async fileFor(id: string, subpath?: string): Promise<{ path: string; mime: string } | null> {
    const info = await this.info(id);
    if (!info) return null;
    let rel: string;
    try {
      rel = subpath?.trim() ? normalizeArtifactPath(subpath) : info.entry;
    } catch {
      return null;
    }
    const target = join(this.dir(id), ...rel.split("/"));
    const isFile = await stat(target)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!isFile) return null;
    return { path: target, mime: mimeForPath(rel) };
  }

  /** Read the whole bundle back (agent-facing read of what it published). */
  async readFiles(id: string): Promise<Record<string, string> | null> {
    const info = await this.info(id);
    if (!info) return null;
    const out: Record<string, string> = {};
    const walk = async (current: string, prefix: string): Promise<void> => {
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(current, entry.name);
        if (entry.isDirectory()) await walk(full, rel);
        else if (entry.isFile()) out[rel] = await readFile(full, "utf-8");
      }
    };
    const base = this.dir(id);
    if (!existsSync(base)) return null;
    await walk(base, "");
    return out;
  }
}

/** Best-effort base URL of the live local daemon, read from its discovery
 * file. Artifacts are only reachable while a daemon serves them; when none
 * runs, callers fall back to reporting the on-disk location. */
export async function daemonBaseUrl(): Promise<string | null> {
  try {
    const override = process.env.CODEPILOT_HOME?.trim();
    const home = override || join(homedir(), ".codepilot");
    const parsed = JSON.parse(await readFile(join(home, "serve.json"), "utf-8")) as {
      host?: string | undefined;
      port?: number | undefined;
      pid?: number | undefined;
    };
    if (typeof parsed.port !== "number" || typeof parsed.pid !== "number") return null;
    // A stale discovery file outlives its daemon on crash; a dead pid means
    // the URL would be a dead link.
    try {
      process.kill(parsed.pid, 0);
    } catch {
      return null;
    }
    const host = parsed.host === "0.0.0.0" ? "127.0.0.1" : (parsed.host ?? "127.0.0.1");
    return `http://${host}:${parsed.port}`;
  } catch {
    return null;
  }
}

/** The browser path an artifact is served at — relative, so hosts prefix it
 * with whatever base URL they know. */
export function artifactViewPath(id: string): string {
  return `/artifacts/${encodeURIComponent(id)}/`;
}
