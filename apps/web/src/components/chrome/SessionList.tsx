import { useMemo, useState } from "react";

import type { SessionSummary } from "@codepilot/core";

import { dateBucket, type DateBucket } from "../../state/selectors.js";
import { t } from "../../i18n.js";
import { SearchIcon } from "../Icons.js";

export const DEFAULT_SESSION_PREVIEW = 5;
export const SESSION_PAGE_SIZE = 10;

export function SessionList({
  sessions,
  activeId,
  activeRunning = false,
  onResume,
  emptyText,
  icon,
}: {
  sessions: SessionSummary[];
  activeId?: string;
  /** Local live status for the open session before the next list poll lands. */
  activeRunning?: boolean;
  onResume(id: string): void;
  emptyText: string;
  icon?: React.ReactNode;
}): React.ReactElement {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = sessions.filter((s) => !q || (s.title || s.id).toLowerCase().includes(q)).sort((a, b) => b.updatedAt - a.updatedAt);
    const out: Array<{ bucket: DateBucket; items: SessionSummary[] }> = [];
    for (const s of filtered) {
      const bucket = dateBucket(s.updatedAt);
      const last = out[out.length - 1];
      if (last && last.bucket === bucket) last.items.push(s);
      else out.push({ bucket, items: [s] });
    }
    return out;
  }, [sessions, query]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sessions.length > 6 && (
        <label className="mx-3 mb-2 flex items-center gap-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-1.5">
          <SearchIcon className="h-3.5 w-3.5 text-[var(--color-ink-faint)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Search…")}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--color-ink)] outline-none placeholder:text-[var(--color-ink-faint)]"
          />
        </label>
      )}
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {sessions.length === 0 && <div className="px-2 py-3 text-[12px] text-[var(--color-ink-faint)]">{emptyText}</div>}
        {groups.map((g) => (
          <div key={g.bucket} className="mb-2">
            <div className="cp-eyebrow px-2 pt-2 pb-1">{t(g.bucket)}</div>
            {g.items.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => onResume(s.id)}
                title={`${s.title || s.id}\n${s.cwd}`}
                className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors ${
                  s.id === activeId
                    ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
                    : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                }`}
              >
                {icon ? <span className="shrink-0 text-[var(--color-ink-faint)]">{icon}</span> : null}
                <span className="min-w-0 flex-1 truncate text-[13px]">{s.title || s.id}</span>
                {(s.running === true || (s.id === activeId && activeRunning)) && (
                  <span
                    className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-[var(--color-accent)] border-t-transparent"
                    title={t("Running")}
                    aria-label={t("Running")}
                  />
                )}
                <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">{shortTime(s.updatedAt)}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** One session row in the workspace nav, with a hover ··· menu for
 * pin/archive. Pinned rows show a ★ marker. Right-click opens the same actions. */
export function SessionRow({
  s,
  active,
  waiting,
  running = false,
  sessionIcon,
  menuOpen,
  onToggleMenu,
  onResume,
  onPin,
  onArchive,
  onUnarchive,
  onContextMenu,
}: {
  s: SessionSummary;
  ws: string;
  active: boolean;
  /** Blocked on an unanswered permission/question — the attention badge. */
  waiting?: ("permission" | "question")[];
  /** A turn is currently executing for this session. */
  running?: boolean;
  sessionIcon?: React.ReactNode;
  menuOpen: boolean;
  onToggleMenu(): void;
  onResume(): void;
  onPin?(): void;
  onArchive?(): void;
  onUnarchive?(): void;
  onContextMenu?(e: React.MouseEvent): void;
}): React.ReactElement {
  const hasMenu = !!(onPin || onArchive || onUnarchive);
  return (
    <div
      className={`group/row relative flex w-full cursor-pointer items-stretch gap-1 rounded-sm transition-colors ${
        active
          ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
          : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
      }`}
      onClick={onResume}
      onContextMenu={onContextMenu}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onResume();
        }}
        title={`${s.title || s.id}\n${s.cwd}`}
        className="flex min-h-[32px] min-w-0 flex-1 items-center gap-2 self-stretch px-2 py-1.5 text-left"
      >
        {s.pinned ? (
          <span className="shrink-0 text-[var(--color-ink-faint)]">★</span>
        ) : sessionIcon ? (
          <span className="shrink-0 text-[var(--color-ink-faint)]">{sessionIcon}</span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-[12px]">{s.title || s.id}</span>
        {running && (
          <span
            className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-[var(--color-accent)] border-t-transparent"
            title={t("Running")}
            aria-label={t("Running")}
          />
        )}
        {waiting && waiting.length > 0 && (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-signal)]"
            title={waiting.includes("permission") ? t("Waiting for your approval") : t("Waiting for your answer")}
          />
        )}
        <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">{shortTime(s.updatedAt)}</span>
      </button>
      {hasMenu && (
        <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={`cp-icon-btn ${
              menuOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100"
            }`}
            title={t("More")}
            aria-label={t("More")}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMenu();
            }}
          >
            <span className="text-[13px] leading-none">⋯</span>
          </button>
          {menuOpen && (
            <div
              className="absolute right-0 z-20 mt-1 min-w-[132px] rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
              role="menu"
            >
              {onPin && (
                <button
                  type="button"
                  className="block w-full px-3 py-1.5 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                  onClick={(e) => {
                    e.stopPropagation();
                    onPin();
                  }}
                >
                  {s.pinned ? t("Unpin") : t("Pin")}
                </button>
              )}
              {onArchive && (
                <button
                  type="button"
                  className="block w-full px-3 py-1.5 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                  onClick={(e) => {
                    e.stopPropagation();
                    onArchive();
                  }}
                >
                  {t("Archive")}
                </button>
              )}
              {onUnarchive && (
                <button
                  type="button"
                  className="block w-full px-3 py-1.5 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnarchive();
                  }}
                >
                  {t("Unarchive")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function shortTime(ts: number): string {
  const d = new Date(ts);
  if (dateBucket(ts) === "Today") return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "numeric", day: "numeric" });
}
