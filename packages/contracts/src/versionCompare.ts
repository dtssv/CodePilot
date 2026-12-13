/** Version-string comparison for update decisions. Single-sourced here so
 * the engine self-updater and the IDE plugin updaters can never drift on what
 * "newer" means — a drifted comparison is a wrong update prompt, not a style
 * issue. Dependency-free: pure string logic over dotted/pre-release segments. */

/** Strip a leading `v`/`V` and surrounding whitespace: release tags carry the
 * prefix, package versions do not, and the comparison must not treat it as a
 * segment. */
export function normalizeVersion(v: string): string {
  return v.trim().replace(/^v/i, "");
}

/** Numeric-aware segment comparison: segments split on `.`/`+`/`-` compare
 * numerically when both sides are numeric, lexically otherwise; missing
 * segments count as "0". Returns negative/positive/zero like a comparator. */
export function compareVersions(a: string, b: string): number {
  const pa = normalizeVersion(a).split(/[.+-]/);
  const pb = normalizeVersion(b).split(/[.+-]/);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
