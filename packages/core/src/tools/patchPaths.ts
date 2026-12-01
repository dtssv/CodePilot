/**
 * Header-only path scan for apply_patch bodies. Shared by the tool and the
 * permission primary-arg extractor so both see the same Add/Update/Delete/Move
 * targets without importing the full patch engine (avoids an init cycle).
 */

const PATH_HEADER_PREFIXES = [
  "*** Add File: ",
  "*** Update File: ",
  "*** Delete File: ",
  "*** Move to: ",
] as const;

/** Paths named in patch headers (no hunk parse). Order follows the file. */
export function pathsFromPatchHeaders(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    for (const prefix of PATH_HEADER_PREFIXES) {
      if (line.startsWith(prefix)) {
        const p = line.slice(prefix.length).trim();
        if (p) paths.push(p);
        break;
      }
    }
  }
  return paths;
}
