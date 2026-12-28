// Whole-workspace turn snapshots via a shadow git repository. Per-file
// snapshots (snapshots.ts) only see files written by the
// file tools; a tree snapshot also captures what bash/MCP changed, so /undo can
// revert `sed -i`, codegen, `rm`, `mv` and friends.
//
// The shadow repo lives in project state (never the user's .git). Inside a git
// work tree its work tree is the repository top level so every .gitignore
// applies, while the pathspec limits tracking to the session cwd. Outside a
// git work tree the session cwd itself is the work tree, so shell and script
// edits are still visible. Each session uses its own index file so concurrent
// sessions never contend for one index.lock. Trees still on a session's
// undo/redo stacks are pinned by refs (refs/codepilot/<session>/) so gc only
// prunes intermediate snapshots. Fail-soft: when git is unavailable, the
// folder is the home directory or a filesystem root, or after any git
// error/timeout, the tracker is disabled and undo falls back to the per-file
// snapshots.

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { toPosixPath } from "@codepilot/platform/posixPath.js";

const GIT_TIMEOUT_MS = 20_000;
const GITLINK_MODE = "160000";
const DAY_MS = 24 * 60 * 60 * 1000;
/** A session idle this long loses its index file and pins. */
const STALE_SESSION_MS = 30 * DAY_MS;
const GC_INTERVAL_MS = 7 * DAY_MS;
const REF_ROOT = "refs/codepilot";

export interface TreeChange {
  /** Path relative to the session cwd. */
  path: string;
  /** Present in the target tree (restore it) vs. absent (delete it). */
  inTarget: boolean;
}

/** One path that differs between two snapshots. `path` uses posix separators. */
export interface WorkspaceFileChange {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

const DEFAULT_EXCLUDES = ".git/\nnode_modules/\n";

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return env;
}

function run(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string | undefined }): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(
      "git",
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
      (err, stdout) => (err ? fail(err) : done(stdout)),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

function runBytes(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Buffer> {
  return new Promise((done, fail) => {
    execFile(
      "git",
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "buffer",
      },
      (err, stdout) => (err ? fail(err) : done(stdout as Buffer)),
    );
  });
}

export class WorkspaceTracker {
  private disabled = false;

  private constructor(
    private readonly cwd: string,
    private readonly top: string,
    /** cwd relative to `top`, POSIX separators; "" when cwd is the top level. */
    private readonly scope: string,
    private readonly env: NodeJS.ProcessEnv,
    /** Filesystem/ref-safe session key. */
    private readonly sid: string,
    /** Background maintenance started at open; awaited during teardown. */
    private readonly maintenance: Promise<void>,
  ) {}

  /** Resolves once the background maintenance started at open has settled. */
  flush(): Promise<void> {
    return this.maintenance.catch(() => undefined);
  }

  private toTop(cwdRel: string): string {
    const posix = cwdRel.split(sep).join("/");
    return this.scope ? `${this.scope}/${posix}` : posix;
  }

  private fromTop(topRel: string): string {
    const rel = this.scope && topRel.startsWith(`${this.scope}/`) ? topRel.slice(this.scope.length + 1) : topRel;
    return rel.split("/").join(sep);
  }

  /** Open the tracker for `cwd`. A git work tree is tracked from its top
   * level; any other folder is tracked as itself. Null when git is missing,
   * the folder is too broad to snapshot, or setup fails. */
  static async open(cwd: string, sessionId: string): Promise<WorkspaceTracker | null> {
    const base = cleanGitEnv();
    let top: string;
    let commonDir = "";
    let prefix = "";
    try {
      // --show-prefix (not relative(top, cwd)): top is a realpath, cwd may be
      // reached through a symlink (macOS /var → /private/var).
      const out = await run(["rev-parse", "--show-toplevel", "--git-common-dir", "--show-prefix"], {
        cwd,
        env: base,
      });
      const parsed = out.split("\n");
      top = parsed[0] ?? "";
      commonDir = parsed[1] ?? "";
      prefix = parsed[2] ?? "";
      if (!top || !commonDir) return null;
    } catch (err) {
      // Missing/non-executable git is terminal. Any other rev-parse failure
      // means git works and this folder simply is not a work tree — don't pay
      // for an extra `git --version` spawn to confirm it.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES") return null;
      const folder = await realpath(cwd).catch(() => resolve(cwd));
      if (await tooBroad(folder)) return null;
      top = folder;
    }
    const gitDir = projectStatePath(cwd, "shadow-git");
    const sid = sessionId.replace(/[^\w-]/g, "_");
    const env: NodeJS.ProcessEnv = {
      ...base,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: top,
      GIT_INDEX_FILE: join(gitDir, `index-${sid}`),
      GIT_LITERAL_PATHSPECS: "1",
      // The user's global/system config can carry LFS filters, fsmonitor hooks
      // or autocrlf that would make snapshots slow or lossy.
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    let fresh = false;
    try {
      if (!existsSync(join(gitDir, "HEAD"))) {
        fresh = true;
        await mkdir(gitDir, { recursive: true });
        await run(["init", "-q"], { cwd: top, env });
        // Persist the shadow repo's fixed settings directly instead of
        // spawning three `git config` processes during first-use setup.
        const configPath = join(gitDir, "config");
        const existing = await readFile(configPath, "utf8").catch(() => "");
        const configPrefix = existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
        await writeFile(configPath, `${configPrefix}[core]\n\tautocrlf = false\n\tquotepath = false\n[gc]\n\tauto = 0\n`);
      }
      await mkdir(join(gitDir, "info"), { recursive: true });
      let excludes = DEFAULT_EXCLUDES;
      // Honour the real repo's local excludes too.
      if (commonDir) {
        const exclude = resolve(cwd, commonDir, "info", "exclude");
        if (existsSync(exclude)) excludes += await readFile(exclude, "utf8");
      }
      await writeFile(join(gitDir, "info", "exclude"), excludes);
    } catch {
      return null;
    }
    // A fresh shadow repo has no stale indexes or objects to prune, so stamp
    // it instead of paying for an immediate `git gc` child process. Stamp
    // synchronously so the marker exists before open() resolves.
    let maintenance: Promise<void>;
    if (fresh) {
      writeFileSync(join(gitDir, "codepilot-gc"), "");
      maintenance = Promise.resolve();
    } else {
      maintenance = maintain(gitDir, top, env);
    }
    return new WorkspaceTracker(resolve(cwd), top, prefix.replace(/\/$/, ""), env, sid, maintenance);
  }

  /** Make this session's pins exactly `trees` (the trees its undo/redo stacks
   * still reference); everything else becomes collectable. */
  async pin(trees: Iterable<string>): Promise<void> {
    if (this.disabled) return;
    const want = new Set(trees);
    const prefix = `${REF_ROOT}/${this.sid}/`;
    try {
      const have = new Set(
        (
          await run(["for-each-ref", "--format=%(refname)", prefix], {
            cwd: this.top,
            env: this.env,
          })
        )
          .split("\n")
          .filter(Boolean)
          .map((r) => r.slice(prefix.length)),
      );
      const ops = [
        ...[...want].filter((t) => !have.has(t)).map((t) => `create ${prefix}${t} ${t}`),
        ...[...have].filter((t) => !want.has(t)).map((t) => `delete ${prefix}${t}`),
      ];
      if (ops.length > 0) {
        await run(["update-ref", "--stdin"], {
          cwd: this.top,
          env: this.env,
          input: `${ops.join("\n")}\n`,
        });
      }
    } catch {
      /* unpinned trees just become collectable */
    }
  }

  get enabled(): boolean {
    return !this.disabled;
  }

  /** Snapshot the workspace and return its tree hash (null when disabled). */
  async capture(): Promise<string | null> {
    if (this.disabled) return null;
    try {
      await run(["add", "-A", "--", this.scope || "."], {
        cwd: this.top,
        env: this.env,
      });
      return (await run(["write-tree"], { cwd: this.top, env: this.env })).trim() || null;
    } catch {
      this.disabled = true;
      return null;
    }
  }

  /** Paths that differ between `from` and `target`, oriented so applying them
   * makes the workspace match `target`. Gitlinks (submodules) are skipped. */
  async changes(from: string, target: string): Promise<TreeChange[]> {
    if (from === target) return [];
    const out = await run(["diff-tree", "-r", "-z", "--no-renames", from, target], {
      cwd: this.top,
      env: this.env,
    });
    const parts = out.split("\0");
    const changes: TreeChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i]!.replace(/^\n/, "");
      const path = parts[i + 1]!;
      // ":<srcmode> <dstmode> <srcsha> <dstsha> <status>"
      const [srcMode, dstMode, , , status] = meta.slice(1).split(" ");
      if (!status || srcMode === GITLINK_MODE || dstMode === GITLINK_MODE) continue;
      changes.push({ path: this.fromTop(path), inTarget: status !== "D" });
    }
    return changes;
  }

  /** Bytes of `cwdRel` in `tree`, or null when that tree does not contain the path. */
  async readPath(tree: string, cwdRel: string): Promise<Buffer | null> {
    if (this.disabled) return null;
    try {
      return await runBytes(["show", `${tree}:${this.toTop(cwdRel)}`], {
        cwd: this.top,
        env: this.env,
      });
    } catch {
      return null;
    }
  }

  /** Paths and line counts that differ between two snapshots, relative to the
   * session cwd with posix separators. */
  async fileChanges(from: string, target: string): Promise<WorkspaceFileChange[]> {
    if (this.disabled || from === target) return [];
    const raw = await run(["diff-tree", "-r", "-z", "--no-renames", from, target], {
      cwd: this.top,
      env: this.env,
    });
    const parts = raw.split("\0");
    const statusByPath = new Map<string, WorkspaceFileChange["status"]>();
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i]!.replace(/^\n/, "");
      const path = parts[i + 1]!;
      const [srcMode, dstMode, , , status] = meta.slice(1).split(" ");
      if (!status || srcMode === GITLINK_MODE || dstMode === GITLINK_MODE) continue;
      const rel = toPosixPath(this.fromTop(path));
      statusByPath.set(rel, status === "A" ? "added" : status === "D" ? "deleted" : "modified");
    }
    if (statusByPath.size === 0) return [];
    const counts = new Map<string, { added: number; removed: number }>();
    const numstat = await run(["diff-tree", "-r", "--numstat", "--no-renames", from, target], {
      cwd: this.top,
      env: this.env,
    });
    for (const line of numstat.split("\n")) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!match) continue;
      const rel = toPosixPath(this.fromTop(match[3]!));
      counts.set(rel, {
        added: match[1] === "-" ? 0 : Number(match[1]),
        removed: match[2] === "-" ? 0 : Number(match[2]),
      });
    }
    return [...statusByPath.entries()]
      .map(([path, status]) => ({
        path,
        status,
        added: counts.get(path)?.added ?? 0,
        removed: counts.get(path)?.removed ?? 0,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Make every path in `changes` match tree `target`: check present ones out
   * of the tree, delete absent ones. */
  async restore(target: string, changes: TreeChange[]): Promise<void> {
    const present = changes.filter((c) => c.inTarget);
    if (present.length > 0) {
      const specs = present.map((c) => this.toTop(c.path)).join("\0");
      await run(["checkout", target, "--pathspec-from-file=-", "--pathspec-file-nul"], {
        cwd: this.top,
        env: this.env,
        input: specs,
      });
    }
    for (const c of changes) {
      if (!c.inTarget) await rm(resolve(this.cwd, c.path), { force: true });
    }
  }
}

async function tooBroad(directory: string): Promise<boolean> {
  const real = (value: string) => realpath(value).catch(() => resolve(value));
  const folder = await real(directory);
  if (folder === parse(folder).root) return true;
  return folder === (await real(homedir()));
}

/** Weekly: forget sessions idle for 30 days (index file + pins), then prune
 * unpinned snapshot objects older than a week. */
async function maintain(gitDir: string, top: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const now = Date.now();
    const stamp = join(gitDir, "codepilot-gc");
    if (existsSync(stamp) && now - (await stat(stamp)).mtimeMs < GC_INTERVAL_MS) return;
    const stale: string[] = [];
    for (const name of await readdir(gitDir)) {
      if (!name.startsWith("index-")) continue;
      const p = join(gitDir, name);
      if (now - (await stat(p)).mtimeMs > STALE_SESSION_MS) {
        await rm(p, { force: true });
        stale.push(name.slice("index-".length));
      }
    }
    for (const sid of stale) {
      const refs = (await run(["for-each-ref", "--format=%(refname)", `${REF_ROOT}/${sid}/`], { cwd: top, env })).split("\n").filter(Boolean);
      if (refs.length > 0) {
        await run(["update-ref", "--stdin"], {
          cwd: top,
          env,
          input: refs.map((r) => `delete ${r}\n`).join(""),
        });
      }
    }
    await run(["gc", "--quiet", "--prune=7.days.ago"], { cwd: top, env });
    // Stamped only after gc succeeds: git refuses a second concurrent gc
    // ("gc is already running"), and a stamp written beforehand would suppress
    // the retry for a week while unpinned objects pile up.
    await writeFile(stamp, "");
  } catch {
    /* best-effort */
  }
}
