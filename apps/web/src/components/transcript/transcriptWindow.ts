/** First paint mounts only the recent tail; scrolling up reveals earlier blocks. */
export const TRANSCRIPT_TAIL_BLOCKS = 48;
/** Reveal a smaller slice than the first paint so an upward scroll stays smooth. */
export const TRANSCRIPT_BACKFILL_BLOCKS = 16;
/** Start revealing before the viewport hits the mounted cliff. */
export const TRANSCRIPT_REVEAL_PX = 240;

/**
 * Index of the first block to mount.
 *
 * `revealStartKey` pins the window to a block the user has scrolled up to.
 * A history prepend inserts blocks before that key, so the same block stays
 * the first mounted one and the new prefix appears above it.
 */
export function transcriptWindowStart(
  keys: readonly string[],
  revealStartKey: string | null,
  tail: number = TRANSCRIPT_TAIL_BLOCKS,
): number {
  if (revealStartKey) {
    const idx = keys.indexOf(revealStartKey);
    if (idx >= 0) return idx;
  }
  return Math.max(0, keys.length - tail);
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
