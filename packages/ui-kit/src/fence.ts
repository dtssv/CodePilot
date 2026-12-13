export interface FenceOpen {
  /** Backtick count of the opening fence (>= 3). */
  ticks: number;
  /** Info string after the opening backticks, trimmed (the language). */
  info: string;
}

const FENCE_LINE = /^(`{3,})([^\n`]*)$/;

/** Parse a trimmed line as a fence delimiter, or null when it is not one. */
export function parseFenceLine(trimmedLine: string): FenceOpen | null {
  const m = trimmedLine.match(FENCE_LINE);
  if (!m) return null;
  return { ticks: m[1]!.length, info: (m[2] ?? "").trim() };
}

/** True when `trimmedLine` CLOSES a fence opened with `openTicks` backticks:
 * backticks at least the opener length and no info string (bare fence). */
export function isFenceClose(trimmedLine: string, openTicks: number): boolean {
  const f = parseFenceLine(trimmedLine);
  return f !== null && f.ticks >= openTicks && f.info === "";
}

