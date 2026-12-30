import { ArrowRightIcon, FolderIcon, LogoMark, SearchIcon, LayersIcon, WrenchIcon } from "../components/Icons.js";
import { t } from "../i18n.js";
import { CHAT_SUGGESTIONS } from "./helpers.js";

const SUGGESTION_ICONS: Array<(p: { className?: string }) => React.ReactElement> = [LayersIcon, SearchIcon, WrenchIcon];

export function ChatEmpty({
  hasSession,
  hasWorkspace,
  canOpenWorkspace = true,
  onOpenWorkspace,
  onPick,
}: {
  hasSession: boolean;
  hasWorkspace: boolean;
  canOpenWorkspace?: boolean;
  onOpenWorkspace(): void;
  onPick(p: string): void;
}): React.ReactElement {
  if (!hasWorkspace) {
    return (
      <div className="mt-[12vh] flex flex-col items-center text-center">
        <FolderIcon className="mb-4 h-12 w-12 text-[var(--color-ink-faint)]" />
        <div className="text-[20px] font-semibold tracking-tight text-[var(--color-ink)]">
          {canOpenWorkspace ? t("Open a workspace") : t("Waiting for workspace")}
        </div>
        <div className="mt-1.5 max-w-sm text-[13px] leading-5 text-[var(--color-ink-dim)]">
          {canOpenWorkspace
            ? t("Sessions are tied to a workspace. Open one or more from the sidebar.")
            : t("This remote session uses the host workspace. Ask the host to open a folder first.")}
        </div>
        {canOpenWorkspace && (
          <button
            type="button"
            className="mt-6 inline-flex items-center justify-center gap-1.5 rounded-[8px] bg-[var(--color-ink)] px-3 py-1.5 text-[12px] font-medium text-[var(--color-bg)] transition-colors hover:opacity-85"
            onClick={onOpenWorkspace}
          >
            <FolderIcon className="h-3.5 w-3.5" />
            {t("Open workspace…")}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="mt-[14vh] flex flex-col items-center text-center">
      <LogoMark size={36} className="mb-5 opacity-80" />
      <div className="text-[28px] font-semibold tracking-tight text-[var(--color-ink)]">CodePilot</div>
      <div className="mt-2 max-w-sm text-[13px] leading-5 text-[var(--color-ink-dim)]">
        {hasSession ? t("Ask anything about your code. Mention files with @path.") : t("Start a new session or resume one from the sidebar.")}
      </div>
      <div className="mt-8 flex w-full max-w-lg flex-col gap-2">
        {CHAT_SUGGESTIONS.map((s, index) => {
          const Icon = SUGGESTION_ICONS[index % SUGGESTION_ICONS.length] ?? WrenchIcon;
          return (
            <button
              key={s}
              type="button"
              onClick={() => onPick(t(s))}
              className="group flex items-center gap-3 rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-4 py-3 text-left text-[13px] font-medium text-[var(--color-ink-dim)] transition-all duration-150 hover:border-[var(--color-edge)] hover:bg-[var(--color-surface-raised)] hover:text-[var(--color-ink)] hover:shadow-[0_2px_10px_rgb(0_0_0/0.06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ink)]/20"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)] transition-colors group-hover:bg-[var(--color-bg)] group-hover:text-[var(--color-ink)]">
                <Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">{t(s)}</span>
              <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)] opacity-0 transition-all duration-150 group-hover:translate-x-0.5 group-hover:opacity-100" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
