import { useEffect, useState } from "react";

import type { Codepilot } from "../../state/useCodepilot.js";
import type {
  ConfigProviderPreset,
  ConfigSnapshot,
  CopilotAuthSnapshot,
  ModelCapabilities,
  ModelModality,
  ProviderTemplateInfo,
  RemoteModelInfo,
} from "../../protocol/client.js";
import { t } from "../../i18n.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { RefreshIcon, XIcon } from "../Icons.js";
import type { Locale } from "../../i18n.js";
import type { Layout, ThemeName, ThemePreference } from "../../surface.js";
import type { PanelPosition } from "./GeneralSection.js";
import { SettingsExtras } from "./SettingsExtras.js";
import type {
  DraftMode,
  EngineUpdateRow,
  HeaderRow,
  SettingsNav,
  WireProtocol,
} from "./panelTypes.js";
import {
  ALL_MODALITIES,
  DEFAULT_MAX_OUTPUT,
  apiStyleFromWire,
  buildEndpointRows,
  clampContext,
  defaultCaps,
  formatContextTokens,
  headersToRows,
  isLocalBaseURL,
  mergeCustomTemplates,
  mergeRemoteCaps,
  nextEndpointId,
  providerFromWire,
  reconcileRemoteSelection,
  rowsToHeaders,
  templateForEndpoint,
  templateLabel,
  wireFromSaved,
} from "./panelHelpers.js";

/** Provider + model settings drawer — endpoints are independent of vendor templates. */
import { useModelsSection } from "./useModelsSection.js";
import { ModelsSection } from "./ModelsSection.js";

export function SettingsPanel({
  cp,
  open,
  onClose,
  onComposePrompt,
  themePreference,
  onTheme,
  themeName,
  onThemeName,
  onLocale,
  panelPosition,
  onPanelPosition,
  layout,
  onLayout,
}: {
  cp: Codepilot;
  open: boolean;
  onClose(): void;
  /** Prefill the main composer (e.g. skill-creator) and close settings. */
  onComposePrompt?: (text: string) => void;
  themePreference: ThemePreference;
  onTheme(theme: ThemePreference): void;
  themeName: ThemeName;
  onThemeName(name: ThemeName): void;
  onLocale(locale: Locale): void;
  panelPosition?: PanelPosition;
  onPanelPosition?(position: PanelPosition): void;
  layout: Layout;
  onLayout(layout: Layout): void;
}): React.ReactElement | null {
  const models = useModelsSection(cp, open);
  const { error, reload } = models;
  const [nav, setNav] = useState<SettingsNav>("general");
  // Embedded sheet width — must stay with other hooks (never after `!open` return).
  const [widePane, setWidePane] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 720px)").matches : true,
  );

  useEffect(() => {
    const onNav = (ev: Event): void => {
      const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
      // Capabilities live in FeatureDialog; Settings only keeps config + plugins.
      if (
        section === "general" ||
        section === "models" ||
        section === "plugins" ||
        section === "gateway"
      ) {
        setNav(section);
      }
    };
    window.addEventListener("codepilot:settings-nav", onNav);
    return () => window.removeEventListener("codepilot:settings-nav", onNav);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Embedded (IDE plugin) full-bleed sheet: stack models panes when narrow;
  // side-by-side once wide enough (VS Code Settings editor, IDEA stretchWidth).

  useEffect(() => {
    if (typeof window === "undefined" || !open) return;
    const mq = window.matchMedia("(min-width: 720px)");
    const apply = (): void => setWidePane(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [open]);

  const fill = layout === "embedded";
  const sheet = fill && !widePane;

  if (!open) return null;

  return (
    <div
      className={
        fill
          ? "fixed inset-0 z-50 flex flex-col bg-[var(--color-bg)]"
          : "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
      }
      onClick={fill ? undefined : onClose}
    >
      <div
        className={
          fill
            ? "flex h-full w-full flex-col overflow-hidden bg-[var(--color-surface)]"
            : "flex h-[min(720px,90vh)] w-full max-w-3xl animate-fade-in flex-col overflow-hidden rounded-2xl border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-2xl"
        }
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t("Settings")}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-[var(--color-ink)]">{t("Settings")}</div>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <button type="button" className="cp-icon-btn" title={t("Refresh")} onClick={() => void reload()}>
              <RefreshIcon className="h-4 w-4" />
            </button>
            <button type="button" className="cp-icon-btn" title={t("Close")} onClick={onClose}>
              <XIcon className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-edge-subtle)] px-3 py-2">
          {(
            [
              ["general", t("General")],
              ["models", t("Models")],
              ["gateway", t("Gateway")],
              ["plugins", t("Plugins")],
              ["browser", t("Browser")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`shrink-0 rounded-lg px-2.5 py-1 text-[12px] ${
                nav === id
                  ? "bg-[var(--color-accent-dim)] text-[var(--color-ink)]"
                  : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
              }`}
              onClick={() => setNav(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {error && nav === "models" && (
          <div className="mx-4 mt-3 shrink-0 rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
            {error}
          </div>
        )}

        {nav !== "models" ? (
          <ErrorBoundary label={t(nav === "gateway" ? "Gateway" : "Settings")}>
          <SettingsExtras
            cp={cp}
            section={nav}
            themePreference={themePreference}
            onTheme={onTheme}
            themeName={themeName}
            onThemeName={onThemeName}
            onLocale={onLocale}
            panelPosition={panelPosition}
            onPanelPosition={onPanelPosition}
            layout={layout}
            onLayout={onLayout}
            onComposePrompt={(text) => {
              onComposePrompt?.(text);
              onClose();
            }}
          />
          </ErrorBoundary>
        ) : (
          <ModelsSection m={models} sheet={sheet} nav={nav} />
        )}
        </div>
      </div>
    </div>
  );
}
