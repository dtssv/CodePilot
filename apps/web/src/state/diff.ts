// Turning a file-mutating tool call into something reviewable. The protocol
// carries the tool *inputs* (`write_file` → full content, `edit_file` →
// search/replace pairs), not diffs, so we derive the view model from those
// inputs. For `edit_file` we show the exact search/replace text submitted; for
// `write_file` the whole file as an insertion.

import { FILE_MUTATION_TOOLS, type FileWriteManifestEntry } from "@codepilot/contracts/fileWrites.js";

export type DiffLineKind = "add" | "remove" | "context" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface DiffHunk {
 /** Shown above the hunk, e.g. "edit 2 of 3" or "new content". */
  label?: string;
  lines: DiffLine[];
}

export interface FileChange {
  path: string;
 /** What the tool call does to the file. */
  operation: "write" | "edit" | "patch";
  hunks: DiffHunk[];
 /** Counts for the summary badge. */
  added: number;
  removed: number;
 /** Set when the change is too large to render in full. */
  truncated?: boolean;
 /** Per-file attribution for composite changes (merged execution manifests):
  * exact per-file counts instead of an even split of the totals, plus the
  * whole-file flag consumers need for line accounting. Absent on single-file
  * changes, where the display path already is the file. */
  files?: Array<{
    path: string;
    added: number;
    removed: number;
    wholeFile: boolean;
  }>;
}

/** Cap on rendered lines per hunk — a 5k-line file must not freeze the tab. */
const MAX_LINES_PER_HUNK = 400;

export function isFileMutation(toolName: string): boolean {
  return FILE_MUTATION_TOOLS.has(toolName);
}

/**
 * Build the change view model for a tool call, or null when the call is not a
 * file mutation (or its input does not have the expected shape — a malformed
 * input should degrade to the raw JSON view, not throw).
 */
export function fileChangeFromToolCall(
  toolName: string,
  input: unknown,
): FileChange | null {
  if (!isFileMutation(toolName)) return null;
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;

  if (toolName === "apply_patch" && typeof o.patch === "string") {
    return fileChangeFromApplyPatch(o.patch);
  }

  const path = firstString(o, ["path", "file_path", "filePath", "notebook_path"]);
  if (!path) return null;

  if (toolName === "write_file") {
    const content = typeof o.content === "string" ? o.content : "";
    const { lines, total, truncated } = toLines(content, "add");
    return {
      path,
      operation: "write",
      hunks: [{ label: "new content", lines }],
      // Count full line total before render truncation so the +N badge matches disk.
      added: total,
      removed: 0,
      truncated,
    };
  }

  if (toolName === "edit_file") {
    const edits = readEdits(o);
    if (edits.length === 0) return null;
    const hunks: DiffHunk[] = [];
    let added = 0;
    let removed = 0;
    let truncated = false;
    edits.forEach((edit, i) => {
      const before = toLines(edit.search, "remove");
      const after = toLines(edit.replace, "add");
      truncated = truncated || before.truncated || after.truncated;
      removed += before.total;
      added += after.total;
      const label =
        edits.length > 1 ? `edit ${i + 1} of ${edits.length}` : undefined;
      const lines: DiffLine[] = [...before.lines, ...after.lines];
      if (edit.global_replace || edit.regex) {
        lines.unshift({
          kind: "meta",
          text: [
            edit.global_replace ? "every occurrence" : null,
            edit.regex ? "regex search" : null,
          ]
            .filter(Boolean)
            .join(", "),
        });
      }
      hunks.push({ label, lines });
    });
    return { path, operation: "edit", hunks, added, removed, truncated };
  }

 // notebook_edit (and any other mutate tool with a bare path): path alone.
  return {
    path,
    operation: "patch",
    hunks: [],
    added: 0,
    removed: 0,
  };
}

/**
 * Merge a code_mode write manifest into one reviewable change. Entries are
 * independent nested executions in order; the composite follows the
 * apply_patch multi-file precedent — one card, joined path title, per-file
 * hunk labels, summed counts. Repeated writes to the same file keep every
 * hunk: the card reviews what the execution did, not just the end state.
 */
export function fileChangeFromManifest(
  entries: readonly FileWriteManifestEntry[],
): FileChange | null {
  // Keep entry/change pairs aligned: a dropped unrenderable entry must not
  // shift the inputs out from under the surviving changes.
  const pairs = entries
    .map((e) => ({ entry: e, change: fileChangeFromToolCall(e.tool, e.input) }))
    .filter((p): p is { entry: FileWriteManifestEntry; change: FileChange } => p.change !== null);
  if (pairs.length === 0) return null;
  const filesOf = (
    pairsList: Array<{ entry: FileWriteManifestEntry; change: FileChange }>,
  ) =>
    pairsList.map(({ entry, change }) => {
      const input = entry.input;
      const append =
        input !== null &&
        typeof input === "object" &&
        (input as Record<string, unknown>).append === true;
      return {
        path: change.path,
        added: change.added,
        removed: change.removed,
        wholeFile: change.operation === "write" && !append,
      };
    });
  if (pairs.length === 1) {
    return { ...pairs[0]!.change, files: filesOf(pairs) };
  }
  const changes = pairs.map((p) => p.change);

  const multi = changes.length > 1;
  const hunks: DiffHunk[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;
  for (const c of changes) {
    added += c.added;
    removed += c.removed;
    truncated = truncated || c.truncated === true;
    for (const h of c.hunks) {
      hunks.push({
        ...h,
        label: h.label ? `${c.path} — ${h.label}` : c.path,
      });
    }
  }
  const paths = [...new Set(changes.map((c) => c.path))];
  const operations = new Set(changes.map((c) => c.operation));
  const files = filesOf(pairs);
  return {
    path: paths.join(", "),
    operation: operations.size === 1 ? changes[0]!.operation : "patch",
    hunks,
    added,
    removed,
    truncated: truncated || undefined,
    files,
  };
}

/** Build a reviewable change from an apply_patch body (files + +/- lines). */
function fileChangeFromApplyPatch(patch: string): FileChange | null {
  const touches: Array<{ op: "add" | "update" | "delete"; path: string }> = [];
  for (const line of patch.split(/\r?\n/)) {
    for (const [prefix, op] of [
      ["*** Add File: ", "add"],
      ["*** Update File: ", "update"],
      ["*** Delete File: ", "delete"],
    ] as const) {
      if (line.startsWith(prefix)) {
        const p = line.slice(prefix.length).trim();
        if (p) touches.push({ op, path: p });
        break;
      }
    }
  }
  if (touches.length === 0) return null;

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line === "*** Begin Patch" || line === "*** End Patch" || line === "*** End of File") continue;
    if (line.startsWith("*** ")) {
      lines.push({ kind: "meta", text: line.slice(4) });
      continue;
    }
    if (line.startsWith("@@")) {
      lines.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added++;
      if (lines.length < MAX_LINES_PER_HUNK) lines.push({ kind: "add", text: line.slice(1) });
      else truncated = true;
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      removed++;
      if (lines.length < MAX_LINES_PER_HUNK) lines.push({ kind: "remove", text: line.slice(1) });
      else truncated = true;
      continue;
    }
    if (line.startsWith(" ")) {
      if (lines.length < MAX_LINES_PER_HUNK) lines.push({ kind: "context", text: line.slice(1) });
      else truncated = true;
    }
  }
  if (truncated) {
    lines.push({ kind: "meta", text: `… remaining patch lines not shown` });
  }

  const path =
    touches.length === 1
      ? touches[0]!.path
      : touches.map((t) => (t.op === "add" ? `+${t.path}` : t.op === "delete" ? `−${t.path}` : t.path)).join(", ");
  const allAdd = touches.every((t) => t.op === "add");
  return {
    path,
    operation: allAdd ? "write" : "patch",
    hunks: lines.length ? [{ label: touches.length === 1 ? undefined : `${touches.length} files`, lines }] : [],
    added,
    removed,
    truncated: truncated || undefined,
  };
}

interface EditSpec {
  search: string;
  replace: string;
  global_replace?: boolean;
  regex?: boolean;
}

function readEdits(o: Record<string, unknown>): EditSpec[] {
  if (Array.isArray(o.edits)) {
    return o.edits
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => ({
        search: typeof e.search === "string" ? e.search : "",
        replace: typeof e.replace === "string" ? e.replace : "",
        global_replace: e.global_replace === true,
        regex: e.regex === true,
      }))
      .filter((e) => e.search !== "" || e.replace !== "");
  }
  if (typeof o.search === "string") {
    return [
      {
        search: o.search,
        replace: typeof o.replace === "string" ? o.replace : "",
        global_replace: o.global_replace === true,
        regex: o.regex === true,
      },
    ];
  }
  return [];
}

function toLines(
  text: string,
  kind: DiffLineKind,
): { lines: DiffLine[]; total: number; truncated: boolean } {
  if (text === "") return { lines: [], total: 0, truncated: false };
  const all = text.split("\n");
  const kept = all.slice(0, MAX_LINES_PER_HUNK);
  const lines: DiffLine[] = kept.map((text) => ({ kind, text }));
  if (all.length > kept.length) {
    lines.push({
      kind: "meta",
      text: `… ${all.length - kept.length} more line(s) not shown`,
    });
    return { lines, total: all.length, truncated: true };
  }
  return { lines, total: all.length, truncated: false };
}

function firstString(
  o: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}
