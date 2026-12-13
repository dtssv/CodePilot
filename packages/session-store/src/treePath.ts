// In-file branch tree over the append-only event log. Legacy events (no
// nodeId/treeParent metadata) form a linear chain, so old session files keep
// loading exactly as before; new events carry node ids and can branch.

import type { Event } from "@codepilot/contracts/events.js";

interface BranchNode {
  id: string;
  /** Parent node id; undefined for the root. */
  parentId?: string;
  /** Index of the event in the persisted file (line order). */
  index: number;
  event: Event;
  /** User-defined bookmark, resolved from `label` events targeting this node
   * (last write wins). Undefined when unlabeled. */
  label?: string;
}

export interface BranchTree {
  nodes: Map<string, BranchNode>;
  /** File-order ids (children after parents for a well-formed log). */
  order: string[];
  roots: string[];
  /** Last event id in file order (default leaf). */
  lastId?: string;
}

function legacyId(index: number): string {
  return `legacy:${index}`;
}

/** Build the branch graph. Events without tree metadata are chained linearly. */
export function buildBranchTree(events: readonly Event[]): BranchTree {
  const nodes = new Map<string, BranchNode>();
  const order: string[] = [];
  const roots: string[] = [];
  let previous: string | undefined;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    const baseId =
      typeof event.nodeId === "string" && event.nodeId.length > 0
        ? event.nodeId
        : legacyId(index);
    let id = baseId;
    if (nodes.has(id)) id = `${baseId}#${index}`;
    const parentId =
      event.treeParent === null
        ? undefined
        : typeof event.treeParent === "string" && event.treeParent.length > 0
          ? event.treeParent
          : previous;
    // A missing parent (torn log / older prefix) is treated as a root so its
    // subtree is still reachable instead of disappearing.
    if (parentId && !nodes.has(parentId)) {
      roots.push(id);
    } else if (!parentId) {
      roots.push(id);
    }
    nodes.set(id, { id, parentId, index, event });
    order.push(id);
    previous = id;
  }
  // Labels resolve last-write-wins over the whole log; a clear event (no
  // label text) removes the bookmark. Targets are node ids as stamped.
  const labels = new Map<string, string | undefined>();
  for (const event of events) {
    if (event.type === "label") labels.set(event.targetNodeId, event.label);
  }
  for (const [target, text] of labels) {
    const node = nodes.get(target);
    if (!node) continue;
    if (text === undefined) delete node.label;
    else node.label = text;
  }
  return { nodes, order, roots, lastId: previous };
}


/** Choose the leaf for a loaded log. Explicit branch/navigation facts are part
 * of the JSONL and therefore win over the legacy leaf sidecar, which exists only
 * for sessions navigated before navigation became durable in the log. */
export function selectBranchLeaf(events: readonly Event[], leafOverride?: string): string | undefined {
  const tree = buildBranchTree(events);
  const hasDurableNavigation = events.some(
    (e) =>
      e.type === "branch" ||
      (e.type === "rewind" && (e.files !== undefined || e.undoTrail !== undefined)),
  );
  if (!hasDurableNavigation && leafOverride && tree.nodes.has(leafOverride)) return leafOverride;
  return tree.lastId;
}

/** Events from the root to `leafId` (file order), or the full linear chain when
 * no leaf is supplied. Unknown leaf ids fall back to the last event. */
export function buildBranchPath(events: readonly Event[], leafId?: string): Event[] {
  if (events.length === 0) return [];
  const tree = buildBranchTree(events);
  const leaf = leafId && tree.nodes.has(leafId) ? leafId : tree.lastId;
  if (!leaf) return [];
  const path: Event[] = [];
  const seen = new Set<string>();
  let current: string | undefined = leaf;
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    const node = tree.nodes.get(current);
    if (!node) break;
    path.push(node.event);
    current = node.parentId;
  }
  return path.reverse();
}

/** Node ids along the path to `leafId` (root first). */
export function branchPathIds(events: readonly Event[], leafId?: string): string[] {
  const tree = buildBranchTree(events);
  const leaf = leafId && tree.nodes.has(leafId) ? leafId : tree.lastId;
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = leaf;
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    ids.push(current);
    current = tree.nodes.get(current)?.parentId;
  }
  return ids.reverse();
}
