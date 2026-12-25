import { useState } from "react";
import { createPortal } from "react-dom";

import type { AgentMode } from "@codepilot/core";

import { t } from "../../i18n.js";
import { ChevronIcon } from "../Icons.js";
import { modeHint, modeLabel } from "./mode.js";
import { useAnchoredMenu } from "../useAnchoredMenu.js";

/**
 * Mode picker. In compact (IDE sidebar) use the same dropdown pattern as
 * ModelPicker — never cycle-on-click. Wide layouts keep Ask/Plan/Agent chips.
 */
export function ModeSwitch({
  mode,
  modes,
  onMode,
  disabled,
  compact = false,
}: {
  mode: AgentMode;
  modes: AgentMode[];
  onMode(m: AgentMode): void;
  disabled?: boolean;
  /** Narrow IDE sidebar: dropdown like ModelPicker (pick the mode explicitly). */
  compact?: boolean;
}): React.ReactElement {
  const { open, setOpen, pos, btnRef, menuRef } = useAnchoredMenu({ minWidth: 200, availFloor: 160 });

  const menu =
    open &&
    pos &&
    createPortal(
      <div
        ref={menuRef}
        role="listbox"
        aria-label={t("Switch mode")}
        className="fixed z-[200] overflow-hidden rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
        style={{ left: pos.left, bottom: pos.bottom, width: pos.width }}
      >
        {modes.map((m) => {
          const active = m === mode;
          return (
            <button
              key={m}
              type="button"
              role="option"
              aria-selected={active}
              disabled={disabled}
              title={modeHint(m)}
              className={`flex w-full flex-col px-3 py-2 text-left transition-colors ${
                active
                  ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
                  : "text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              } disabled:cursor-not-allowed`}
              onClick={() => {
                setOpen(false);
                onMode(m);
              }}
            >
              <span className="text-[13px] font-medium">{modeLabel(m)}</span>
              <span className="text-[11px] text-[var(--color-ink-faint)]">{modeHint(m)}</span>
            </button>
          );
        })}
      </div>,
      document.body,
    );

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title={modeHint(mode)}
        aria-label={t("Switch mode")}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--color-surface-sunken)] px-2.5 py-1 text-[12px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:cursor-not-allowed"
      >
        <span>{modeLabel(mode)}</span>
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 opacity-60" />
      </button>
      {menu}
    </>
  );
}