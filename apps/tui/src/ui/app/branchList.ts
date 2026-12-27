// Branch-node listing shared by /branch and /label. Local sessions expose
// the tree synchronously; remote sessions answer over RPC. Both normalize
// into the same row shape so numbering is self-consistent within a listing —
// the number you see is the number you type, whichever transport served it.

import type { Event } from "@codepilot/core";

export interface BranchListRow {
  id: string;
  text: string;
  label?: string;
}

interface LocalTree {
  order: string[];
  nodes: Map<string, { id: string; label?: string; event: Event }>;
}

function previewEvent(event: Event): string {
  if (event.type === "message") {
    const text = event.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    return `${event.role}: ${text.slice(0, 60)}`;
  }
  if (event.type === "tool_call") return `tool_call: ${event.name}`;
  return event.type;
}

/** Rows from a local tree — the last `cap` entries of the active chain. */
export function rowsFromLocalTree(tree: LocalTree, cap = 30): BranchListRow[] {
  return tree.order.slice(-cap).map((id) => {
    const node = tree.nodes.get(id);
    return {
      id,
      text: node ? previewEvent(node.event) : "(missing)",
      ...(node?.label ? { label: node.label } : {}),
    };
  });
}

/** Rows from an RPC branch-nodes payload. The wire carries every node in the
 * file; the display numbering follows file order, which is stable and
 * monotonic — navigation uses it the same way regardless of branch shape. */
export function rowsFromRpcPayload(
  payload: {
    nodes: Array<{
      id: string;
      index: number;
      category: string;
      text: string;
      userLabel?: string;
    }>;
  },
  cap = 30,
): BranchListRow[] {
  const sorted = [...payload.nodes].sort((a, b) => a.index - b.index).slice(-cap);
  return sorted.map((n) => ({
    id: n.id,
    text: n.text,
    ...(n.userLabel ? { label: n.userLabel } : {}),
  }));
}

type SessionShape = {
  history?: {
    getBranchTree?: () => Promise<LocalTree> | LocalTree;
    getLeafNodeId?: () => string | undefined;
  };
  branchNodes?: () => Promise<{
    nodes: Array<{
      id: string;
      index: number;
      category: string;
      text: string;
      userLabel?: string;
    }>;
    leafId?: string;
  }>;
};

export interface BranchListing {
  rows: BranchListRow[];
  leafId?: string;
}

/** Resolve the listing rows from whichever transport the session offers, or
 * null when branching is unavailable. Local wins when both exist — the sync
 * read is free and exactly matches the live tree. */
export async function resolveBranchRows(session: unknown): Promise<BranchListing | null> {
  const s = session as SessionShape;
  if (typeof s.history?.getBranchTree === "function") {
    try {
      const rows = rowsFromLocalTree(await s.history.getBranchTree());
      const leafId = typeof s.history?.getLeafNodeId === "function" ? s.history.getLeafNodeId() : undefined;
      return { rows, ...(leafId !== undefined ? { leafId } : {}) };
    } catch {
      /* fall through to RPC */
    }
  }
  if (typeof s.branchNodes === "function") {
    try {
      const payload = await s.branchNodes();
      const rows = rowsFromRpcPayload(payload);
      return {
        rows,
        ...(payload.leafId !== undefined ? { leafId: payload.leafId } : {}),
      };
    } catch {
      return null;
    }
  }
  return null;
}

/** Every bookmarked node, for the bare `/label` listing — not capped like the
 * navigation rows. Local reads the whole tree; remote filters the payload. */
export async function resolveBookmarks(session: unknown): Promise<Array<{ id: string; label: string }> | null> {
  const s = session as SessionShape;
  if (typeof s.history?.getBranchTree === "function") {
    try {
      const tree = await s.history.getBranchTree();
      return [...tree.nodes.values()].filter((n) => n.label).map((n) => ({ id: n.id, label: n.label! }));
    } catch {
      /* fall through */
    }
  }
  if (typeof s.branchNodes === "function") {
    try {
      const payload = await s.branchNodes();
      return payload.nodes.filter((n) => n.userLabel).map((n) => ({ id: n.id, label: n.userLabel! }));
    } catch {
      return null;
    }
  }
  return null;
}
