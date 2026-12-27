// apply_patch format parsing: the pure text-to-FileOp phase. The patch grammar
// (Add/Delete/Update File between Begin/End Patch markers) parses here; hunk
// application lives in apply_patch_hunks.ts, commit orchestration in
// apply_patch.ts.

import { pathsFromPatchHeaders } from "@codepilot/platform/patchPaths.js";

export interface FileOp {
  kind: "add" | "delete" | "update";
  path: string;
  /** For `update` with `*** Move to:` — write result to this path and delete `path`. */
  moveTo?: string | undefined;
  /** For `add`: the full file content. */
  content?: string | undefined;
  /** For `update`: ordered list of hunks. */
  hunks?: Hunk[] | undefined;
}

export interface Hunk {
  /** Context + changes lines. Each entry: {type: 'ctx'|'del'|'add', text}. */
  lines: { type: "ctx" | "del" | "add"; text: string }[];
  /** Optional single-line anchor from `@@ <text>` (change_context). */
  changeContext?: string | undefined;
  /** Prefer matching from EOF (`*** End of File` seek). */
  eof?: boolean | undefined;
}

/** True when `line` starts the next file op (or ends the patch).
 * Note: `*** End of File` is a *hunk* seek marker, not a section end — only
 * `*** End File` closes a file op. */
function isPatchSectionEnd(line: string | undefined): boolean {
  if (line === undefined) return true;
  return (
    line === "*** End File" ||
    line === "*** End Patch" ||
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Update File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Move to: ")
  );
}

/**
 * Consume an optional `*** End File` marker. Models often omit it and jump
 * straight to the next file header or `*** End Patch` — accept both.
 */
function consumeOptionalEndFile(rawLines: string[], i: number, end: number): number {
  if (i < rawLines.length && rawLines[i] === "*** End File") return i + 1;
  // Omitted End File is fine when we're at End Patch or the next file op.
  if (i === end || (i < end && isPatchSectionEnd(rawLines[i]))) return i;
  return i;
}

/** Paths touched by an apply_patch body (headers only — no full parse). */
export function pathsFromApplyPatch(patch: string): string[] {
  return pathsFromPatchHeaders(patch);
}

/** Parse the apply_patch format into a list of file operations. */
export function parsePatch(patch: string): FileOp[] {
  const rawLines = patch.split(/\r?\n/);
  // Strip a leading/trailing blank line that copy-paste often introduces.
  while (rawLines.length > 0 && rawLines[0]!.trim() === "") rawLines.shift();
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") rawLines.pop();

  if (rawLines[0] !== "*** Begin Patch") {
    throw new Error("patch must start with `*** Begin Patch`");
  }
  if (rawLines[rawLines.length - 1] !== "*** End Patch") {
    throw new Error("patch must end with `*** End Patch`");
  }

  const ops: FileOp[] = [];
  let i = 1;
  const end = rawLines.length - 1;
  while (i < end) {
    const line = rawLines[i]!;
    if (line.startsWith("*** Add File: ")) {
      const path = line.slice("*** Add File: ".length);
      i++;
      const content: string[] = [];
      while (i < end && !isPatchSectionEnd(rawLines[i])) {
        content.push(rawLines[i]!);
        i++;
      }
      i = consumeOptionalEndFile(rawLines, i, end);
      ops.push({ kind: "add", path, content: content.join("\n") });
    } else if (line.startsWith("*** Delete File: ")) {
      ops.push({
        kind: "delete",
        path: line.slice("*** Delete File: ".length),
      });
      i++;
    } else if (line.startsWith("*** Update File: ")) {
      const path = line.slice("*** Update File: ".length);
      i++;
      let moveTo: string | undefined;
      if (i < end && rawLines[i]!.startsWith("*** Move to: ")) {
        moveTo = rawLines[i]!.slice("*** Move to: ".length).trim();
        i++;
      }
      const hunks: Hunk[] = [];
      let current: Hunk | null = null;
      while (i < end && !isPatchSectionEnd(rawLines[i])) {
        const h = rawLines[i]!;
        if (h === "*** End of File") {
          // Start a new hunk that prefers matching from EOF.
          current = { lines: [], eof: true };
          hunks.push(current);
          i++;
          continue;
        }
        if (h.startsWith("@@")) {
          // Start a new hunk. Text after `@@` is a single-line change_context
          // anchor; used when the full ctx+del block is ambiguous.
          const anchor = h.slice(2).trim();
          current = { lines: [], changeContext: anchor || undefined };
          hunks.push(current);
          i++;
          continue;
        }
        if (!current) {
          // Lines before the first @@ — treat as context for an implicit hunk.
          current = { lines: [] };
          hunks.push(current);
        }
        if (h.startsWith("-")) {
          current.lines.push({ type: "del", text: h.slice(1) });
        } else if (h.startsWith("+")) {
          current.lines.push({ type: "add", text: h.slice(1) });
        } else if (h.startsWith(" ")) {
          current.lines.push({ type: "ctx", text: h.slice(1) });
        } else if (h === "") {
          current.lines.push({ type: "ctx", text: "" });
        } else {
          current.lines.push({ type: "ctx", text: h });
        }
        i++;
      }
      i = consumeOptionalEndFile(rawLines, i, end);
      ops.push({ kind: "update", path, moveTo, hunks });
    } else if (line === "*** End File") {
      // Stray End File between ops — ignore.
      i++;
    } else {
      throw new Error(`unexpected line in patch: ${line}`);
    }
  }
  return ops;
}
