/**
 * First-class capability surfaces, not Settings tabs:
 * - Skills · Connectors hub (tabbed)
 * - Schedule / Remote standalone dialogs
 * Plugins stay in Settings — not promoted here.
 */
import { useEffect, useState } from "react";

import type { Locale } from "../i18n.js";
import { t } from "../i18n.js";
import type { Codepilot } from "../state/useCodepilot.js";
import type { Layout, ThemeName, ThemePreference } from "../surface.js";
import { consumePendingFeature, type FeatureSection, HUB_TABS, type HubTab, isFeatureSection, isHubTab } from "./featureNav.js";
import { XIcon } from "./Icons.js";
import type { PanelPosition } from "./settings/GeneralSection.js";
import { SettingsExtras } from "./settings/SettingsExtras.js";

export type { FeatureSection, HubTab } from "./featureNav.js";

export type FeatureDialogProps = {
  cp: Codepilot;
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
};

type View =
  | { kind: "hub"; tab: HubTab }
  | { kind: "schedule" }
  | { kind: "memory" }
  | { kind: "remote" }
  | { kind: "invocations"; args?: string }
  | { kind: "subagents" }
  | { kind: "permissions" };

function viewFromSection(section: FeatureSection): View {
  if (section === "schedule") return { kind: "schedule" };
  if (section === "memory") return { kind: "memory" };
  if (section === "remote") return { kind: "remote" };
  if (section === "invocations") return { kind: "invocations" };
  if (section === "subagents") return { kind: "subagents" };
  if (section === "permissions") return { kind: "permissions" };
  return { kind: "hub", tab: section };
}

const HUB_TAB_LABEL: Record<HubTab, string> = {
  skills: "Skills",
  connectors: "Connectors",
  "custom-mcp": "Custom connectors",
};

function FeatureShell({
  title,
  fill,
  onClose,
  tabs,
  activeTab,
  onTab,
  children,
}: {
  title: string;
  fill: boolean;
  onClose(): void;
  tabs?: Array<{ id: string; label: string }>;
  activeTab?: string;
  onTab?(id: string): void;
  children: React.ReactNode;
}): React.ReactElement {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className={
        fill
          ? "fixed inset-0 z-[55] flex flex-col bg-[var(--color-bg)]"
          : "fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
      }
      onClick={fill ? undefined : onClose}
    >
      <div
        className={
          fill
            ? "flex h-full w-full flex-col overflow-hidden bg-[var(--color-surface)]"
            : "flex h-[min(720px,90vh)] w-full max-w-3xl animate-fade-in flex-col overflow-hidden rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-2xl"
        }
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 sm:px-4">
          <div className="min-w-0 flex-1 text-[13px] font-semibold text-[var(--color-ink)]">{title}</div>
          <button type="button" className="cp-icon-btn" title={t("Close")} onClick={onClose}>
            <XIcon className="h-4 w-4" />
          </button>
        </div>
        {tabs && onTab && (
          <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-edge-subtle)] px-3 py-2">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`shrink-0 rounded-sm px-2.5 py-1 text-[12px] ${
                  activeTab === tab.id
                    ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
                    : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                }`}
                onClick={() => onTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

function FeatureDialogView({
  view,
  onClose,
  onHubTab,
  ...extras
}: FeatureDialogProps & {
  view: View;
  onClose(): void;
  onHubTab(tab: HubTab): void;
}): React.ReactElement {
  const fill = extras.layout === "embedded";
  const section =
    view.kind === "hub"
      ? view.tab
      : view.kind === "schedule"
        ? "schedule"
        : view.kind === "memory"
          ? "memory"
          : view.kind === "invocations"
            ? "invocations"
            : view.kind === "subagents"
              ? "subagents"
              : view.kind === "permissions"
                ? "permissions"
                : "remote";
  const title =
    view.kind === "hub"
      ? t("Skills · Connectors")
      : view.kind === "schedule"
        ? t("Schedule")
        : view.kind === "memory"
          ? t("Memory")
          : view.kind === "invocations"
            ? t("Invocations")
            : view.kind === "subagents"
              ? t("Background sub-agents")
              : view.kind === "permissions"
                ? t("Permissions")
                : t("Remote");

  return (
    <FeatureShell
      title={title}
      fill={fill}
      onClose={onClose}
      tabs={view.kind === "hub" ? HUB_TABS.map((id) => ({ id, label: t(HUB_TAB_LABEL[id]) })) : undefined}
      activeTab={view.kind === "hub" ? view.tab : undefined}
      onTab={
        view.kind === "hub"
          ? (id) => {
              if (isHubTab(id)) onHubTab(id);
            }
          : undefined
      }
    >
      <SettingsExtras
        {...extras}
        section={section}
        {...(view.kind === "invocations" && view.args !== undefined ? { invocationQuery: view.args } : {})}
        onComposePrompt={(text) => {
          extras.onComposePrompt?.(text);
          onClose();
        }}
      />
    </FeatureShell>
  );
}

/** Listens for `codepilot:open-feature` and mounts the matching surface. */
export function FeatureDialogHost(props: FeatureDialogProps): React.ReactElement | null {
  const [view, setView] = useState<View | null>(null);

  useEffect(() => {
    const apply = (section: string | undefined, args?: string): void => {
      if (!isFeatureSection(section)) return;
      const next = viewFromSection(section);
      setView(next.kind === "invocations" && args ? { ...next, args } : next);
    };
    const open = (ev: Event): void => {
      consumePendingFeature();
      const detail = (ev as CustomEvent<{ section?: string; args?: string }>).detail;
      apply(detail?.section, detail?.args);
    };
    const pending = consumePendingFeature();
    apply(pending?.section, pending?.args);
    window.addEventListener("codepilot:open-feature", open);
    return () => window.removeEventListener("codepilot:open-feature", open);
  }, []);

  if (!view) return null;
  return <FeatureDialogView {...props} view={view} onClose={() => setView(null)} onHubTab={(tab) => setView({ kind: "hub", tab })} />;
}
