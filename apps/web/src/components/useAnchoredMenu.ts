/**
 * Anchored popup-menu machinery shared by the composer chips: positioning
 * clamped inside the composer (never spilling into side panels), live
 * re-measurement on resize/scroll/relayout, and the dismiss handlers
 * (click-outside, Escape). The mechanics must not drift per chip — a menu
 * that escapes the composer or stops tracking relayout is the same bug
 * everywhere it appears.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export type AnchoredMenuPos = { left: number; bottom: number; width: number };

export interface AnchoredMenuOptions {
  /** Narrowest useful menu width; the menu still grows with the trigger
   * button's width. Ignored when `fixedWidth` is set. */
  minWidth?: number;
  /** Exact width regardless of the trigger (clamped to available space). */
  fixedWidth?: number;
  /** Smaller-than-this available space still yields a usable floor. */
  availFloor?: number;
  /** Gap between the trigger's top edge and the menu's bottom edge. */
  bottomOffset?: number;
}

/** Positioning clamps inside the composer so the menu never spills into a
 * side panel; measurements re-run on resize, scroll, and composer relayout. */
export function useAnchoredMenu(options: AnchoredMenuOptions = {}) {
  const { minWidth = 200, fixedWidth, availFloor = 200, bottomOffset = 6 } = options;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<AnchoredMenuPos | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const updatePos = useCallback((): void => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // Constrain the menu to the composer's width so it never spills past the
    // input box into a right-side panel. Fall back to the viewport.
    const bounds = el.closest("[data-cp-composer]")?.getBoundingClientRect();
    const leftEdge = bounds ? bounds.left : 8;
    const rightEdge = bounds ? bounds.right : window.innerWidth - 8;
    const avail = Math.max(availFloor, rightEdge - leftEdge);
    const width = Math.min(fixedWidth ?? Math.max(r.width, minWidth), avail);
    // Prefer aligning to the button's left, but keep the whole menu inside
    // the composer's right edge.
    const left = Math.min(Math.max(r.left, leftEdge), rightEdge - width);
    setPos({
      left,
      bottom: window.innerHeight - r.top + bottomOffset,
      width,
    });
  }, [minWidth, fixedWidth, availFloor, bottomOffset]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    // Re-measure when the composer reflows for reasons other than a window
    // resize — e.g. a right-side panel expanding/collapsing shrinks the
    // composer without firing `resize`. A ResizeObserver on the composer (and
    // the button) keeps the menu pinned inside the shrunken input box.
    const composer = btnRef.current?.closest("[data-cp-composer]") ?? null;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => updatePos()) : null;
    if (ro) {
      if (composer) ro.observe(composer);
      if (btnRef.current) ro.observe(btnRef.current);
    }
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
      ro?.disconnect();
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const focusables = (): HTMLElement[] =>
      Array.from(menuRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), [role="option"], [role="menuitem"]') ?? []).filter(
        (el, i, all) => all.indexOf(el) === i,
      );
    // Move focus into the menu once it is rendered so keyboard users can act
    // immediately; preserve focus if the user already moved inside it.
    const timer = window.setTimeout(() => {
      if (!menuRef.current?.contains(document.activeElement)) focusables()[0]?.focus();
    }, 0);
    const onDoc = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        btnRef.current?.focus();
        return;
      }
      if (!menuRef.current?.contains(document.activeElement)) return;
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const items = focusables();
      if (items.length === 0) return;
      e.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      let next = current;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      else if (e.key === "ArrowDown") next = (current + 1 + items.length) % items.length;
      else next = (current - 1 + items.length) % items.length;
      items[next]?.focus();
    };
    // Deferred binding: the click that opened the menu must not immediately
    // count as the outside click that closes it.
    const bindTimer = window.setTimeout(() => document.addEventListener("mousedown", onDoc), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(bindTimer);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return { open, setOpen, pos, btnRef, menuRef };
}
