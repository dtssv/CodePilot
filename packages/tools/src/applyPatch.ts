// apply_patch: multi-file edits using a unified patch format.
// Ops: Add/Delete/Update File between *** Begin/End Patch. The compute phase
// is all-or-nothing (if any hunk fails, NO file is written). Commit writes
// sequentially (adds → updates → deletes) under a rollback log: every touched
// file's pre-commit bytes are captured first, and a mid-commit failure restores
// all of them — the workspace never lands in a half-applied patch state.
// Update hunks are context-anchored: unchanged lines locate the position,
// `-` lines must match verbatim and are replaced by `+` lines.
// Before commit, each updated path is re-checked against its read baseline so
// an external writer during the plan window cannot be silently overwritten.

import { z } from "zod";
import { readFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/kernel/types.js";
import { composeTouchedPathNotices, guardDeliveryWrite, guardPath } from "./shared.js";

/** True when `a` and `b` name the same on-disk file while their paths differ
 * only by letter case: a case-only rename on a case-insensitive filesystem.
 * Inode identity — not case-folded strings — decides, so genuinely distinct
 * files on a case-sensitive filesystem still compare as different. */
function isCaseOnlyRename(a: string, b: string): boolean {
  if (a === b || a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { capturePatchRollback, runPatchRollback } from "./patchRollback.js";
import { withWriteLocks } from "./writeLock.js";
import { restoreUtf8Bom, stripUtf8Bom } from "./utf8Bom.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { assertWriteBaseline, captureWriteBaseline, type WriteBaseline } from "./writeBaseline.js";

const schema = z.object({
  patch: z.string().describe("Patch in CodePilot apply_patch format (`*** Begin Patch` … `*** End Patch`); see description."),
});
import { parsePatch, type FileOp } from "./applyPatchParse.js";
import { applyHunk, hunkLineStats, formatLineStats, countLines } from "./applyPatchHunks.js";

type PatchAdd = { path: string; content: string; added: number };
type PatchWrite = {
  path: string;
  content: string;
  added: number;
  removed: number;
  fromPath?: string | undefined;
};
type PatchDelete = { path: string; removed: number };
type PendingUpdate = {
  content: string;
  added: number;
  removed: number;
  moveTo?: string | undefined;
};
type PatchPlan = {
  adds: PatchAdd[];
  writes: PatchWrite[];
  deletes: PatchDelete[];
  pendingUpdates: Map<string, PendingUpdate>;
};

type PatchBaselines = {
  originals: Map<string, string>;
  originalHadBom: Map<string, boolean>;
  baselines: Map<string, WriteBaseline>;
};

async function guardPatchPaths(ops: FileOp[], ctx: ToolContext): Promise<ToolResult | undefined> {
  // 1. Guard all paths up front (fail-fast on a disallowed path).
  for (const op of ops) {
    const guard = await guardPath(ctx, op.path, "write");
    if (guard) return guard;
    const delivery = await guardDeliveryWrite(ctx, op.path);
    if (delivery) return delivery;
    if (op.moveTo) {
      const g2 = await guardPath(ctx, op.moveTo, "write");
      if (g2) return g2;
      const d2 = await guardDeliveryWrite(ctx, op.moveTo);
      if (d2) return d2;
    }
  }
  return undefined;
}

async function readPatchBaselines(ops: FileOp[], ctx: ToolContext): Promise<{ ok: true; baselines: PatchBaselines } | { ok: false; result: ToolResult }> {
  // 2. Read all files that will be updated (so we can roll back cleanly).
  // Capture a write baseline per updated path so commit can refuse if an
  // external writer lands between plan and write. Locks are cross-process
  // for cooperating writers (withWriteLocks); the baseline remains defense
  // in depth against NON-cooperating writers (editors, foreign tools).
  const originals = new Map<string, string>();
  const originalHadBom = new Map<string, boolean>();
  const baselines = new Map<string, WriteBaseline>();
  for (const op of ops) {
    if (op.kind === "update") {
      const abs = resolve(ctx.cwd, op.path);
      try {
        const baseline = await captureWriteBaseline(abs);
        baselines.set(op.path, baseline);
        const stripped = stripUtf8Bom(baseline.raw);
        originals.set(op.path, stripped.text);
        originalHadBom.set(op.path, stripped.hadBom);
      } catch (err) {
        return {
          ok: false,
          result: {
            content: `failed to read ${op.path}: ${(err as Error).message}`,
            isError: true,
          },
        };
      }
      if (op.moveTo) {
        const dest = resolve(ctx.cwd, op.moveTo);
        // A case-only rename passes the existence gate: source and
        // destination are the same file, so nothing is being overwritten.
        if (existsSync(dest) && !isCaseOnlyRename(resolve(ctx.cwd, op.path), dest)) {
          return {
            ok: false,
            result: {
              content: `apply_patch: Move to ${op.moveTo} already exists. Remove/rename the destination first, or pick a new path.`,
              isError: true,
            },
          };
        }
      }
    } else if (op.kind === "add") {
      const p = resolve(ctx.cwd, op.path);
      if (existsSync(p)) {
        return {
          ok: false,
          result: {
            content:
              `apply_patch: "Add File ${op.path}" targets a file that already exists. ` +
              `Add File only creates new files. To change it, use an Update File hunk ` +
              `(or write_file) whose context matches the current contents — not a blind overwrite.`,
            isError: true,
          },
        };
      }
    }
  }
  return { ok: true, baselines: { originals, originalHadBom, baselines } };
}

async function computePatchPlan(
  ops: FileOp[],
  ctx: ToolContext,
  originals: Map<string, string>,
  originalHadBom: Map<string, boolean>,
): Promise<{ ok: true; plan: PatchPlan } | { ok: false; result: ToolResult }> {
  // 3. Compute all new contents (apply hunks) BEFORE writing anything.
  const writes: PatchWrite[] = [];
  const deletes: PatchDelete[] = [];
  const adds: PatchAdd[] = [];
  // Keyed by source path; moveTo is recorded separately at flush.
  const pendingUpdates = new Map<string, PendingUpdate>();
  try {
    for (const op of ops) {
      if (op.kind === "add") {
        const content = op.content ?? "";
        adds.push({ path: op.path, content, added: countLines(content) });
      } else if (op.kind === "delete") {
        const prior = originals.get(op.path);
        let removed = 0;
        if (prior !== undefined) {
          removed = countLines(prior);
        } else {
          try {
            removed = countLines(await readFile(resolve(ctx.cwd, op.path), "utf-8"));
          } catch {
            removed = 0;
          }
        }
        deletes.push({ path: op.path, removed });
      } else {
        const prev = pendingUpdates.get(op.path);
        let working = prev?.content ?? originals.get(op.path)!;
        let added = prev?.added ?? 0;
        let removed = prev?.removed ?? 0;
        const stats = hunkLineStats(op.hunks);
        added += stats.added;
        removed += stats.removed;
        for (let hi = 0; hi < (op.hunks ?? []).length; hi++) {
          try {
            working = applyHunk(working, op.hunks![hi]!);
          } catch (err) {
            throw new Error(`${op.path} hunk #${hi + 1}: ${(err as Error).message}`);
          }
        }
        pendingUpdates.set(op.path, {
          content: working,
          added,
          removed,
          moveTo: op.moveTo ?? prev?.moveTo,
        });
      }
    }
    for (const [path, u] of pendingUpdates) {
      const content = restoreUtf8Bom(u.content, originalHadBom.get(path) === true);
      if (u.moveTo) {
        writes.push({
          path: u.moveTo,
          content,
          added: u.added,
          removed: u.removed,
          fromPath: path,
        });
        deletes.push({ path, removed: 0 });
      } else {
        writes.push({ path, content, added: u.added, removed: u.removed });
      }
    }
  } catch (err) {
    return {
      ok: false,
      result: {
        content: `apply failed (no files written): ${(err as Error).message}`,
        isError: true,
      },
    };
  }
  return { ok: true, plan: { adds, writes, deletes, pendingUpdates } };
}

async function verifyPatchFreshness(
  ctx: ToolContext,
  baselines: Map<string, WriteBaseline>,
  adds: PatchAdd[],
  writes: PatchWrite[],
): Promise<ToolResult | undefined> {
  // 3b. Freshness gate — all-or-nothing before any commit write.
  // Hunk matching only proves the plan against the bytes we already read;
  // without this check a mid-flight external edit is silently overwritten.
  for (const [rel, baseline] of baselines) {
    const abs = resolve(ctx.cwd, rel);
    const fresh = await assertWriteBaseline(abs, baseline);
    if (!fresh.ok) {
      if (fresh.currentRaw !== undefined && fresh.currentStat) {
        try {
          ctx.observeFile?.(abs, fresh.currentStat, hashFileContent(Buffer.from(fresh.currentRaw, "utf-8")));
        } catch {
          /* best-effort */
        }
      }
      return {
        content: `apply_patch failed (no files written): ${fresh.message}`,
        isError: true,
      };
    }
  }
  for (const a of adds) {
    const abs = resolve(ctx.cwd, a.path);
    if (existsSync(abs)) {
      return {
        content: `apply_patch failed (no files written): "Add File ${a.path}" appeared on disk after planning (FILE_UNEXPECTEDLY_MODIFIED). Re-check the path.`,
        isError: true,
      };
    }
  }
  for (const w of writes) {
    if (!w.fromPath) continue;
    const dest = resolve(ctx.cwd, w.path);
    if (existsSync(dest) && !isCaseOnlyRename(resolve(ctx.cwd, w.fromPath), dest)) {
      return {
        content:
          `apply_patch failed (no files written): Move destination ${w.path} appeared on disk ` +
          `after planning (FILE_UNEXPECTEDLY_MODIFIED). Pick another path or remove it first.`,
        isError: true,
      };
    }
  }
  return undefined;
}

async function commitPatchChanges(ops: FileOp[], ctx: ToolContext, plan: PatchPlan): Promise<ToolResult> {
  const { adds, writes, deletes, pendingUpdates } = plan;
  // 4. Commit: adds → updates/moves → deletes.
  const summary: string[] = [];
  const commitTotal = adds.length + writes.length + deletes.filter((d) => !writes.some((w) => w.fromPath === d.path)).length;
  let commitIndex = 0;
  const emitFileDelta = async (absPath: string, strategy: string, occurrences: number): Promise<void> => {
    if (!ctx.emitEvent) return;
    try {
      await ctx.emitEvent({
        type: "edit_delta",
        path: absPath,
        index: commitIndex,
        total: Math.max(commitTotal, 1),
        strategy,
        occurrences,
      });
    } catch {
      /* best-effort UI */
    }
    commitIndex++;
  };
  const rollback = await capturePatchRollback([
    ...writes.map((w) => ({ absPath: resolve(ctx.cwd, w.path) })),
    ...deletes.map((d) => ({ absPath: resolve(ctx.cwd, d.path) })),
  ]);
  const rollbackAdds: string[] = [];
  try {
    for (const a of adds) {
      const p = resolve(ctx.cwd, a.path);
      await mkdir(dirname(p), { recursive: true });
      await atomicWriteFile(p, a.content, "utf-8");
      rollbackAdds.push(p);
      try {
        const s = await stat(p);
        ctx.reobserveFile?.(p, { mtimeMs: s.mtimeMs, size: s.size }, hashFileContent(Buffer.from(a.content, "utf-8")));
      } catch {
        /* best-effort */
      }
      const stats = formatLineStats(a.added, 0);
      summary.push(`+ added ${a.path}${stats ? ` (${stats})` : ""}`);
      await emitFileDelta(p, "add", a.added);
    }
    for (const w of writes) {
      const p = resolve(ctx.cwd, w.path);
      await mkdir(dirname(p), { recursive: true });
      await atomicWriteFile(p, w.content, "utf-8");
      // Replacing a file through a temp+rename keeps the existing directory
      // entry's case; a case-only rename needs the explicit rename syscall
      // for the new spelling to land. Never delete the source afterwards —
      // it is the same file.
      if (w.fromPath && isCaseOnlyRename(resolve(ctx.cwd, w.fromPath), p)) {
        await rename(resolve(ctx.cwd, w.fromPath), p);
      }
      try {
        const s = await stat(p);
        ctx.reobserveFile?.(p, { mtimeMs: s.mtimeMs, size: s.size }, hashFileContent(Buffer.from(w.content, "utf-8")));
      } catch {
        /* best-effort */
      }
      const stats = formatLineStats(w.added, w.removed);
      if (w.fromPath) {
        summary.push(`~ moved ${w.fromPath} → ${w.path}${stats ? ` (${stats})` : ""}`);
        await emitFileDelta(p, "move", w.added + w.removed);
      } else {
        summary.push(`~ updated ${w.path}${stats ? ` (${stats})` : ""}`);
        await emitFileDelta(p, "update", w.added + w.removed);
      }
    }
    for (const d of deletes) {
      const p = resolve(ctx.cwd, d.path);
      const caseOnlyMove = writes.some((w) => w.fromPath === d.path && isCaseOnlyRename(resolve(ctx.cwd, d.path), resolve(ctx.cwd, w.path)));
      if (!caseOnlyMove && existsSync(p)) await rm(p);
      // Skip summarizing pure rename sources that already appear as "moved".
      if (writes.some((w) => w.fromPath === d.path)) continue;
      const stats = formatLineStats(0, d.removed);
      summary.push(`- deleted ${d.path}${stats ? ` (${stats})` : ""}`);
      await emitFileDelta(p, "delete", d.removed);
    }
  } catch (err) {
    const rollbackNote = await runPatchRollback(rollback, rollbackAdds);
    return {
      content: `patch aborted: ${summary.join("\n")}\nerror: ${(err as Error).message}\n${rollbackNote}`,
      isError: true,
    };
  }

  const touched = [...adds, ...writes].map((f) => resolve(ctx.cwd, f.path));
  const note = await composeTouchedPathNotices(touched, ctx);
  return {
    content: `applied ${ops.length} file operation(s):\n${summary.join("\n")}${note}`,
    structuredContent: {
      operations: ops.length,
      added: adds.length,
      updated: pendingUpdates.size,
      deleted: deletes.length,
    },
  };
}

export const applyPatchTool: ToolDef<typeof schema> = {
  name: "apply_patch",
  exposure: "direct",
  description:
    "Multi-file patch: validates every hunk against current files first (no writes if any hunk fails); " +
    "commits sequentially and rolls every touched path back if a mid-commit write fails. Prefer when several files/hunks change together. " +
    "Format: `*** Begin Patch` … `*** End Patch` with `*** Add File: path` (must not exist), `*** Delete File: path`, " +
    "`*** Update File: path` (+ `*** Move to: newpath`) and `@@` hunks (`-`/`+` lines; `@@ anchor`; `*** End of File`). " +
    "On hunk failure adjust context from the error — don't resubmit the same patch. Don't mix with edit_file/write_file on the same path.",
  inputSchema: schema,
  outputSchema: z.object({
    operations: z.number(),
    added: z.number(),
    updated: z.number(),
    deleted: z.number(),
  }),
  permission: "write",
  permissionDomain: { kind: "multi-target" },
  replay: "never",
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    let ops: FileOp[];
    try {
      ops = parsePatch(input.patch);
    } catch (err) {
      return {
        content: `parse error: ${(err as Error).message}`,
        isError: true,
      };
    }
    if (ops.length === 0) {
      return { content: "patch contained no file operations", isError: true };
    }

    const droppedPaths = new Set<string>();
    if (ctx.isCompactedDroppedPath) {
      for (const op of ops) {
        const abs = resolve(ctx.cwd, op.path);
        if (ctx.isCompactedDroppedPath(abs)) droppedPaths.add(abs);
      }
    }
    const withDroppedHint = <T extends { content: string; isError?: boolean | undefined }>(result: T): T => {
      if (droppedPaths.size === 0) return result;
      const hint =
        `\nThis file's earlier content was dropped during context compaction — ` +
        `call read_file on ${[...droppedPaths].join(", ")} before retrying.`;
      return { ...result, content: `${result.content}${hint}` };
    };

    const guarded = await guardPatchPaths(ops, ctx);
    if (guarded) return guarded;

    // Lock every path the patch will touch (incl. move destinations) for the
    // read→compute→commit window so parallel workers cannot interleave.
    const lockPaths: string[] = [];
    for (const op of ops) {
      lockPaths.push(resolve(ctx.cwd, op.path));
      if (op.moveTo) lockPaths.push(resolve(ctx.cwd, op.moveTo));
    }

    return withWriteLocks(lockPaths, async () => {
      const baseline = await readPatchBaselines(ops, ctx);
      if (!baseline.ok) return withDroppedHint(baseline.result);
      const { originals, originalHadBom, baselines } = baseline.baselines;
      const planned = await computePatchPlan(ops, ctx, originals, originalHadBom);
      if (!planned.ok) return withDroppedHint(planned.result);
      const stale = await verifyPatchFreshness(ctx, baselines, planned.plan.adds, planned.plan.writes);
      if (stale) return withDroppedHint(stale);
      return commitPatchChanges(ops, ctx, planned.plan);
    });
  },
};
