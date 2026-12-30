import { lazy, Suspense, useEffect, useState } from "react";

import type { Codepilot } from "../../state/useCodepilot.js";
import { t } from "../../i18n.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { RefreshIcon, XIcon } from "../Icons.js";
import type { Locale } from "../../i18n.js";
import type { Layout, ThemeName, ThemePreference } from "../../surface.js";
import type { PanelPosition } from "./GeneralSection.js";
import { SettingsExtras } from "./SettingsExtras.js";
import type { SettingsNav } from "./panelTypes.js";
import { consumePendingSettingsNav } from "./settingsNav.js";

/** Provider + model settings drawer — endpoints are independent of vendor templates. */
import { useModelsSection } from "./useModelsSection.js";

const ModelsSection = lazy(() => import("./ModelsSection.js").then((m) => ({ default: m.ModelsSection })));

function SettingsNavList({
  compact,
  navQuery,
  onNavQueryChange,
  nav,
  onSelectNav,
}: {
  compact: boolean;
  navQuery: string;
  onNavQueryChange: (value: string) => void;
  nav: SettingsNav;
  onSelectNav: (nav: SettingsNav) => void;
}): React.ReactElement {
  return (
    <nav
      className={
        compact
          ? "flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-edge-subtle)] px-3 py-2"
          : "flex w-48 shrink-0 flex-col gap-2 overflow-y-auto border-r border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-3"
      }
    >
      {!compact && (
        <input
          className="cp-input mx-1 py-1.5 text-[12px]"
          value={navQuery}
          placeholder={t("Search settings")}
          aria-label={t("Search settings")}
          onChange={(e) => onNavQueryChange(e.target.value)}
        />
      )}
      {(
        [
          {
            group: t("Preferences"),
            items: [
              ["general", t("General")],
              ["appearance", t("Appearance")],
              ["conversation", t("Conversation")],
            ],
          },
          {
            group: t("Capabilities"),
            items: [
              ["models", t("Models")],
              ["gateway", t("Gateway")],
              ["plugins", t("Plugins")],
              ["browser", t("Browser")],
              ["search", t("Search and images")],
            ],
          },
        ] as const
      )
        .map((block) => {
          const q = navQuery.trim().toLowerCase();
          const items = block.items.filter(([, label]) => !q || label.toLowerCase().includes(q));
          return { ...block, items };
        })
        .filter((block) => block.items.length > 0)
        .map((block, blockIndex) => (
          <div
            key={block.group}
            className={
              compact
                ? "flex shrink-0 gap-1"
                : `flex flex-col gap-0.5 ${blockIndex > 0 ? "mt-1 border-t border-[var(--color-edge-subtle)] pt-3" : ""}`
            }
          >
            {!compact && (
              <div className="px-3 pb-1 text-[11px] font-semibold tracking-wider text-[var(--color-accent)] uppercase">{block.group}</div>
            )}
            {block.items.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`rounded-[8px] px-3 py-1.5 text-left text-[13px] ${
                  nav === id
                    ? "bg-[var(--color-surface-hover)] font-medium text-[var(--color-ink)]"
                    : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                } ${compact ? "shrink-0" : "w-full"}`}
                onClick={() => onSelectNav(id)}
              >
                {label}
              </button>
            ))}
          </div>
        ))}
    </nav>
  );
}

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
  const [navQuery, setNavQuery] = useState("");
  // Embedded sheet width — must stay with other hooks (never after `!open` return).
  const [widePane, setWidePane] = useState(() => (typeof window !== "undefined" ? window.matchMedia("(min-width: 720px)").matches : true));

  useEffect(() => {
    const applyNav = (section: string | undefined): void => {
      // Capabilities live in FeatureDialog; Settings only keeps config + plugins.
      if (
        section === "general" ||
        section === "appearance" ||
        section === "conversation" ||
        section === "search" ||
        section === "models" ||
        section === "plugins" ||
        section === "gateway" ||
        section === "browser"
      ) {
        setNav(section);
      }
    };
    const onNav = (ev: Event): void => {
      consumePendingSettingsNav();
      applyNav((ev as CustomEvent<{ section?: string }>).detail?.section);
    };
    // Apply a section requested before this lazily loaded panel mounted.
    applyNav(consumePendingSettingsNav());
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
        fill ? "fixed inset-0 z-50 flex flex-col bg-[var(--color-bg)]" : "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
      }
      onClick={fill ? undefined : onClose}
    >
      <div
        className={
          fill
            ? "flex h-full w-full flex-col overflow-hidden bg-[var(--color-surface)]"
            : "flex h-[min(720px,90vh)] w-full max-w-4xl animate-fade-in flex-col overflow-hidden rounded-[14px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] shadow-2xl"
        }
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t("Settings")}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Settings")}</div>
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

        <div className={`flex min-h-0 flex-1 overflow-hidden ${fill && !widePane ? "flex-col" : ""}`}>
          <SettingsNavList compact={fill && !widePane} navQuery={navQuery} onNavQueryChange={setNavQuery} nav={nav} onSelectNav={setNav} />

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {error && nav === "models" && (
              <div className="mx-4 mt-3 shrink-0 rounded-sm border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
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
              <Suspense
                fallback={<div className="p-4 text-[12px] text-[var(--color-ink-faint)]">{t("Loading…")}</div>}
              >
                <ModelsSection m={models} sheet={sheet} nav={nav} />
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
