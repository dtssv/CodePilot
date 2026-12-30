// write_file: write text content to a file. Auto-creates parent dirs.

import { z } from "zod";
import { mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { guardDeliveryWrite, guardFreshWrite, composeWriteResultNotices, guardPath } from "./shared.js";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { withWriteLocks } from "./writeLock.js";
import { restoreUtf8Bom, stripUtf8Bom } from "./utf8Bom.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { assertWriteBaseline, captureWriteBaseline, type WriteBaseline } from "./writeBaseline.js";

const schema = z.object({
  path: z.string().describe("Absolute or cwd-relative path."),
  content: z.string().describe("UTF-8 file body."),
  createDirs: z.boolean().optional().describe("Create parents (default true)."),
  append: z.boolean().optional().describe("Append instead of overwrite; no prior read required."),
});

function observeDrift(
  ctx: {
    observeFile?: ((p: string, st: { mtimeMs: number; size: number }, hash?: string) => void) | undefined;
  },
  p: string,
  check: {
    currentRaw?: string | undefined;
    currentStat?: { mtimeMs: number; size: number } | undefined;
  },
): void {
  if (check.currentRaw === undefined || !check.currentStat) return;
  try {
    ctx.observeFile?.(p, check.currentStat, hashFileContent(Buffer.from(check.currentRaw, "utf-8")));
  } catch {
    /* best-effort: keep the conflict visible to later writes */
  }
}

export const writeFileTool: ToolDef<typeof schema> = {
  name: "write_file",
  exposure: "direct",
  description:
    "Create/overwrite a text file (`path` + `content`). Identical content is a no-op. " +
    "Overwriting a previously-read file changed on disk is refused as stale; new files and `append:true` are always allowed. " +
    "For files exceeding one response, write chunks with `append:true`. Use edit_file for partial edits, bash for processes. " +
    "Never write secrets; sandbox/delivery guards apply outside allowed roots.",
  inputSchema: schema,
  outputSchema: z.object({
    path: z.string(),
    bytes: z.number(),
    lines: z.number(),
    mode: z.enum(["create", "overwrite", "append", "unchanged"]),
  }),
  permission: "write",
  permissionDomain: {
    kind: "path",
    inputField: "path",
    streamingPrecheck: true,
  },
  replay: "never",
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    const guard = await guardPath(ctx, input.path, "write");
    if (guard) return guard;
    const delivery = await guardDeliveryWrite(ctx, input.path);
    if (delivery) return delivery;
    const p = resolve(ctx.cwd, input.path);
    return withWriteLocks([p], async () => {
      if (input.createDirs !== false) {
        await mkdir(dirname(p), { recursive: true });
      }
      let baseline: WriteBaseline | null = null;
      try {
        baseline = await captureWriteBaseline(p);
      } catch {
        baseline = null;
      }
      const existed = baseline !== null;
      const preStat = baseline ? { mtimeMs: baseline.mtimeMs, size: baseline.size } : null;
      const appending = input.append === true;
      // Preserve an existing UTF-8 BOM on overwrite when the model body omits it
      // (common after read_file). Append never injects a mid-file BOM.
      let toWrite = input.content;
      if (!appending && baseline) {
        const priorBom = stripUtf8Bom(baseline.raw).hadBom;
        const body = stripUtf8Bom(input.content);
        toWrite = restoreUtf8Bom(body.text, priorBom || body.hadBom);
      }
      const lines = input.content.length === 0 ? 0 : input.content.split(/\r?\n/).length;
      // Exact-byte no-op: the target is already in the requested state, so do
      // not rewrite (which would churn mtime / formatters) or run write guards.
      if (!appending && baseline && toWrite === baseline.raw) {
        const fresh = await assertWriteBaseline(p, baseline);
        if (!fresh.ok) {
          observeDrift(ctx, p, fresh);
          return {
            content: `write_file failed: ${fresh.message}`,
            isError: true,
          };
        }
        return {
          content: `write_file: no changes to apply on ${p} (content already matched).`,
          structuredContent: {
            path: p,
            bytes: Buffer.byteLength(toWrite, "utf-8"),
            lines,
            mode: "unchanged",
          },
        };
      }
      // Overwrite of an existing file: if it was observed this session and has
      // changed on disk since, refuse as stale. Never-observed files are allowed
      // (the baseline check still guards concurrent edits during this call).
      // Append and create-new skip the gate.
      if (!appending) {
        const fresh = await guardFreshWrite(ctx, p, preStat, baseline?.raw);
        if (fresh) return fresh;
      }
      if (baseline) {
        const fresh = await assertWriteBaseline(p, baseline);
        if (!fresh.ok) {
          observeDrift(ctx, p, fresh);
          return {
            content: `write_file failed: ${fresh.message}`,
            isError: true,
          };
        }
      } else if (!appending) {
        try {
          await stat(p);
          return {
            content: `write_file failed: ${p} appeared on disk after planning (FILE_UNEXPECTEDLY_MODIFIED). Re-read and retry against current contents.`,
            isError: true,
          };
        } catch {
          /* still absent — create */
        }
      }
      if (appending) {
        // Append reads through and rewrites atomically: a direct O_APPEND write
        // follows whatever the path resolves to at write time, so a symlink
        // swapped in after validation writes through to its target. Rename
        // semantics close that — the result is always a fresh inode at the
        // workspace path and no outside file is ever written.
        const prior = baseline?.raw ?? "";
        await atomicWriteFile(p, prior + toWrite, "utf-8");
      } else {
        await atomicWriteFile(p, toWrite, "utf-8");
      }
      try {
        const s = await stat(p);
        // After an append we don't hold the full file, so only hash on overwrite.
        const hash = appending ? undefined : hashFileContent(Buffer.from(toWrite, "utf-8"));
        ctx.reobserveFile?.(p, { mtimeMs: s.mtimeMs, size: s.size }, hash);
      } catch {
        /* best-effort */
      }
      const verb = appending ? (existed ? "appended to" : "created") : existed ? "overwrote" : "wrote";
      const note = await composeWriteResultNotices(p, ctx);
      // Diff stays on the permission preview / UI — do not re-send into
      // tool_result; every edit would otherwise cost ~40 lines.
      return {
        content: `${verb} ${p} (${Buffer.byteLength(toWrite, "utf-8")} bytes, ${lines} lines${appending ? ", append mode" : ""})${note}`,
        structuredContent: {
          path: p,
          bytes: Buffer.byteLength(toWrite, "utf-8"),
          lines,
          mode: appending ? "append" : existed ? "overwrite" : "create",
        },
      };
    });
  },
};
