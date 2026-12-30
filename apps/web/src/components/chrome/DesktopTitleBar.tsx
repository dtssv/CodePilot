import { t, useLocale } from "../../i18n.js";

const MENUS = [
  { id: "file", label: "Menu File" },
  { id: "edit", label: "Menu Edit" },
  { id: "view", label: "Menu View" },
  { id: "help", label: "Menu Help" },
] as const;

/** Windows/Linux caption bar: app menus and the native window controls share one strip. */
export function DesktopTitleBar(): React.ReactElement | null {
  useLocale();
  const desktop = typeof window !== "undefined" ? window.codepilotDesktop : undefined;
  if (!desktop || desktop.platform === "darwin" || !desktop.popupMenu) return null;

  return (
    <>
      <div
        className="flex h-10 shrink-0 items-stretch bg-[var(--color-bg)] [-webkit-app-region:drag]"
        style={{
          paddingRight: "max(138px, calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw)))",
        }}
      >
        <nav className="flex items-center gap-0.5 px-2 [-webkit-app-region:no-drag]" aria-label={t("Application menu")}>
          {MENUS.map((menu) => (
            <button
              key={menu.id}
              type="button"
              className="rounded-sm px-2 py-1 text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                void desktop.popupMenu?.(menu.id, rect.left, rect.bottom);
              }}
            >
              {t(menu.label)}
            </button>
          ))}
        </nav>
      </div>
      {/* The native caption-button overlay covers the titlebar's right edge;
          a sibling rule below it keeps the divider continuous across the window. */}
      <div className="h-px w-full shrink-0 bg-[var(--color-edge-subtle)]" aria-hidden="true" />
    </>
  );
}
