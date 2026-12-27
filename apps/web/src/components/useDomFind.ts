// In-view find state: turns a query into highlighted matches over an arbitrary
// rendered subtree (conversation transcript, file preview).
//
// Painting uses the CSS Custom Highlight API, so matches are drawn without
// mutating the React-owned DOM. Browsers without it still get counting and
// scroll-to-match; they just lose the tint.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { collectRanges, hasHighlightApi } from "../state/domFind.js";

/** Highlight registry names; keep in sync with the `::highlight()` rules in index.css. */
const ALL_NAME = "cp-find";
const ACTIVE_NAME = "cp-find-active";

/** Hard cap so a single-letter query over a long transcript cannot lock the UI. */
const MAX_RANGES = 2000;

export interface DomFind {
  query: string;
  setQuery(next: string): void;
  caseSensitive: boolean;
  toggleCaseSensitive(): void;
  /** 1-based index of the focused match; 0 when nothing is focused. */
  current: number;
  total: number;
  /** The match list hit `MAX_RANGES` — the count is a lower bound. */
  truncated: boolean;
  next(): void;
  prev(): void;
}

/** Nearest scrollable ancestor of `node`. Stops at <body>: the window never
 * scrolls in these layouts, each panel owns its own scroll container. */
function scrollParentOf(node: Node | null): HTMLElement | null {
  let el: HTMLElement | null = node instanceof Element ? (node as HTMLElement) : (node?.parentElement ?? null);
  for (; el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) return null;
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
  }
  return null;
}

/** Center the range in its own scroll container (never the window). */
function revealRange(range: Range): void {
  const rect = range.getClientRects()[0];
  if (!rect) return;
  const scroller = scrollParentOf(range.startContainer);
  if (!scroller) return;
  const box = scroller.getBoundingClientRect();
  scroller.scrollTop += rect.top - box.top - scroller.clientHeight / 2 + rect.height / 2;
}

function paint(ranges: Range[], active: Range | undefined): void {
  if (!hasHighlightApi()) return;
  const registry = CSS.highlights;
  registry.delete(ALL_NAME);
  registry.delete(ACTIVE_NAME);
  if (ranges.length === 0) return;
  registry.set(ALL_NAME, new Highlight(...ranges));
  if (active) registry.set(ACTIVE_NAME, new Highlight(active));
}

/** Find state for `rootRef`. Recomputed when the query changes and whenever the
 * subtree mutates (streaming answers, file content arriving). */
export function useDomFind(rootRef: React.RefObject<HTMLElement | null>, opts: { open: boolean }): DomFind {
  const [query, setQueryState] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [index, setIndex] = useState(0);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const ranges = useRef<Range[]>([]);

  const recompute = useCallback(() => {
    const root = rootRef.current;
    if (!opts.open || !root || query === "") {
      ranges.current = [];
      setTotal(0);
      setTruncated(false);
      setIndex(0);
      return;
    }
    const found = collectRanges(root, query, {
      caseSensitive,
      limit: MAX_RANGES,
    });
    ranges.current = found.ranges;
    setTotal(found.ranges.length);
    setTruncated(found.truncated);
    // Keep the focused match stable as content streams in; clamp when it went
    // away and drop the focus when the query stops matching.
    setIndex((i) => (found.ranges.length === 0 ? 0 : Math.min(Math.max(i, 1), found.ranges.length)));
  }, [caseSensitive, opts.open, query, rootRef]);

  useEffect(() => {
    recompute();
  }, [recompute]);

  // Content mutations (a streaming answer, a lazily highlighted file) change
  // the match set without changing the query — debounce a re-scan while open.
  useEffect(() => {
    if (!opts.open) return;
    const root = rootRef.current;
    if (!root) return;
    let timer = 0;
    const observer = new MutationObserver(() => {
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        recompute();
      }, 200);
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      if (timer) window.clearTimeout(timer);
    };
  }, [opts.open, recompute, rootRef]);

  const active = index > 0 ? ranges.current[index - 1] : undefined;

  useLayoutEffect(() => {
    paint(ranges.current, active);
  });

  // Clear highlights when the bar closes or the view unmounts — the registry is
  // global, so a stale entry would paint over unrelated content.
  useEffect(() => {
    if (opts.open) return;
    paint([], undefined);
  }, [opts.open]);
  useEffect(
    () => () => {
      if (!hasHighlightApi()) return;
      CSS.highlights.delete(ALL_NAME);
      CSS.highlights.delete(ACTIVE_NAME);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!opts.open || !active) return;
    revealRange(active);
  }, [active, opts.open]);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    setIndex(0);
  }, []);

  const next = useCallback(() => {
    setIndex((i) => (total === 0 ? 0 : i >= total ? 1 : i + 1));
  }, [total]);

  const prev = useCallback(() => {
    setIndex((i) => (total === 0 ? 0 : i <= 1 ? total : i - 1));
  }, [total]);

  const toggleCaseSensitive = useCallback(() => setCaseSensitive((v) => !v), []);

  return {
    query,
    setQuery,
    caseSensitive,
    toggleCaseSensitive,
    current: index,
    total,
    truncated,
    next,
    prev,
  };
}
