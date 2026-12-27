/**
 * Compact before/after preview for permission cards. Uses a longest-common
 * subsequence so unchanged lines stay context and only the real edits show
 * as removals and additions.
 */

const DEFAULT_MAX = 80;

function lcsPairs(before: string[], after: string[]): Array<[number, number]> {
  const rows = before.length + 1;
  const cols = after.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      dp[i]![j] = before[i] === after[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** Format a short unified-style preview of `before` → `after`. */
export function previewTextDiff(path: string, before: string, after: string, maxLines = DEFAULT_MAX): string {
  if (before === after) return `${path}\n(no changes)`;
  const a = before.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const pairs = lcsPairs(a, b);
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let j = 0;
  const flush = (iEnd: number, jEnd: number): void => {
    for (let k = i; k < iEnd; k++) lines.push(`-${a[k]}`);
    for (let k = j; k < jEnd; k++) lines.push(`+${b[k]}`);
  };
  for (const [pi, pj] of pairs) {
    flush(pi, pj);
    lines.push(` ${a[pi]}`);
    i = pi + 1;
    j = pj + 1;
  }
  flush(a.length, b.length);
  const body = lines.slice(2);
  const firstChange = body.findIndex((line) => line.startsWith("+") || line.startsWith("-"));
  const lastChange = body.length - 1 - [...body].reverse().findIndex((line) => line.startsWith("+") || line.startsWith("-"));
  const ctx = 2;
  const from = Math.max(0, firstChange - ctx);
  const to = Math.min(body.length - 1, lastChange + ctx);
  const window = body.slice(from, to + 1);
  const header = `@@ -1,${a.length} +1,${b.length} @@`;
  const out = [`--- a/${path}`, `+++ b/${path}`, header, ...window];
  if (window.length > maxLines) {
    const head = out.slice(0, 3 + Math.floor(maxLines * 0.7));
    const tail = out.slice(-Math.floor(maxLines * 0.3));
    return [...head, `… (${window.length - maxLines} more lines) …`, ...tail].join("\n");
  }
  return out.join("\n");
}
