/** First paint mounts only the recent tail; scrolling up reveals earlier blocks. */
export const TRANSCRIPT_TAIL_BLOCKS = 48;
/** Reveal a smaller slice than the first paint so an upward scroll stays smooth. */
export const TRANSCRIPT_BACKFILL_BLOCKS = 16;
/** Start revealing before the viewport hits the mounted cliff. */
export const TRANSCRIPT_REVEAL_PX = 240;
/** Hard cap on mounted blocks so a long session cannot grow the DOM without bound. */
export const TRANSCRIPT_MOUNTED_CAP = 96;
/** Pixel estimate used for the unmounted prefix/suffix spacers. */
export const TRANSCRIPT_BLOCK_ESTIMATE_PX = 72;

/**
 * Index of the first block to mount.
 *
 * `revealStartKey` pins the window to a block the user has scrolled up to.
 * A history prepend inserts blocks before that key, so the same block stays
 * the first mounted one and the new prefix appears above it.
 */
export function transcriptWindowStart(keys: readonly string[], revealStartKey: string | null, tail: number = TRANSCRIPT_TAIL_BLOCKS): number {
  if (revealStartKey) {
    const idx = keys.indexOf(revealStartKey);
    if (idx >= 0) return idx;
  }
  return Math.max(0, keys.length - tail);
}

export interface TranscriptWindowRange {
  start: number;
  end: number;
}

/** Inclusive-exclusive mount range. The tail window keeps `end` at the last block. */
export function transcriptWindowRange(
  keys: readonly string[],
  revealStartKey: string | null,
  tail: number = TRANSCRIPT_TAIL_BLOCKS,
  cap: number = TRANSCRIPT_MOUNTED_CAP,
): TranscriptWindowRange {
  const start = transcriptWindowStart(keys, revealStartKey, tail);
  const window = revealStartKey ? cap : Math.min(tail, cap);
  return { start, end: Math.min(keys.length, start + window) };
}

/** Slide the window toward later blocks while keeping the mounted count capped. */
export function transcriptWindowAfterScrollDown(
  keys: readonly string[],
  start: number,
  cap: number = TRANSCRIPT_MOUNTED_CAP,
  step: number = TRANSCRIPT_BACKFILL_BLOCKS,
): TranscriptWindowRange {
  const nextStart = Math.min(Math.max(0, keys.length - cap), start + step);
  if (nextStart + cap >= keys.length) {
    return {
      start: Math.max(0, keys.length - Math.min(TRANSCRIPT_TAIL_BLOCKS, cap)),
      end: keys.length,
    };
  }
  return { start: nextStart, end: Math.min(keys.length, nextStart + cap) };
}

/** Key that should stay mounted when older blocks are prepended while the user is reading upward. */
export function pinnedStartKeyAfterPrepend(
  previousKeys: readonly string[],
  nextKeys: readonly string[],
  previousStart: number,
  revealStartKey: string | null,
  pinned: boolean,
): string | null {
  if (revealStartKey) return revealStartKey;
  if (!pinned || previousKeys.length === 0 || nextKeys.length <= previousKeys.length) return null;
  if (nextKeys[0] === previousKeys[0]) return null;
  const idx = Math.min(Math.max(0, previousStart), previousKeys.length - 1);
  return previousKeys[idx] ?? null;
}
