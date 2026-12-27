// ls: list a directory (one level deep, with type markers).

import { z } from "zod";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { guardPath } from "./shared.js";

const schema = z.object({
  path: z.string().optional().describe("Directory to list (default: session cwd)."),
  maxEntries: z.number().int().positive().max(5000).optional().describe("Cap on entries returned (default 500)."),
  showHidden: z.boolean().optional().describe("Include dotfiles (default false)."),
});

const outputSchema = z.object({
  entries: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["d", "l", "-"]),
    }),
  ),
  truncated: z.boolean(),
});

export const lsTool: ToolDef<typeof schema> = {
  name: "ls",
  description: "List one directory level (`d name/`, `- file`, `@` symlink). Use `glob` for recursive trees.",
  // Directory listing is a composition target in normal sessions: code_mode
  // exposes the same operation as its ls() helper, while sub-agent registries
  // (which have no code_mode discovery path) still receive the full curated
  // table. Keeping it off the direct wire avoids a fourth overlapping
  // read-discovery primitive beside glob/grep/read_file.
  exposure: "deferred",
  inputSchema: schema,
  outputSchema,
  permission: "read",
  permissionDomain: { kind: "path", inputField: "path" },
  async execute(input, ctx) {
    const guard = await guardPath(ctx, input.path ?? ".", "read");
    if (guard) return guard;
    const dir = resolve(ctx.cwd, input.path ?? ".");
    const max = input.maxEntries ?? 500;
    const showHidden = input.showHidden ?? false;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      return {
        content: `cannot read ${dir}: ${(err as Error).message}`,
        isError: true,
      };
    }
    const BYTE_BUDGET = 32 * 1024;
    const filtered = entries
      .filter((e) => showHidden || !e.name.startsWith("."))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });
    const lines: string[] = [];
    const structuredEntries: { name: string; kind: "d" | "l" | "-" }[] = [];
    let used = 0;
    let truncatedByBytes = false;
    for (const e of filtered.slice(0, max)) {
      const kind = e.isSymbolicLink() ? "l" : e.isDirectory() ? "d" : "-";
      let suffix = "";
      if (e.isSymbolicLink()) suffix = "@";
      else if (e.isDirectory()) suffix = "/";
      else if (e.name.endsWith(".sock")) suffix = "=";
      const line = `${kind} ${e.name}${suffix}`;
      const add = Buffer.byteLength(line, "utf-8") + (lines.length > 0 ? 1 : 0);
      if (used + add > BYTE_BUDGET) {
        truncatedByBytes = true;
        break;
      }
      lines.push(line);
      structuredEntries.push({ name: e.name, kind: kind as "d" | "l" | "-" });
      used += add;
    }
    const body = lines.join("\n") || "(empty)";
    const notes: string[] = [];
    if (filtered.length > max) {
      notes.push(`[truncated at ${max} entries; ${filtered.length - max} more not shown]`);
    }
    if (truncatedByBytes) {
      notes.push(`[truncated at ${BYTE_BUDGET} byte budget]`);
    }
    return {
      content: notes.length > 0 ? `${body}\n\n${notes.join("\n")}` : body,
      structuredContent: {
        entries: structuredEntries,
        truncated: filtered.length > max || truncatedByBytes,
      },
    };
  },
};
