/** Selection semantics for transcript actions: only text whose range is fully
 * contained inside the transcript root may be copied or quoted. A range that
 * starts outside the transcript (for example in the composer or sidebar) is
 * rejected even when its visible text overlaps transcript content. */

export interface SelectionRangeLike {
  commonAncestorContainer: Node;
}

export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): SelectionRangeLike;
  toString(): string;
}

export function selectedTextInRoot(root: { contains(node: Node): boolean } | null | undefined, selection: SelectionLike | null | undefined): string {
  if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return "";
  return selection.toString().trim();
}
