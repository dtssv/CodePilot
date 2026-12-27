import { type DiffModel, parseGitDiffHeader, parseGitDiffModels } from "@codepilot/ui-kit";

/**
 * Parse a unified `git diff` into per-file sections. Pure; exported for tests.
 * The viewer needs file-level +/- counts and a way to slice one file's hunks
 * out of the whole-tree diff without extra round-trips.
 */

export interface DiffFileSection {
  /** Path after the `b/` prefix (or the `a/` path for deletions). */
  path: string;
  /** Previous path when the header records a rename. */
  oldPath?: string;
  added: number;
  removed: number;
  /** The raw lines of this file's section, header included. */
  lines: string[];
  isNew: boolean;
  isDeleted: boolean;
  /** Review model with inline spans, line numbers, rename/binary/no-newline
   * metadata shared with the web clients (parsed by @codepilot/ui-kit). */
  model: DiffModel;
}

/** Parse the `diff --git a/<old> b/<new>` header line. */
export function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
  return parseGitDiffHeader(line);
}

export function parseGitDiff(diff: string): DiffFileSection[] {
  const lines = diff.replace(/\n$/, "").split("\n");
  const sections: DiffFileSection[] = [];
  let cur: DiffFileSection | null = null;
  const flush = (): void => {
    if (cur) sections.push(cur);
    cur = null;
  };
  for (const line of lines) {
    const header = line.startsWith("diff --git ") ? parseGitHeader(line) : null;
    if (header) {
      flush();
      cur = {
        path: header.newPath,
        oldPath: header.oldPath,
        added: 0,
        removed: 0,
        lines: [line],
        isNew: false,
        isDeleted: false,
        model: parseGitDiffModels(line)[0]!,
      };
      continue;
    }
    if (!cur) continue; // preamble before the first header (shouldn't happen)
    cur.lines.push(line);
    if (line.startsWith("new file mode")) cur.isNew = true;
    else if (line.startsWith("deleted file mode")) cur.isDeleted = true;
    else if (line.startsWith("+++") || line.startsWith("---")) continue;
    else if (line.startsWith("+")) cur.added++;
    else if (line.startsWith("-")) cur.removed++;
  }
  flush();
  const models = parseGitDiffModels(diff);
  return sections.map((section, idx) => ({
    ...section,
    model: models[idx] ??
      parseGitDiffModels(section.lines.join("\n"))[0] ?? {
        binary: false,
        missingNewline: false,
        lines: [],
        added: section.added,
        removed: section.removed,
      },
  }));
}

/** Strip the file headers, keeping only hunks for display. */
export function hunkLines(section: DiffFileSection): string[] {
  const start = section.lines.findIndex((l) => l.startsWith("@@"));
  return start < 0 ? [] : section.lines.slice(start);
}
