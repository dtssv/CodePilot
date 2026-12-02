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
}

function unquote(p: string): string {
  // git quotes paths with spaces/non-ASCII as "a/b c". The common case is
  // unquoted; strip quotes best-effort for display.
  return p.replace(/^"/, "").replace(/"$/, "");
}

/** Parse the `diff --git a/<old> b/<new>` header line. */
export function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
  if (!m) return null;
  return { oldPath: unquote(m[1]!), newPath: unquote(m[2]!) };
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
  return sections;
}

/** Strip the file headers, keeping only hunks for display. */
export function hunkLines(section: DiffFileSection): string[] {
  const start = section.lines.findIndex((l) => l.startsWith("@@"));
  return start < 0 ? [] : section.lines.slice(start);
}
