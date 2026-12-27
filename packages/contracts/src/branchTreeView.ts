// Branch-tree view projection for the in-session navigator: pure functions
// turning the append-only branch graph into display rows. Linear chains stay
// flat — indentation appears only where the conversation actually branches —
// and the sibling group containing the active leaf sorts first at every
// branch point, so the current position is always reachable near the top.

import type { Event } from "./events.js";

/** What a node is for navigation purposes. Filter modes are defined over
 * these categories, not raw event types. */
type BranchCategory = "user" | "assistant" | "tool" | "landmark" | "bookkeeping";

export interface BranchNodeSummary {
  id: string;
  parentId?: string | undefined;
  /** File-order index — stable, monotonic; used as the tiebreak ordering. */
  index: number;
  category: BranchCategory;
  /** One-line human label without the category prefix. */
  text: string;
  /** Lowercase haystack for token search (capped). */
  searchText: string;
  /** User-defined bookmark text when the node is labeled. */
  userLabel?: string | undefined;
}

export type BranchFilterMode = "default" | "no-tools" | "user-only" | "all";

interface BranchRow {
  id: string;
  /** Pre-rendered tree glyphs + indentation, e.g. `"│  ├─ "`. */
  prefix: string;
  /** Category-prefixed label, e.g. `"user: fix the tests"`. */
  label: string;
  category: BranchCategory;
  isLeaf: boolean;
  onActivePath: boolean;
  /** True when the node has any children in the graph (fold affordance). */
  hasChildren: boolean;
  depth: number;
}

const SEARCH_CAP = 500;
const LABEL_CAP = 120;

function textOfMessage(ev: Extract<Event, { type: "message" }>): string {
  return ev.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function oneLine(text: string, cap: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
}

/** Summarize one event into its navigation shape. Events the navigator has
 * no business surfacing as their own rows (streaming deltas, ledgers) are
 * still summarized — the filter decides visibility, not the summary. */
export function summarizeBranchEvent(ev: Event, id: string, parentId: string | undefined, index: number, userLabel?: string): BranchNodeSummary {
  let category: BranchCategory;
  let text: string;
  switch (ev.type) {
    case "message": {
      if (ev.role === "user") {
        category = "user";
        text = textOfMessage(ev);
      } else if (ev.role === "assistant") {
        category = "assistant";
        const t = textOfMessage(ev);
        text = t.length > 0 ? t : "(no text)";
      } else {
        category = "landmark";
        text = `${ev.role}: ${textOfMessage(ev)}`;
      }
      break;
    }
    case "followup": {
      category = "user";
      const first = ev.items[0];
      text = `queued: ${oneLine(first && "text" in first ? String(first.text ?? "") : "", LABEL_CAP)}`;
      break;
    }
    case "user_bash":
      category = "user";
      text = `! ${ev.command}`;
      break;
    case "browser_direct":
      category = "user";
      text = `/browser ${ev.command}`;
      break;
    case "tool_call":
      category = "tool";
      text = `→ ${ev.name}`;
      break;
    case "tool_result":
      category = "tool";
      text = `← ${ev.name ?? "tool"}`;
      break;
    case "tool_started":
    case "tool_invocation":
    case "bash_output":
      category = "tool";
      text = ev.type.replace(/_/g, " ");
      break;
    case "compaction":
      category = "landmark";
      text = `compaction${ev.kind ? ` (${ev.kind})` : ""}`;
      break;
    case "branch_summary":
      category = "landmark";
      text = "branch summary — abandoned exploration compressed";
      break;
    case "label":
      category = "bookkeeping";
      text = ev.label ? `bookmark: ${oneLine(ev.label, LABEL_CAP)}` : "bookmark cleared";
      break;
    case "branch":
      category = "landmark";
      text = "branch — leaf moved here";
      break;
    case "rewind":
      category = "landmark";
      text = "rewind — model view cut here";
      break;
    case "error":
      category = "landmark";
      text = `error: ${oneLine(ev.message ?? "", LABEL_CAP)}`;
      break;
    case "plan":
      category = "landmark";
      text = "plan update";
      break;
    case "subagent":
      category = "landmark";
      text = `sub-agent: ${oneLine(ev.objective ?? "", LABEL_CAP)}`;
      break;
    case "system_notice":
      category = "landmark";
      text = oneLine("text" in ev && typeof ev.text === "string" ? ev.text : "notice", LABEL_CAP);
      break;
    case "goal_request":
      category = "user";
      text = `goal: ${oneLine(ev.objective ?? "", LABEL_CAP)}`;
      break;
    default:
      category = "bookkeeping";
      text = ev.type.replace(/_/g, " ");
      break;
  }
  const search = `${ev.type} ${text}`.toLowerCase().slice(0, SEARCH_CAP);
  return {
    id,
    parentId,
    index,
    category,
    text: oneLine(text, LABEL_CAP),
    searchText: search,
    ...(userLabel ? { userLabel } : {}),
  };
}

function visibleByMode(category: BranchCategory, mode: BranchFilterMode): boolean {
  switch (mode) {
    case "all":
      return true;
    case "user-only":
      return category === "user";
    case "no-tools":
      return category !== "bookkeeping" && category !== "tool";
    default:
      return category !== "bookkeeping";
  }
}

/** Compute the display rows for a branch navigator. `summaries` must carry
 * unique ids and parent links; cycles and missing parents degrade to roots
 * rather than dropping nodes (a corrupt tree must never hide the session).
 *
 * Filtering re-compresses: a visible node's displayed parent is its nearest
 * visible ancestor, so chain compression and indentation reflect what the
 * user actually sees, not the unfiltered graph. */
export function buildBranchRows(
  summaries: readonly BranchNodeSummary[],
  opts: {
    leafId?: string | undefined;
    mode?: BranchFilterMode | undefined;
    query?: string | undefined;
    foldedIds?: ReadonlySet<string> | undefined;
  } = {},
): BranchRow[] {
  const mode = opts.mode ?? "default";
  const folded = opts.foldedIds ?? new Set<string>();
  const tokens = (opts.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);

  const byId = new Map<string, BranchNodeSummary>();
  for (const s of summaries) if (!byId.has(s.id)) byId.set(s.id, s);
  const childrenOf = new Map<string | undefined, BranchNodeSummary[]>();
  for (const s of byId.values()) {
    const parent = s.parentId !== undefined && byId.has(s.parentId) ? s.parentId : undefined;
    const list = childrenOf.get(parent) ?? [];
    list.push(s);
    childrenOf.set(parent, list);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.index - b.index);

  // Visibility: mode, then token search on the node's own text, then folding —
  // a node vanishes when any ancestor is folded away.
  const visible = new Set<string>();
  for (const s of byId.values()) {
    if (!visibleByMode(s.category, mode)) continue;
    if (tokens.length > 0 && !tokens.every((t) => s.searchText.includes(t))) continue;
    visible.add(s.id);
  }
  if (folded.size > 0) {
    const hidden = new Set<string>();
    const hideSubtree = (id: string): void => {
      for (const child of childrenOf.get(id) ?? []) {
        if (hidden.has(child.id)) continue;
        hidden.add(child.id);
        hideSubtree(child.id);
      }
    };
    for (const id of folded) hideSubtree(id);
    for (const id of hidden) visible.delete(id);
  }
  // The leaf must always stay visible — a navigator that hides the current
  // position leaves the user without orientation.
  if (opts.leafId !== undefined && byId.has(opts.leafId)) visible.add(opts.leafId);

  // Displayed parent = nearest visible ancestor.
  const displayParentOf = (s: BranchNodeSummary): string | undefined => {
    let cur = s.parentId;
    const seen = new Set<string>();
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur);
      if (visible.has(cur)) return cur;
      cur = byId.get(cur)?.parentId;
    }
    return undefined;
  };

  // Active-path membership for ordering and marking.
  const onActivePath = new Set<string>();
  {
    let cur = opts.leafId;
    const seen = new Set<string>();
    while (cur !== undefined && !seen.has(cur) && byId.has(cur)) {
      seen.add(cur);
      onActivePath.add(cur);
      cur = byId.get(cur)?.parentId;
    }
  }

  const visibleChildrenOf = new Map<string | undefined, BranchNodeSummary[]>();
  for (const s of byId.values()) {
    if (!visible.has(s.id)) continue;
    const dp = displayParentOf(s);
    const list = visibleChildrenOf.get(dp) ?? [];
    list.push(s);
    visibleChildrenOf.set(dp, list);
  }
  for (const list of visibleChildrenOf.values()) {
    // Active-branch-containing sibling first, then file order — the current
    // position stays near the top of every branch group.
    list.sort((a, b) => {
      const aActive = onActivePath.has(a.id) ? 0 : 1;
      const bActive = onActivePath.has(b.id) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.index - b.index;
    });
  }

  const rows: BranchRow[] = [];
  const categoryPrefix: Record<BranchCategory, string> = {
    user: "user: ",
    assistant: "assistant: ",
    tool: "",
    landmark: "",
    bookkeeping: "",
  };

  // Unified rule: a connector node (├─/└─) contributes one gutter level to
  // everything beneath it — a vertical bar while later siblings follow, spaces
  // after the last one. Chain children inherit the gutter context with no
  // connector of their own, so linear runs never indent; only visible children
  // of a genuine branch point carry connectors. Display depth is therefore the
  // count of branch-point ancestors, not graph depth.
  // The displayed-parent relation is a forest in the well-formed case, but a
  // corrupt log can carry a cycle. A global visit guard both caps recursion
  // and feeds the leftover pass below: no corruption may hide the session.
  const visited = new Set<string>();
  const walk = (s: BranchNodeSummary, gutters: string[], connector: string): void => {
    if (visited.has(s.id)) return;
    visited.add(s.id);
    rows.push({
      id: s.id,
      prefix: gutters.join("") + connector,
      label: `${categoryPrefix[s.category]}${s.userLabel ? `[${s.userLabel}] ` : ""}${s.text}`,
      category: s.category,
      isLeaf: s.id === opts.leafId,
      onActivePath: onActivePath.has(s.id),
      hasChildren: (childrenOf.get(s.id) ?? []).length > 0,
      depth: gutters.length,
    });
    const childGutters = connector === "" ? gutters : [...gutters, connector.startsWith("└") ? "   " : "│  "];
    const kids = visibleChildrenOf.get(s.id) ?? [];
    if (kids.length === 1) {
      walk(kids[0]!, childGutters, "");
      return;
    }
    kids.forEach((child, i) => {
      walk(child, childGutters, i === kids.length - 1 ? "└─ " : "├─ ");
    });
  };

  const roots = visibleChildrenOf.get(undefined) ?? [];
  const multiRoot = roots.length > 1;
  roots.forEach((root, i) => {
    walk(root, [], multiRoot ? (i === roots.length - 1 ? "└─ " : "├─ ") : "");
  });
  // Cycle members and otherwise unreachable nodes surface as plain roots in
  // file order — degraded, but never invisible.
  const leftovers = [...visible].filter((id) => !visited.has(id));
  if (leftovers.length > 0) {
    leftovers
      .map((id) => byId.get(id)!)
      .sort((a, b) => a.index - b.index)
      .forEach((s) => {
        walk(s, [], "");
      });
  }
  return rows;
}
