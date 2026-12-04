// Tree grouping for the session picker: fork children nest under their
// parent with continuation-line prefixes. Roots sort by the newest activity
// in their whole subtree so a recently-continued branch floats its parent up.
// Orphaned nodes (parent deleted or outside the list) become roots, and so do
// nodes caught in a lineage cycle — corrupted provenance must never make a
// session vanish from the picker.

export interface SessionTreeInput {
  id: string;
  forkedFromId?: string;
  updatedAt: number;
}

export interface SessionTreeRow<T> {
  item: T;
  /** Pre-rendered tree prefix: "", "└─ ", "├─ ", possibly indented with
   * continuation lines — prepend it to the row label. */
  prefix: string;
  depth: number;
}

export function flattenSessionTree<T extends SessionTreeInput>(items: readonly T[]): SessionTreeRow<T>[] {
  const byId = new Map<string, { item: T; children: string[] }>();
  for (const item of items) byId.set(item.id, { item, children: [] });

  const roots: string[] = [];
  const parentOf = new Map<string, string>();
  for (const item of items) {
    const parent = item.forkedFromId;
    if (parent && parent !== item.id && byId.has(parent)) {
      byId.get(parent)!.children.push(item.id);
      parentOf.set(item.id, parent);
    } else {
      roots.push(item.id);
    }
  }

  // Cycle guard: a node that cannot reach any root by walking parents is
  // promoted to a root itself rather than disappearing.
  const reachesRoot = (id: string): boolean => {
    const seen = new Set<string>();
    let cur: string | undefined = id;
    while (cur !== undefined) {
      if (roots.includes(cur)) return true;
      if (seen.has(cur)) return false;
      seen.add(cur);
      cur = parentOf.get(cur);
    }
    return true; // no parent — a root already handled above
  };
  for (const item of items) {
    if (!roots.includes(item.id) && !reachesRoot(item.id)) {
      parentOf.delete(item.id);
      roots.push(item.id);
      // Re-home this node's children attachment: it no longer counts as a
      // child of its former parent in the cycle.
      const former = item.forkedFromId ? byId.get(item.forkedFromId) : undefined;
      if (former) former.children = former.children.filter((c) => c !== item.id);
    }
  }

  // Latest activity per subtree, computed bottom-up with memoization.
  const activity = new Map<string, number>();
  const computeActivity = (id: string, seen: Set<string>): number => {
    const memo = activity.get(id);
    if (memo !== undefined) return memo;
    if (seen.has(id)) return byId.get(id)!.item.updatedAt;
    seen.add(id);
    let latest = byId.get(id)!.item.updatedAt;
    for (const c of byId.get(id)!.children) {
      latest = Math.max(latest, computeActivity(c, seen));
    }
    activity.set(id, latest);
    return latest;
  };
  for (const id of byId.keys()) computeActivity(id, new Set());

  const sortByActivity = (ids: string[]): void => {
    ids.sort((a, b) => (activity.get(b) ?? 0) - (activity.get(a) ?? 0));
  };
  sortByActivity(roots);
  for (const node of byId.values()) sortByActivity(node.children);

  const rows: SessionTreeRow<T>[] = [];
  const walk = (id: string, depth: number, ancestorContinues: boolean[], isLast: boolean): void => {
    const node = byId.get(id)!;
    let prefix = "";
    if (depth > 0) {
      const parts = ancestorContinues.map((c) => (c ? "│  " : "   "));
      prefix = parts.join("") + (isLast ? "└─ " : "├─ ");
    }
    rows.push({ item: node.item, prefix, depth });
    for (let i = 0; i < node.children.length; i++) {
      const childIsLast = i === node.children.length - 1;
      const continues = depth > 0 ? !isLast : false;
      walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
    }
  };
  for (let i = 0; i < roots.length; i++) {
    walk(roots[i]!, 0, [], i === roots.length - 1);
  }
  return rows;
}

/** True when any row carries lineage — the flat ordering stays in charge for
 * forkless session dirs so existing behavior is byte-identical there. */
export function hasAnyLineage(items: readonly SessionTreeInput[]): boolean {
  return items.some((i) => i.forkedFromId);
}
