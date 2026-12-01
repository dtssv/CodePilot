/**
 * Thinking-intensity chip, decoupled from the model picker.
 *
 * The chip opens a menu with two independent controls:
 *
 * - **Default intensity** — one habit every model follows unless it has its own
 *   choice saved.
 * - **This model** — an override for the current model only, including "follow
 *   default" (drop the override) and "off" (pin it off).
 *
 * Picking intensity never re-sends or switches the model: the live session is
 * told the new effort through `session/setReasoningEffort`.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Codepilot } from "../state/useCodepilot.js";
import {
  describeError,
  type ModelCapabilities,
  type SelectableModelInfo,
} from "../protocol/client.js";
import { loadDefaultReasoningEffort, loadReasoningEffortChoice } from "../prefs.js";
import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type ReasoningEffortCaps,
  type ReasoningEffortChoice,
} from "../reasoningEffort.js";
import { capsKey, effortChoices, effortLabel } from "./thinkingEffortChoices.js";
import { t } from "../i18n.js";
import { ChevronIcon } from "./Icons.js";

type MenuPos = { left: number; bottom: number; width: number };

/** `providerId::model` → tiers that model accepts, from `config/get`. */
type CapsByKey = Record<string, ReasoningEffortCaps>;

export function ThinkingEffortPicker({ cp }: { cp: Codepilot }): React.ReactElement | null {
  const { state, client } = cp;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const [models, setModels] = useState<SelectableModelInfo[]>([]);
  const [capsByKey, setCapsByKey] = useState<CapsByKey>({});
  // Bumped after a save so the values read from prefs below are re-read; an
  // intensity edit leaves `state.model` untouched, so nothing else re-renders.
  const [revision, setRevision] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const model = state.model;
  const providerId = state.providerId ?? "";

  const refresh = useCallback(async () => {
    if (state.connection !== "connected") return;
    try {
      const snap = await client.getConfig(state.cwd || undefined);
      setModels(snap.selectableModels.filter((m) => m.kind === "chat"));
      const next: CapsByKey = {};
      for (const [id, preset] of Object.entries(snap.providers ?? {})) {
        for (const [m, caps] of Object.entries(preset.modelCapabilities ?? {})) {
          const mc: ModelCapabilities = caps;
          if (mc.reasoningEffortChoices) {
            next[capsKey(id, m)] = { reasoningEffortChoices: mc.reasoningEffortChoices };
          }
        }
      }
      setCapsByKey(next);
    } catch {
      /* optional metadata: the tier heuristic in core still decides */
    }
  }, [client, state.connection, state.cwd]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const updatePos = useCallback((): void => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const bounds = el.closest("[data-cp-composer]")?.getBoundingClientRect();
    const leftEdge = bounds ? bounds.left : 8;
    const rightEdge = bounds ? bounds.right : window.innerWidth - 8;
    const avail = Math.max(200, rightEdge - leftEdge);
    const width = Math.min(Math.max(r.width, 260), avail);
    const left = Math.min(Math.max(r.left, leftEdge), rightEdge - width);
    setPos({ left, bottom: window.innerHeight - r.top + 6, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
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
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    const timer = window.setTimeout(() => document.addEventListener("mousedown", onDoc), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (state.connection !== "connected") return null;

  // `state.providerId` can be the `_active` sentinel; fall back to matching the
  // model alone so the provider label (and thus the wire dialect) still resolves.
  const row =
    models.find((m) => m.model === model && m.providerId === providerId) ??
    models.find((m) => m.model === model);
  const label = row?.providerLabel ?? providerId;
  const choices: ReasoningEffortChoice[] = model
    ? effortChoices(model, label, row?.providerId ?? providerId, capsByKey)
    : [];
  // No tiers → the model exposes no knob, so a chip would be noise.
  if (!model || choices.length === 0) return null;

  void revision;
  const defaultEffort = loadDefaultReasoningEffort();
  const override = loadReasoningEffortChoice(model, providerId);
  const effective: ReasoningEffortChoice = override ?? defaultEffort ?? "off";
  const followsDefault = override === undefined;

  const chooseDefault = async (effort: ReasoningEffort | undefined): Promise<void> => {
    try {
      await cp.setDefaultReasoningEffort(effort);
      setRevision((n) => n + 1);
    } catch (err) {
      cp.notify(describeError(err));
    }
  };

  const chooseForModel = async (choice: ReasoningEffortChoice | undefined): Promise<void> => {
    try {
      await cp.setModelReasoningEffort(choice);
      setRevision((n) => n + 1);
    } catch (err) {
      cp.notify(describeError(err));
    }
  };

  const chip = (
    key: string,
    text: string,
    on: boolean,
    onClick: () => void,
  ) => (
    <button
      key={key}
      type="button"
      className={`rounded px-1.5 py-0.5 text-[10.5px] ${
        on
          ? "bg-[var(--color-accent)] text-white"
          : "bg-[var(--color-surface)] text-[var(--color-ink-dim)] ring-1 ring-[var(--color-edge-subtle)] hover:text-[var(--color-ink)]"
      }`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {text}
    </button>
  );

  const menu =
    open &&
    pos &&
    createPortal(
      <div
        ref={menuRef}
        className="fixed z-[200] rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-2 py-2 shadow-lg"
        style={{ left: pos.left, bottom: pos.bottom, width: pos.width }}
      >
        <div className="cp-eyebrow px-1 pb-1">{t("Default intensity")}</div>
        <div className="mb-2 flex flex-wrap items-center gap-1 px-1">
          {chip(
            "default-unset",
            t("Not set"),
            defaultEffort === undefined,
            () => void chooseDefault(undefined),
          )}
          {REASONING_EFFORTS.map((tier) =>
            chip(
              `default-${tier}`,
              effortLabel(tier),
              defaultEffort === tier,
              () => void chooseDefault(tier),
            ),
          )}
        </div>
        <div className="cp-eyebrow px-1 pb-1">{t("This model")}</div>
        <div className="flex flex-wrap items-center gap-1 px-1">
          {chip(t("Follow default"), t("Follow default"), followsDefault, () =>
            void chooseForModel(undefined),
          )}
          {choices.map((c) =>
            chip(
              `model-${c}`,
              effortLabel(c),
              !followsDefault && override === c,
              () => void chooseForModel(c),
            ),
          )}
        </div>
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
        title={`${t("Thinking intensity")}: ${effortLabel(effective)}${
          followsDefault ? ` (${t("Default")})` : ""
        }`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="min-w-0 truncate">{effortLabel(effective)}</span>
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 opacity-50" />
      </button>
      {menu}
    </>
  );
}
