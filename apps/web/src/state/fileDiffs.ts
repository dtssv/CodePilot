// Per-file change view model for the trajectory's changed-files tab. Rows
// already carry the tool-call diff model; this groups those observations by
// canonical workspace path so a file can show every edit made to it.

import { canonicalTouchedPath } from "@codepilot/filechange/touchedFiles.js";
import type { DiffHunk, DiffLine, FileChange } from "./diff.js";
import type { Row } from "./rows.js";

function canonicalKey(raw: string, cwd?: string): string {
  return canonicalTouchedPath(raw, cwd).key;
}

function cleanHunkLabel(label: string | undefined, rawPath: string): string | undefined {
  if (!label) return undefined;
  if (label === rawPath) return undefined;
  if (label.startsWith(`${rawPath} `)) {
    return label.slice(rawPath.length + 1).replace(/^[—–-]\s*/, "");
  }
  return label;
}

/**
 * `apply_patch` may touch several files in one change. Its renderer emits one
 * hunk whose meta lines start each file section (`Add/Update/Delete File: p`).
 * Split those sections back out so each changed file can render its own diff.
 */
function splitApplyPatchSections(change: FileChange, cwd?: string): Map<string, FileChange> | null {
  const sections = new Map<string, { rawPath: string; lines: DiffLine[] }>();
  let current: string | null = null;
  let sawHeader = false;
  for (const hunk of change.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "meta") {
        const header = /^(?:Add|Update|Delete) File: (.+)$/.exec(line.text);
        if (header) {
          sawHeader = true;
          current = header[1]!.trim();
          const key = canonicalKey(current, cwd);
          if (!sections.has(key)) sections.set(key, { rawPath: current, lines: [] });
          continue;
        }
      }
      if (current === null) continue;
      const section = sections.get(canonicalKey(current, cwd));
      if (section) section.lines.push(line);
    }
  }
  if (!sawHeader || sections.size === 0) return null;
  const out = new Map<string, FileChange>();
  for (const [key, section] of sections) {
    const added = section.lines.filter((line) => line.kind === "add").length;
    const removed = section.lines.filter((line) => line.kind === "remove").length;
    const { path } = canonicalTouchedPath(section.rawPath, cwd);
    out.set(key, {
      path,
      operation: "patch",
      hunks: section.lines.length > 0 ? [{ lines: section.lines }] : [],
      added,
      removed,
      ...(change.truncated ? { truncated: true } : {}),
    });
  }
  return out;
}

function filePartsForTarget(change: FileChange, targetKey: string, targetDisplay: string, cwd?: string): FileChange[] {
  if (change.files && change.files.length > 0) {
    const matching = change.files.filter((file) => canonicalKey(file.path, cwd) === targetKey);
    if (matching.length === 0) return [];
    if (change.files.length === 1) {
      const entry = matching[0]!;
      return [
        {
          ...change,
          path: targetDisplay,
          added: entry.added,
          removed: entry.removed,
          files: undefined,
        },
      ];
    }
    const rawPaths = [...new Set(matching.map((file) => file.path))];
    const hunks: DiffHunk[] = [];
    for (const hunk of change.hunks) {
      const raw = rawPaths.find((rawPath) => {
        const label = hunk.label ?? "";
        return label === rawPath || label.startsWith(`${rawPath} `);
      });
      if (!raw) continue;
      hunks.push({ ...hunk, label: cleanHunkLabel(hunk.label, raw) });
    }
    return [
      {
        path: targetDisplay,
        operation: change.operation,
        hunks,
        added: matching.reduce((sum, file) => sum + file.added, 0),
        removed: matching.reduce((sum, file) => sum + file.removed, 0),
        ...(change.truncated ? { truncated: true } : {}),
      },
    ];
  }

  const patchSections = change.operation === "patch" ? splitApplyPatchSections(change, cwd) : null;
  if (patchSections) {
    const section = patchSections.get(targetKey);
    if (!section) return [];
    return [{ ...section, path: targetDisplay }];
  }

  if (canonicalKey(change.path, cwd) !== targetKey) return [];
  return [{ ...change, path: targetDisplay }];
}

/** Combine every successful mutation row for one canonical workspace file.
 * Returns null when no loaded row contains diff details for that path (for
 * example a file reported by the server's whole-session ledger whose older
 * rows have not been loaded yet). */
export function fileChangeForPath(
  rows: readonly Row[],
  targetPath: string,
  cwd?: string,
): FileChange | null {
  const target = canonicalTouchedPath(targetPath, cwd);
  if (!target.key) return null;
  const changes: FileChange[] = [];
  for (const row of rows) {
    if (row.kind !== "tool" || !row.tool.change || row.tool.status === "error") continue;
    changes.push(...filePartsForTarget(row.tool.change, target.key, target.path, cwd));
  }
  if (changes.length === 0) return null;
  const hunks = changes.flatMap((change) => change.hunks);
  const operations = new Set(changes.map((change) => change.operation));
  return {
    path: target.path,
    operation: operations.size === 1 ? changes[0]!.operation : "patch",
    hunks,
    added: changes.reduce((sum, change) => sum + change.added, 0),
    removed: changes.reduce((sum, change) => sum + change.removed, 0),
    ...(changes.some((change) => change.truncated === true) ? { truncated: true } : {}),
  };
}
