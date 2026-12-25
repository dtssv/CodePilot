// Floating find bar shared by the conversation view and the file preview.
//
// It owns only chrome: the query/match state lives in `useDomFind`, so the same
// bar drives a transcript scan and a file scan. ⌘F / Ctrl+F opens it (see
// `useFindShortcut`), Enter / Shift+Enter step matches, Escape closes.

import { useEffect, useLayoutEffect, useRef } from "react";

import { t } from "../i18n.js";
import type { DomFind } from "./useDomFind.js";
import { ChevronIcon, SearchIcon, XIcon } from "./Icons.js";

/**
 * Open find scopes, outermost first. A dialog layered over the transcript (file
 * preview) owns ⌘F while it is up, so only the innermost scope reacts.
 */
const scopes: Array<() => void> = [];

/** Global ⌘F / Ctrl+F. Skipped inside CodeMirror, which owns Mod-f for its own
 * search panel. */
export function useFindShortcut(onOpen: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    scopes.push(onOpen);
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key !== "f" && e.key !== "F") return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".cm-editor")) return;
      if (scopes[scopes.length - 1] !== onOpen) return;
      e.preventDefault();
      onOpen();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const at = scopes.lastIndexOf(onOpen);
      if (at !== -1) scopes.splice(at, 1);
    };
  }, [enabled, onOpen]);
}

export function FindBar({
  find,
  onClose,
  placeholder,
  compact = false,
  focusKey = 0,
}: {
  find: DomFind;
  onClose(): void;
  placeholder: string;
  /** Narrow surface (IDE sidebar): shorter input, no case toggle. */
  compact?: boolean;
  /** Bumped by the host on every ⌘F so a second press refocuses the field. */
  focusKey?: number;
}): React.ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusKey]);

  const step = (dir: 1 | -1): void => {
    if (dir === 1) find.next();
    else find.prev();
  };

  return (
    <div
      role="search"
      aria-label={placeholder}
      className={`flex items-center gap-1 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] shadow-lg ${
        compact ? "px-1.5 py-1" : "px-2 py-1.5"
      }`}
    >
      <SearchIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
      <input
        ref={inputRef}
        value={find.query}
        onChange={(e) => find.setQuery(e.target.value)}
        onKeyDown={(e) => {
          // IME composition (Chinese/Japanese input) uses Enter to commit a
          // candidate; that must not step through matches.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            // The bar sits inside dialogs that also close on Escape — consume the
            // key here so one Escape closes only the find bar.
            e.stopPropagation();
            onClose();
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className={`bg-transparent text-[13px] text-[var(--color-ink)] outline-none placeholder:text-[var(--color-ink-faint)] ${
          compact ? "w-24" : "w-40"
        }`}
      />
      <span className="min-w-[3.2rem] shrink-0 text-right text-[11px] tabular-nums text-[var(--color-ink-faint)]">
        {find.total === 0
          ? find.query === ""
            ? ""
            : t("No matches")
          : `${find.current || 1}/${find.total}${find.truncated ? "+" : ""}`}
      </span>
      {!compact && (
        <button
          type="button"
          aria-pressed={find.caseSensitive}
          title={t("Match case")}
          onClick={find.toggleCaseSensitive}
          className={`shrink-0 rounded-sm px-1 text-[11px] font-medium transition-colors ${
            find.caseSensitive
              ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
              : "text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
          }`}
        >
          Aa
        </button>
      )}
      <button
        type="button"
        aria-label={t("Previous match")}
        title={`${t("Previous match")} (Shift+Enter)`}
        disabled={find.total === 0}
        onClick={() => step(-1)}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] disabled:opacity-30"
      >
        <ChevronIcon open className="h-3 w-3 -rotate-90" />
      </button>
      <button
        type="button"
        aria-label={t("Next match")}
        title={`${t("Next match")} (Enter)`}
        disabled={find.total === 0}
        onClick={() => step(1)}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] disabled:opacity-30"
      >
        <ChevronIcon open className="h-3 w-3 rotate-90" />
      </button>
      <button
        type="button"
        aria-label={t("Close")}
        title={`${t("Close")} (Esc)`}
        onClick={onClose}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
      >
        <XIcon className="h-3 w-3" />
      </button>
    </div>
  );
}
