// In-file branch tree over the append-only event log. Legacy events (no
// nodeId/treeParent metadata) form a linear chain, so old session files keep
// loading exactly as before; new events carry node ids and can branch.

import type { Event } from "@codepilot/contracts/events.js";

interface BranchNode {
  id: string;
  /** Parent node id; undefined for the root. */
  parentId?: string | undefined;
  /** Index of the event in the persisted file (line order). */
  index: number;
  event: Event;
  /** User-defined bookmark, resolved from `label` events targeting this node
   * (last write wins). Undefined when unlabeled. */
  label?: string | undefined;
}

export interface BranchTree {
  nodes: Map<string, BranchNode>;
  /** File-order ids (children after parents for a well-formed log). */
  order: string[];
  roots: string[];
  /** Last event id in file order (default leaf). */
  lastId?: string | undefined;
}

function legacyId(index: number): string {
  return `legacy:${index}`;
}

/** Build the branch graph. Events without tree metadata are chained linearly. */
export function buildBranchTree(events: readonly Event[]): BranchTree {
  const nodes = new Map<string, BranchNode>();
  const order: string[] = [];
  const roots: string[] = [];
  // A malformed log can contain the same node id twice (for example a
  // re-persisted compaction boundary carrying its old node metadata). Keep
  // the first occurrence addressable for historic parent references, but let
  // later references resolve to the most recent occurrence — that is the node
  // the writer actually had as its leaf when it appended the following event.
  const latestByBase = new Map<string, string>();
  let previous: string | undefined;
  let damaged = false;
  const resolveParent = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const latest = latestByBase.get(value);
    if (latest !== undefined) return latest;
    return nodes.has(value) ? value : undefined;
  };
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    const baseId = typeof event.nodeId === "string" && event.nodeId.length > 0 ? event.nodeId : legacyId(index);
    const duplicate = nodes.has(baseId);
    if (duplicate) damaged = true;
    let id = baseId;
    if (duplicate) id = `${baseId}#${index}`;
    const explicitTreeParent = typeof event.treeParent === "string" && event.treeParent.length > 0 ? event.treeParent : undefined;
    const navigation = event.type === "branch" || event.type === "rewind";
    let parentId: string | undefined;
    if (navigation) {
      if (event.treeParent === null) parentId = undefined;
      else if (explicitTreeParent) {
        parentId = resolveParent(explicitTreeParent);
        if (parentId === undefined && damaged) parentId = previous;
      } else parentId = previous;
    } else if (duplicate) {
      // Stale copied metadata from a previously persisted event: keep the
      // append-only log linear instead of trusting the copied tree parent.
      parentId = previous;
    } else if (event.treeParent === null) {
      parentId = undefined;
    } else if (explicitTreeParent) {
      const resolved = resolveParent(explicitTreeParent);
      if (resolved !== undefined) parentId = resolved;
      else if (damaged) parentId = previous;
      // Clean logs keep a missing parent as a root (torn prefix subtree).
    } else {
      parentId = previous;
    }
    // A missing parent (torn log / older prefix) is treated as a root so its
    // subtree is still reachable instead of disappearing.
    if (parentId === undefined) roots.push(id);
    nodes.set(id, { id, parentId, index, event });
    latestByBase.set(baseId, id);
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
  return selectBranchLeafFromTree(events, buildBranchTree(events), leafOverride);
}

/** Leaf selection from an already-built tree (avoids rebuilding the graph). */
export function selectBranchLeafFromTree(events: readonly Event[], tree: BranchTree, leafOverride?: string): string | undefined {
  const hasDurableNavigation = events.some((e) => e.type === "branch" || (e.type === "rewind" && (e.files !== undefined || e.undoTrail !== undefined)));
  if (!hasDurableNavigation && leafOverride && tree.nodes.has(leafOverride)) return leafOverride;
  return tree.lastId;
}

/** Events from the root to `leafId` (file order), or the full linear chain when
 * no leaf is supplied. Unknown leaf ids fall back to the last event. */
export function buildBranchPath(events: readonly Event[], leafId?: string): Event[] {
  if (events.length === 0) return [];
  return buildBranchPathFromTree(events, buildBranchTree(events), leafId);
}

/** Branch path using a prebuilt tree (avoids rebuilding the graph per view). */
export function buildBranchPathFromTree(events: readonly Event[], tree: BranchTree, leafId?: string): Event[] {
  if (events.length === 0) return [];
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

/** Path produced by the historical tree walker that treated the first
 * occurrence of a duplicated node id as the parent target and stopped at a
 * missing parent. Kept only to translate compaction `keepFrom` indexes that
 * were written while a malformed tree made the in-memory branch shorter. */
function legacyBranchPathIndices(events: readonly Event[], count: number): number[] {
  const nodes = new Map<string, { parentId?: string | undefined; index: number }>();
  let previous: string | undefined;
  let lastId: string | undefined;
  for (let index = 0; index < count; index++) {
    const event = events[index]!;
    const baseId = typeof event.nodeId === "string" && event.nodeId.length > 0 ? event.nodeId : legacyId(index);
    let id = baseId;
    if (nodes.has(id)) id = `${baseId}#${index}`;
    const parentId = event.treeParent === null ? undefined : typeof event.treeParent === "string" && event.treeParent.length > 0 ? event.treeParent : previous;
    nodes.set(id, { parentId, index });
    previous = id;
    lastId = id;
  }
  if (!lastId) return [];
  const path: number[] = [];
  const seen = new Set<string>();
  let current: string | undefined = lastId;
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    const node = nodes.get(current);
    if (!node) break;
    path.push(node.index);
    current = node.parentId;
  }
  return path.reverse();
}

/**
 * Translate compaction `keepFrom` values written against a malformed legacy
 * branch path into indexes of the repaired path. Healthy logs (no duplicate
 * node ids) are returned untouched. This repairs the model-facing live view
 * for existing logs without rewriting the append-only JSONL.
 */
export function normalizeCompactionKeepFrom(full: readonly Event[], path: readonly Event[]): Event[] {
  const seenNodeIds = new Set<string>();
  let hasDuplicate = false;
  for (const event of full) {
    if (typeof event.nodeId !== "string" || event.nodeId.length === 0) continue;
    if (seenNodeIds.has(event.nodeId)) {
      hasDuplicate = true;
      break;
    }
    seenNodeIds.add(event.nodeId);
  }
  if (!hasDuplicate) return path as Event[];
  const pathIndex = new Map<Event, number>();
  for (let index = 0; index < path.length; index++) pathIndex.set(path[index]!, index);
  const replacements = new Map<number, Event>();
  for (let i = 0; i < full.length; i++) {
    const event = full[i]!;
    if (event.type !== "compaction" || typeof event.keepFrom !== "number") continue;
    const position = pathIndex.get(event);
    if (position === undefined) continue;
    const legacy = legacyBranchPathIndices(full, i);
    const keepFrom = event.keepFrom;
    if (keepFrom < 0 || keepFrom >= legacy.length) continue;
    const mapped = pathIndex.get(full[legacy[keepFrom]!]!);
    if (mapped === undefined || mapped === keepFrom) continue;
    replacements.set(position, { ...event, keepFrom: mapped });
  }
  if (replacements.size === 0) return path as Event[];
  return path.map((event, index) => replacements.get(index) ?? event);
}
