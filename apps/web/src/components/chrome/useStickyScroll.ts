import { useCallback, useLayoutEffect, useRef } from "react";

export type StickyScrollOptions = {
  /** Active session id — switching sessions resets stickiness to bottom. */
  sessionKey?: string | null;
  /** Identity of the first transcript row. A change means older history was prepended. */
  headKey?: string;
  /** Fired when the user scrolls near the top (load older history). */
  onNearTop?: () => void;
};

/** Keeps a scroll container pinned to the bottom unless the user scrolled up.
 * Returns the callback ref to attach to the container, plus a RefObject to the
 * live element so callers (e.g. sub-agent drill-down) can save/restore scroll. */
export function useStickyScroll(
  dep: unknown,
  opts?: StickyScrollOptions,
): {
  setRef: (el: HTMLDivElement | null) => void;
  elRef: React.RefObject<HTMLDivElement | null>;
} {
  // A callback ref, because the container mounts later than the hook runs
  // (after the connect screen, after switching sessions).
  const elRef = useRef<HTMLDivElement | null>(null);
  const stuck = useRef(true);
  const prevSession = useRef<string | null | undefined>(undefined);
  const prevHeight = useRef(0);
  /** Bumped on session switch / remount so stale pin timers cannot fight. */
  const pinGen = useRef(0);
  const onNearTopRef = useRef(opts?.onNearTop);
  onNearTopRef.current = opts?.onNearTop;
  const sessionKey = opts?.sessionKey ?? null;
  const headKey = opts?.headKey ?? "";
  const prevHead = useRef(headKey);
  const lastTop = useRef(0);

  const pinBottom = useCallback((el: HTMLDivElement) => {
    const gen = pinGen.current;
    const pin = (): void => {
      if (pinGen.current !== gen) return;
      if (elRef.current !== el) return;
      // User scrolled away from the bottom — never yank them back.
      if (!stuck.current) return;
      el.scrollTop = el.scrollHeight;
    };
    pin();
    requestAnimationFrame(() => {
      pin();
      requestAnimationFrame(pin);
    });
    // Catch content that grows after a tick (image decode, async markdown).
    setTimeout(pin, 60);
    setTimeout(pin, 200);
  }, []);

  const onScroll = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    lastTop.current = el.scrollTop;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stuck.current && !atBottom) {
      // Leaving the bottom invalidates pending pin timers so delayed
      // setTimeout/rAF pins cannot fight upward scroll / history prepend.
      pinGen.current += 1;
    }
    stuck.current = atBottom;
    // Near the top of a long transcript — ask the host to page in older events.
    if (el.scrollTop < 120) onNearTopRef.current?.();
  }, []);

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      elRef.current?.removeEventListener("scroll", onScroll);
      elRef.current = el;
      if (!el) return;
      el.addEventListener("scroll", onScroll);
      pinGen.current += 1;
      stuck.current = true;
      prevHeight.current = 0;
      lastTop.current = 0;
      pinBottom(el);
    },
    [onScroll, pinBottom],
  );

  // Session switch MUST run in useLayoutEffect (before paint) and BEFORE the
  // content effect below. A reused scroll node keeps A's scrollTop≈0 and
  // stuck=false; if content layout runs first it treats B as a prepend and
  // leaves the user at the top of B.
  useLayoutEffect(() => {
    if (prevSession.current === sessionKey) return;
    prevSession.current = sessionKey;
    pinGen.current += 1;
    stuck.current = true;
    prevHeight.current = 0;
    prevHead.current = headKey;
    lastTop.current = 0;
    const el = elRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      pinBottom(el);
    }
  }, [sessionKey, pinBottom, headKey]);

  // Content growth: if stuck → pin bottom. Older history prepended while the
  // user is reading upward is anchored by the transcript when it can; this
  // fallback runs only when that anchor did not already move the viewport.
  // Appends at the tail must not shift a user who has scrolled up.
  useLayoutEffect(() => {
    // dep is the content-growth trigger; inherited history prepend detection
    // uses headKey below.
    void dep;
    const el = elRef.current;
    if (!el) return;
    const height = el.scrollHeight;
    const prev = prevHeight.current;
    const prepended = headKey !== "" && headKey !== prevHead.current;
    if (stuck.current) {
      // Pin synchronously for content growth (streaming tokens, history
      // prepends) without scheduling another burst of rAF/timer pins.
      el.scrollTop = el.scrollHeight;
    } else if (prepended && prev > 0 && height > prev && Math.abs(el.scrollTop - lastTop.current) < 1) {
      el.scrollTop += height - prev;
    }
    prevHeight.current = el.scrollHeight;
    prevHead.current = headKey;
    lastTop.current = el.scrollTop;
    // A short first page that does not fill the viewport pages again, so a
    // truncated resume still becomes scrollable. Further pages wait for the
    // next upward scroll instead of chaining while the view is still settling.
    if (el.scrollHeight <= el.clientHeight + 8) {
      onNearTopRef.current?.();
    }
  }, [dep, headKey]);

  return { setRef, elRef };
}
