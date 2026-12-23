// Absolute-positioned find overlay for a scrollable content region.
//
// Mount only while the bar is open: the query dies with it, and `useDomFind`
// clears its global highlight entries on unmount. The host must make the overlay
// parent `relative`.

import { useEffect } from "react";
import { t } from "../i18n.js";
import { FindBar } from "./FindBar.js";
import { useDomFind } from "./useDomFind.js";

export function FindOverlay({
  rootRef,
  onClose,
  placeholder,
  compact,
  className = "top-2 right-3",
  focusKey,
  onQueryChange,
}: {
  /** The scrollable content region to search (never the bar itself). */
  rootRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
  placeholder?: string;
  compact?: boolean;
  /** Positioning classes, relative to the nearest positioned ancestor. */
  className?: string;
  focusKey?: number;
  /** Reports the live query upward so the host can react to it — the
   * transcript uses it to open folded steps whose content matches. Fires
   * with an empty query when the overlay unmounts. */
  onQueryChange?(query: string, caseSensitive: boolean): void;
}): React.ReactElement {
  const find = useDomFind(rootRef, { open: true });
  const { query, caseSensitive } = find;
  useEffect(() => {
    onQueryChange?.(query, caseSensitive);
  }, [query, caseSensitive, onQueryChange]);
  useEffect(() => () => onQueryChange?.("", false), [onQueryChange]);
  return (
    <div className={`pointer-events-none absolute z-20 flex justify-end ${className}`}>
      <div className="pointer-events-auto">
        <FindBar
          find={find}
          onClose={onClose}
          placeholder={placeholder ?? t("Find in conversation…")}
          compact={compact}
          focusKey={focusKey}
        />
      </div>
    </div>
  );
}
