import { useMemo, useState } from "react";
import { t } from "../i18n.js";
import { ChevronIcon, FileIcon } from "../components/Icons.js";
import { touchedFiles } from "../state/selectors.js";
import type { Codepilot } from "../state/useCodepilot.js";

/**
 * Files the agent created or edited, as one collapsible summary card.
 *
 * This used to be a flat row of chips: every touched file added another chip,
 * so a run that edited a dozen files pushed the transcript and the composer
 * off screen. The list now folds behind a one-line header (count + total
 * diffstat) and opens on demand, staying bounded by a max height.
 */
const AUTO_OPEN_MAX = 3;

export function EmbeddedFiles({
  cp,
  onOpenFile,
}: {
  cp: Codepilot;
  onOpenFile(path: string): void;
}): React.ReactElement | null {
  const files = useMemo(() => touchedFiles(cp.state.rows), [cp.state.rows]);
  // `null` = follow the default (open while the list is short); a click pins it.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? files.length <= AUTO_OPEN_MAX;

  // Hidden mid-run: the summary is about what the run delivered, and a count
  // that keeps growing under the composer is noise while it is still working.
  if (files.length === 0 || cp.state.status !== "idle") return null;

  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);

  return (
    <div className="mt-3 overflow-hidden rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
      <button
        type="button"
        onClick={() => setUserOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]"
      >
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 text-[var(--color-ink-faint)]" />
        <span className="shrink-0 font-medium text-[var(--color-ink)]">
          {files.length} {t("Files")}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]">
          {added > 0 && <span className="text-[var(--color-add)]">+{added}</span>}
          {removed > 0 && <span className="text-[var(--color-remove)]">−{removed}</span>}
        </span>
      </button>
      {open && (
        <ul className="max-h-56 overflow-auto border-t border-[var(--color-edge-subtle)] py-0.5">
          {files.map((f) => {
            const name = f.path.split(/[/\\]/).pop() ?? f.path;
            return (
              <li key={f.path}>
                <button
                  type="button"
                  onClick={() => onOpenFile(f.path)}
                  title={f.path}
                  className="flex w-full items-center gap-2 px-2 py-1 text-left transition-colors hover:bg-[var(--color-surface-hover)]"
                >
                  <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
                  <span className="min-w-0 shrink-0 truncate font-mono text-[11.5px] text-[var(--color-ink)]">
                    {name}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--color-ink-faint)]">
                    {f.path}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[10.5px]">
                    {f.added > 0 && <span className="text-[var(--color-add)]">+{f.added}</span>}
                    {f.removed > 0 && (
                      <span className="ml-1 text-[var(--color-remove)]">−{f.removed}</span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
