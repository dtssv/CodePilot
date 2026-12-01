import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Codepilot } from "../state/useCodepilot.js";
import type { ModelCapabilities, SelectableModelInfo } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";
import { loadReasoningEffort } from "../prefs.js";
import type { ReasoningEffort, ReasoningEffortCaps } from "../reasoningEffort.js";
import { effortChoices } from "./thinkingEffortChoices.js";
import { t } from "../i18n.js";
import { ChevronIcon } from "./Icons.js";

type MenuPos = { left: number; bottom: number; width: number };

/** Composer-adjacent picker: models grouped by provider. Intensity has its own chip. */
export function ModelPicker({ cp }: { cp: Codepilot }): React.ReactElement | null {
  const { state, client } = cp;
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<SelectableModelInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const [capsByKey, setCapsByKey] = useState<Record<string, ReasoningEffortCaps>>({});
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const modelKey = (m: SelectableModelInfo): string => `${m.providerId}::${m.model}`;

  const refresh = useCallback(async () => {
    if (state.connection !== "connected") return;
    setLoading(true);
    setLoadError(null);
    try {
      const snap = await client.getConfig(state.cwd || undefined);
      const list = snap.selectableModels.filter((m) => m.kind === "chat");
      setModels(list);
      const nextCaps: Record<string, ReasoningEffortCaps> = {};
      for (const m of list) {
        const mc: ModelCapabilities | undefined =
          snap.providers[m.providerId]?.modelCapabilities?.[m.model];
        if (mc?.reasoningEffortChoices) {
          nextCaps[modelKey(m)] = { reasoningEffortChoices: mc.reasoningEffortChoices };
        }
      }
      setCapsByKey(nextCaps);
    } catch (err) {
      setModels([]);
      setLoadError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [client, state.connection, state.cwd]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const open = (): void => setOpen(true);
    window.addEventListener("codepilot:open-model-picker", open);
    return () => window.removeEventListener("codepilot:open-model-picker", open);
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const updatePos = useCallback((): void => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // Constrain the menu to the composer's width so it never spills past the
    // input box into a right-side panel. Fall back to the viewport.
    const bounds = el.closest("[data-cp-composer]")?.getBoundingClientRect();
    const leftEdge = bounds ? bounds.left : 8;
    const rightEdge = bounds ? bounds.right : window.innerWidth - 8;
    const avail = Math.max(200, rightEdge - leftEdge);
    const width = Math.min(Math.max(r.width, 320), avail);
    // Prefer aligning to the button's left, but keep the whole menu inside the
    // composer's right edge.
    const left = Math.min(Math.max(r.left, leftEdge), rightEdge - width);
    setPos({
      left,
      bottom: window.innerHeight - r.top + 6,
      width,
    });
  }, []);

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
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => updatePos()) : null;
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
    const onDoc = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    const timer = window.setTimeout(() => {
      document.addEventListener("mousedown", onDoc);
    }, 0);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const groups = useMemo(() => {
    const map = new Map<string, { label: string; items: SelectableModelInfo[] }>();
    for (const m of models) {
      let g = map.get(m.providerId);
      if (!g) {
        g = { label: m.providerLabel, items: [] };
        map.set(m.providerId, g);
      }
      g.items.push(m);
    }
    return [...map.entries()];
  }, [models]);

  if (state.connection !== "connected") return null;

  // Trigger keeps provider · model in the title; intensity has its own chip.
  const fullLabel = state.model
    ? `${state.providerId ? `${state.providerId} · ` : ""}${state.model}`
    : t("Select model");
  const label = state.model ?? t("Select model");

  const apply = async (m: SelectableModelInfo): Promise<void> => {
    setOpen(false);
    const choices = effortChoices(m.model, m.providerLabel, m.providerId, capsByKey);
    // The target model may expose no intensity knob: clear the session's effort
    // rather than leaving the previous model's value in force. In every other
    // case the effort is left to the intensity chip (override → global default).
    const effort: ReasoningEffort | null =
      choices.length > 0 ? (loadReasoningEffort(m.model, m.providerId) ?? null) : null;
    try {
      await cp.setModel(m.model, m.providerId, effort);
    } catch (err) {
      cp.notify(describeError(err));
    }
  };

  const menu =
    open &&
    pos &&
    createPortal(
      <div
        ref={menuRef}
        role="listbox"
        className="fixed z-[200] max-h-80 overflow-auto rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
        style={{ left: pos.left, bottom: pos.bottom, width: pos.width }}
      >
        {loading && models.length === 0 && (
          <div className="px-3 py-2 text-[11px] text-[var(--color-ink-faint)]">{t("Loading…")}</div>
        )}
        {!loading && models.length === 0 && (
          <div className="px-3 py-2 text-[11px] text-[var(--color-ink-faint)]">
            {loadError
              ? `${t("Couldn’t load models")}: ${loadError}`
              : t("No models configured. Open Settings to add a provider.")}
          </div>
        )}
        {groups.map(([providerId, g]) => (
          <div key={providerId} className="mb-1">
            <div className="cp-eyebrow px-3 pt-2 pb-1">{g.label}</div>
            {g.items.map((m) => {
              const active =
                m.model === state.model &&
                (!state.providerId || m.providerId === state.providerId);
              return (
                <div
                  key={m.id}
                  className={`px-2 py-1 ${
                    active ? "bg-[var(--color-accent-dim)]" : "hover:bg-[var(--color-surface-hover)]"
                  }`}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    className="flex w-full px-1 py-1 text-left font-mono text-[12px] text-[var(--color-ink)]"
                    onClick={() => void apply(m)}
                  >
                    {m.model}
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>,
      document.body,
    );

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="flex h-7 max-w-full min-w-0 items-center gap-1 rounded-lg bg-[var(--color-surface-sunken)] px-2 text-left text-[11.5px] font-medium text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
        onClick={() => setOpen((v) => !v)}
        title={`${t("Switch model")}: ${fullLabel}`}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 opacity-50" />
      </button>
      {menu}
    </>
  );
}
