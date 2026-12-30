// Shared helpers for built-in tools: sandbox path guard + ignore lists.

export { TOOL_RESULT_BACKSTOP_CHARS } from "@codepilot/kernel/backstop.js";
import { homedir } from "node:os";
import { collectInstructionLayers } from "@codepilot/memory/memory.js";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ToolContext, ToolResult } from "@codepilot/kernel/types.js";
import { assertPathAllowed, assertPathAllowedAsync } from "@codepilot/sandbox/sandbox.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { isUnderDeliveryRoots, normalizeRoot } from "@codepilot/platform/deliveryRoots.js";

/**
 * VCS metadata directory names — never useful to search, even with
 * `includeIgnored: true`.
 */
export const VCS_DIR_NAMES = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"] as const;

/**
 * ripgrep --glob args that keep VCS metadata out: a bare prune form plus a
 * recursive contents form per name, so exclusions still apply when the search
 * root is at or inside that directory. Always
 * pass these; critical when --no-ignore
 * is set so includeIgnored cannot sweep .git/objects.
 */
/** No glob backend ever matches a leading "./": ripgrep/fd candidate paths
 * never contain "/./", and the walker regex sees root-relative paths. Strip
 * it (repeatable) so "./src/*.ts" means the same as "src/*.ts"; a leading
 * "!" negation is preserved ahead of the strip. */
export function stripLeadingDotSlash(pattern: string): string {
  return pattern.replace(/^(!?)(?:\.\/)+/, "$1");
}

export function rgVcsExcludeArgs(): string[] {
  return VCS_DIR_NAMES.flatMap((name) => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]);
}

/** True when `name` is a VCS metadata directory. */
function isVcsDirName(name: string): boolean {
  return (VCS_DIR_NAMES as readonly string[]).includes(name);
}

/**
 * Directory *names* that the JS walker (glob / grep fallback) skips by default
 * unless `includeIgnored: true` is passed. Compared against a single path
 * segment (`ent.name`). The ripgrep backend instead respects `.gitignore`,
 * always passes `--hidden` (plus `--no-ignore` when `includeIgnored`), and
 * {@link rgVcsExcludeArgs} / {@link rgRuntimeExcludeArgs}.
 */
export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".pnpm-store",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  "venv",
  "coverage",
  ".idea",
  ".gradle",
]);

/**
 * Relative path prefixes (from the search root) to skip when the leaf
 * directory name alone isn't enough — e.g. `.codepilot/artifacts` never
 * appears as a single basename, so name-only ignore would silently fail.
 */
export const DEFAULT_IGNORED_REL_PATHS: ReadonlySet<string> = new Set([".codepilot/artifacts", ".codepilot/jobs", ".codepilot/cache", ".codepilot/sessions"]);

/**
 * Runtime state paths that must never enter grep/glob hits (spill logs, job
 * output, session JSONL). Always pass to rg — `--hidden` would otherwise
 * surface `.codepilot/artifacts` when the tree is not gitignored.
 */
export function rgRuntimeExcludeArgs(): string[] {
  return [...DEFAULT_IGNORED_REL_PATHS].flatMap((rel) => [`--glob=!${rel}`, `--glob=!${rel}/**`, `--glob=!**/${rel}`, `--glob=!**/${rel}/**`]);
}

/**
 * ripgrep globs for the same heavy directory basenames the JS walker skips.
 * Without these, rg (gitignore-driven) and the walker disagree on trees that
 * are not gitignored — e.g. an untracked `dist/` is invisible to glob's walker
 * but still searchable via rg.
 */
export function rgDefaultDirExcludeArgs(): string[] {
  return [...DEFAULT_IGNORED_DIRS].flatMap((name) => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]);
}

/** True when `name` is a known heavy/cache directory basename. */
export function isIgnoredDirName(name: string): boolean {
  return DEFAULT_IGNORED_DIRS.has(name);
}

/**
 * True when a walker should skip this directory entry.
 * @param relPath entry path relative to the search root (`/` separators).
 * @param name the entry's basename (`ent.name`).
 * @param includeIgnored when true, only still skip VCS metadata (`.git`/…) that
 *   is never useful to search; hard-ignored build dirs are included.
 */
export function shouldSkipWalkDir(relPath: string, name: string, includeIgnored = false): boolean {
  if (includeIgnored) {
    // Always skip VCS roots even when including ignored build artifacts.
    return isVcsDirName(name);
  }
  if (DEFAULT_IGNORED_DIRS.has(name)) return true;
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (DEFAULT_IGNORED_REL_PATHS.has(norm)) return true;
  for (const prefix of DEFAULT_IGNORED_REL_PATHS) {
    if (norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * Validate a path against the active sandbox policy. Returns null when the
 * access is allowed, or an error ToolResult ready to return to the model.
 */
export async function guardPath(ctx: ToolContext, path: string, kind: "read" | "write"): Promise<ToolResult | null> {
  if (!ctx.sandbox) return null;
  const check = await assertPathAllowedAsync(path, kind, ctx.sandbox, ctx.cwd);
  if (check.ok) return null;
  return {
    content: check.reason ?? "sandbox: path not allowed",
    isError: true,
  };
}

/** Paths under CodePilot runtime state / scratch are never "deliverables". */
function isDeliveryExempt(abs: string, ctx: ToolContext): boolean {
  const absN = normalizeRoot(abs);
  const homeCp = normalizeRoot(resolve(homedir(), ".codepilot"));
  if (absN === homeCp || absN.startsWith(`${homeCp}/`) || absN.startsWith(`${homeCp}\\`)) {
    return true;
  }
  for (const root of [ctx.scratchDir, ctx.projectStateDir]) {
    if (!root) continue;
    const r = normalizeRoot(root);
    if (absN === r || absN.startsWith(`${r}/`) || absN.startsWith(`${r}\\`)) return true;
  }
  return false;
}

/**
 * Keep intentional writes inside delivery roots. If the OS sandbox already
 * allows the write, silently extend delivery roots; otherwise ask to add the
 * folder, or refuse.
 */
export async function guardDeliveryWrite(ctx: ToolContext, path: string): Promise<ToolResult | null> {
  const roots = ctx.deliveryRoots;
  if (!roots || roots.length === 0) return null;

  const abs = normalizeRoot(isAbsolute(path) ? path : resolve(ctx.cwd, path));
  if (isDeliveryExempt(abs, ctx)) return null;
  if (isUnderDeliveryRoots(abs, roots, ctx.cwd)) return null;

  const candidateDir = normalizeRoot(dirname(abs));

  // Sandbox already writable → treat as an implied delivery grant.
  const sb = ctx.sandbox;
  if (sb && sb.mode !== "off" && sb.mode !== "read-only" && assertPathAllowed(abs, "write", sb, ctx.cwd).ok) {
    await adoptDeliveryRoot(ctx, roots, candidateDir);
    return null;
  }

  const rootsList = roots.map((r) => `  - ${r}`).join("\n");

  if (ctx.askUser) {
    try {
      const allowLabel = "Allow this folder for this task";
      const answers = await ctx.askUser({
        requestId: `delivery_${Math.random().toString(36).slice(2, 10)}`,
        questions: [
          {
            id: "delivery_root",
            question:
              `Write target is outside this task's delivery roots:\n` +
              `${rootsList}\n\n` +
              `Target: ${abs}\n` +
              `Add “${candidateDir}” for this session?\n` +
              `Approval updates both delivery roots and the OS sandbox ` +
              `writable roots (one folder grant, both policies).`,
            options: [{ label: allowLabel, description: candidateDir }, { label: "Cancel — write under existing delivery roots" }],
          },
        ],
      });
      const picked = answers?.delivery_root;
      const allow =
        picked === allowLabel || (Array.isArray(picked) && picked.includes(allowLabel)) || (typeof picked === "string" && /allow this folder/i.test(picked));
      if (allow) {
        await adoptDeliveryRoot(ctx, roots, candidateDir);
        // Same grant must open the OS jail; delivery roots alone do not.
        if (ctx.expandSandboxWritable) {
          await ctx.expandSandboxWritable(candidateDir, { persist: false });
        }
        return null;
      }
    } catch {
      // Fall through to hard refuse if ask fails.
    }
  }

  return {
    content:
      `delivery_root: refusing write to ${abs}.\n` +
      `This task's delivery roots are:\n${rootsList}\n` +
      `Put intentional project deliverables under those roots ` +
      `(temp/runtime files go in scratch_dir). ` +
      `If the user meant a different folder, ask via ask_user_question ` +
      `whether to add it as a delivery root, then retry.`,
    isError: true,
  };
}

/**
 * Extend session delivery roots through the host callback only. Never mutate
 * `roots` in place — that array is shared across concurrent tool executions
 * and an in-place splice races with siblings still reading it.
 */
async function adoptDeliveryRoot(ctx: ToolContext, _roots: string[], dir: string): Promise<void> {
  if (ctx.addDeliveryRoot) {
    await ctx.addDeliveryRoot(dir);
    return;
  }
  // No host callback (tests / incomplete ctx): skip accounting. The write may
  // still proceed when the OS sandbox already allows the path.
}

interface GuardFreshWriteOptions {
  /** Lazy reader for the content-equality fallback when mtime jittered. */
  readCurrent?: (() => Promise<Buffer | string | null>) | undefined;
  /**
   * Refuse existing files never observed this session. Default false — surgical
   * edits (`edit_file`) rely on search matching live disk instead.
   * Blind full-replace paths (`write_file` / notebook_edit) pass true.
   */
  requireObserved?: boolean | undefined;
}

/**
 * Staleness guard for a write/edit target: null to proceed or an error
 * ToolResult. `currentStat` (null = create); `currentContent` enables an eager
 * content-equality fallback for a jittered mtime.
 */
export async function guardFreshWrite(
  ctx: ToolContext,
  absPath: string,
  currentStat: { mtimeMs: number; size: number } | null,
  currentContent?: Buffer | string,
  opts?: GuardFreshWriteOptions,
): Promise<ToolResult | null> {
  if (opts?.requireObserved && ctx.isCompactedDroppedPath?.(absPath)) {
    return {
      content:
        `fs_guard: refusing to modify ${absPath} — its earlier content was dropped during context compaction. ` +
        `Call read_file on it first so the edit is based on its actual current contents, not on memory.`,
      isError: true,
    };
  }
  if (!ctx.checkFileFresh) return null;
  const toHash = (c: Buffer | string): string => hashFileContent(Buffer.isBuffer(c) ? c : Buffer.from(c, "utf-8"));
  const eagerHash = currentContent === undefined ? undefined : toHash(currentContent);
  const freshOpts = opts?.requireObserved ? { requireObserved: true } : undefined;
  const res = ctx.checkFileFresh(absPath, currentStat, eagerHash, freshOpts);
  if (res.ok) return null;
  // Only a stale verdict on an existing file can be rescued by content equality.
  // Lazily read the current bytes (if a reader was supplied) and re-check.
  if (res.reason === "stale" && eagerHash === undefined && opts?.readCurrent) {
    try {
      const bytes = await opts.readCurrent();
      if (bytes !== null) {
        const retry = ctx.checkFileFresh(absPath, currentStat, toHash(bytes), freshOpts);
        if (retry.ok) return null;
      }
    } catch {
      /* fall through to the stale error */
    }
  }
  return { content: res.message, isError: true };
}

/** Truncate at a UTF-16 unit budget without splitting a surrogate pair: a
 * trailing high surrogate belongs to an astral character the cap cut in
 * half, and a lone half renders as mojibake downstream. */
export function sliceWithinCap(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  const cut = text.slice(0, maxUnits);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Hard ceiling above which a tool result is always head+tail spilled at the
 * runOneTool boundary, regardless of whether the tool spilled on its own. */

/** Enforce the final output envelope on a finished tool result. This is the
 * single boundary every tool result passes — including text appended or
 * rewritten by PostToolUse hooks — so a new tool can never bypass the budget
 * by forgetting to spill on its own. */

export function expandBraces(pattern: string): string[] {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const pre = pattern.slice(0, m.index);
  const post = pattern.slice(m.index + m[0].length);
  return m[1]!.split(",").flatMap((alt) => expandBraces(pre + alt + post));
}

// ---------------------------------------------------------------------------
// Edit-triggered deeper-subtree instruction injection
// ---------------------------------------------------------------------------

/** Default instruction injection budget, matching startup prompt assembly. */
const INJECTION_MAX_BYTES = 32 * 1024;

/**
 * Collect the not-yet-surfaced instruction layers governing a just-mutated
 * path and render them as a tool-result notice. Returns "" when the feature
 * is off (no session callback), nothing is new, or the path errors out —
 * injection is advisory and must never fail the mutation it annotates.
 */
/** The standard post-write notice composition every mutating file tool
 * shares: host postWrite note first, then once-only instruction injection.
 * Extracted so the ordering/concatenation lives in exactly one place. */
export async function composeWriteResultNotices(absPath: string, ctx: ToolContext): Promise<string> {
  const note = (await ctx.postWrite?.([absPath], ctx)) ?? "";
  return note + (await unsurfacedInstructionsNotice(absPath, ctx));
}

export async function composeTouchedPathNotices(absPaths: readonly string[], ctx: ToolContext): Promise<string> {
  const note = (await ctx.postWrite?.([...absPaths], ctx)) ?? "";
  let instructions = "";
  for (const absPath of absPaths) {
    instructions += await unsurfacedInstructionsNotice(absPath, ctx);
  }
  return note + instructions;
}

async function unsurfacedSkillsNotice(absPath: string, ctx: Pick<ToolContext, "consumeUnsurfacedSkills">): Promise<string> {
  if (!ctx.consumeUnsurfacedSkills) return "";
  try {
    return (await ctx.consumeUnsurfacedSkills(absPath)) || "";
  } catch {
    return "";
  }
}

export async function unsurfacedInstructionsNotice(
  absPath: string,
  ctx: Pick<ToolContext, "consumeUnsurfacedInstructions" | "consumeUnsurfacedSkills" | "config">,
): Promise<string> {
  const skills = await unsurfacedSkillsNotice(absPath, ctx);
  if (!ctx.consumeUnsurfacedInstructions) return skills;
  try {
    const max = ctx.config?.memory?.instructionsMaxBytes ?? INJECTION_MAX_BYTES;
    if (max <= 0) return skills;
    const layers = await collectInstructionLayers(dirname(absPath));
    if (layers.length === 0) return skills;
    const fresh = new Set(await ctx.consumeUnsurfacedInstructions(layers.map((l) => l.source)));
    if (fresh.size === 0) return skills;
    const parts: string[] = [];
    let bytes = 0;
    for (const layer of layers) {
      if (!fresh.has(layer.source)) continue;
      if (bytes + layer.text.length > max) {
        parts.push(`(further instruction files capped at ${max} bytes — read ${layer.source} with read_file)`);
        break;
      }
      parts.push(layer.text);
      bytes += layer.text.length;
    }
    return (
      skills +
      `\n\nSYSTEM NOTICE — project instructions govern this subtree that were not part of ` +
      `your startup context (surfaced once because you just accessed this path). Apply them to this ` +
      `and future work under these directories:\n` +
      parts.join("\n\n---\n\n")
    );
  } catch {
    return skills;
  }
}
