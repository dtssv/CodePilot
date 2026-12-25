import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import type { Codepilot } from "../state/useCodepilot.js";
import type { ModelCapabilities, SelectableModelInfo } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";
import { loadReasoningEffort } from "../prefs.js";
import type { ReasoningEffort, ReasoningEffortCaps } from "../reasoningEffort.js";
import { effortChoices } from "./thinkingEffortChoices.js";
import { t } from "../i18n.js";
import { ChevronIcon } from "./Icons.js";
import { useAnchoredMenu } from "./useAnchoredMenu.js";

/** Composer-adjacent picker: models grouped by provider. Intensity has its own chip. */
export function ModelPicker({ cp }: { cp: Codepilot }): React.ReactElement | null {
  const { state, client } = cp;
  const { open, setOpen, pos, btnRef, menuRef } = useAnchoredMenu({ minWidth: 320 });
  const [models, setModels] = useState<SelectableModelInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [capsByKey, setCapsByKey] = useState<Record<string, ReasoningEffortCaps>>({});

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
        className="fixed z-[200] max-h-80 overflow-auto rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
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
                    active ? "bg-[var(--color-surface-hover)]" : "hover:bg-[var(--color-surface-hover)]"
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
        className="flex h-7 max-w-full min-w-0 items-center gap-1 rounded-sm bg-[var(--color-surface-sunken)] px-2 text-left text-[12px] font-medium text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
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
