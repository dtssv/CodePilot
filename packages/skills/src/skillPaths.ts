/** Segment-aware glob matching for skill `paths`. `*` and `?` never cross
 * `/`; `**` matches any number of whole segments. Anchored at both ends. */
export function skillPathGlobMatch(pattern: string, relPath: string): boolean {
  const pat = pattern.replace(/^\.\//, "");
  const value = relPath.replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < pat.length) {
    const c = pat[i]!;
    if (c === "*") {
      if (pat[i + 1] === "*") {
        const preceded = i === 0 || pat[i - 1] === "/";
        const followedBySlash = pat[i + 2] === "/";
        if (preceded && followedBySlash) {
          re += "(?:[^/]+/)*";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  try {
    return new RegExp(re).test(value);
  } catch {
    return false;
  }
}

export function skillMatchesRelPath(paths: readonly string[] | undefined, relPath: string): boolean {
  if (!paths || paths.length === 0) return false;
  const normalised = relPath.replace(/\\/g, "/");
  return paths.some((pattern) => skillPathGlobMatch(pattern, normalised));
}
