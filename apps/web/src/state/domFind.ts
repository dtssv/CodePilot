// Find-in-view primitives behind the ⌘F search bars (conversation + file preview).
//
// `findInText` is pure and unit-tested in node. `collectRanges` is the DOM shell
// around it: it groups adjacent text nodes by their nearest block ancestor, so a
// query still matches when the renderer split it across inline spans (syntax
// highlighting, bold/italic markdown).

export interface TextHit {
  /** Inclusive start offset in the source string. */
  start: number;
  /** Exclusive end offset. */
  end: number;
}

/** Escape a user query so it is matched literally (`a.b` must not hit `axb`). */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Literal, non-overlapping hits of `query` in `text`. Case-insensitive by
 * default (like the browser find bar). A regexp with the `i` flag is used rather
 * than lowercasing so offsets stay valid for case folding that changes length.
 * An empty query has no hits. */
export function findInText(text: string, query: string, opts?: { caseSensitive?: boolean }): TextHit[] {
  if (query === "") return [];
  const re = new RegExp(escapeRegExp(query), opts?.caseSensitive ? "g" : "gi");
  const hits: TextHit[] = [];
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    if (m[0] === "") continue; // defensive: never spin on an empty match
    hits.push({ start, end: start + m[0].length });
  }
  return hits;
}

/** Elements that end a searchable run of text: a match never spans two blocks. */
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TFOOT",
  "THEAD",
  "TR",
  "UL",
]);

/** Text that is never user-visible content (chrome, form fields, scripts). */
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT"]);

export interface RangeSearch {
  ranges: Range[];
  /** True when the walk hit `limit` — the count is a lower bound. */
  truncated: boolean;
}

interface Segment {
  node: Text;
  /** Offset of this node's text inside the group's joined string. */
  start: number;
  length: number;
}

function blockOf(node: Text): Node {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (BLOCK_TAGS.has(el.tagName)) return el;
  }
  return node.ownerDocument ?? node;
}

/** Collect visible text nodes grouped by their nearest block ancestor. */
function groupTextNodes(root: Node): Map<Node, Segment[]> {
  const doc = root.ownerDocument ?? (root as Document);
  const groups = new Map<Node, Segment[]>();
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      if ((node as Text).data === "") return NodeFilter.FILTER_REJECT;
      for (let el = (node as Text).parentElement; el; el = el.parentElement) {
        if (SKIP_TAGS.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        if (el === root) break;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    const block = blockOf(text);
    const segs = groups.get(block) ?? [];
    const last = segs[segs.length - 1];
    const start = last ? last.start + last.length : 0;
    segs.push({ node: text, start, length: text.data.length });
    groups.set(block, segs);
  }
  return groups;
}

/** Locate `offset` inside a group's joined text, clamped to a real node. */
function locate(segs: Segment[], offset: number): { node: Text; offset: number } {
  const clamped = Math.max(0, offset);
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i]!;
    if (clamped >= seg.start) {
      return {
        node: seg.node,
        offset: Math.min(clamped - seg.start, seg.length),
      };
    }
  }
  const first = segs[0]!;
  return { node: first.node, offset: 0 };
}

/** Every match of `query` inside `root` as DOM ranges, in document order.
 * Capped so a pathological query (single letter over a long transcript) cannot
 * lock the UI. Matches are grouped per block, so inline spans do not break them
 * but a phrase never matches across two paragraphs/rows. */
export function collectRanges(root: Node, query: string, opts?: { caseSensitive?: boolean; limit?: number }): RangeSearch {
  const limit = opts?.limit ?? 1000;
  if (query === "") return { ranges: [], truncated: false };
  const doc = root.ownerDocument ?? (root as Document);
  const ranges: Range[] = [];
  for (const segs of groupTextNodes(root).values()) {
    const joined = segs.map((s) => s.node.data).join("");
    for (const hit of findInText(joined, query, opts)) {
      if (ranges.length >= limit) return { ranges, truncated: true };
      const from = locate(segs, hit.start);
      const last = locate(segs, hit.end - 1);
      const range = doc.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(last.node, last.offset + 1);
      ranges.push(range);
    }
  }
  return { ranges, truncated: false };
}

/** Whether the browser can paint match highlights without touching React DOM.
 * Chromium 105+, Safari 17.2+ and Firefox 140+ support it. */
export function hasHighlightApi(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.highlights !== "undefined" && typeof (globalThis as { Highlight?: unknown }).Highlight === "function";
}
