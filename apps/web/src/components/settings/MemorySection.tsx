import { useCallback, useEffect, useState } from "react";
import { t } from "../../i18n.js";
import { describeError } from "../../protocol/client.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import { RefreshIcon, TrashIcon } from "../Icons.js";

type MemoryEntry = {
  scope: "project" | "user" | "progressive";
  name: string;
  size: number;
  updatedAt: number;
  preview: string;
};

function scopeLabel(scope: MemoryEntry["scope"]): string {
  if (scope === "project") return t("Project memory");
  if (scope === "user") return t("User memory");
  return t("Progressive memory");
}

export function MemorySection({ cp }: { cp: Codepilot }): React.ReactElement {
  const { client, state } = cp;
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const cwd = state.cwd || undefined;

  const load = useCallback(async () => {
    if (state.connection !== "connected") return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.listMemory(cwd);
      setEntries(result.entries);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [client, cwd, state.connection]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (entry: MemoryEntry): Promise<void> => {
    if (!window.confirm(t("Delete this memory file?"))) return;
    setBusy(true);
    setError(undefined);
    try {
      await client.deleteMemory(entry.scope, entry.name, cwd);
      await load();
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 p-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Memory")}</div>
          <p className="mt-1 text-[12px] text-[var(--color-ink-faint)]">
            {t("Durable notes the agent wrote for this project and your user profile. Delete files you no longer want recalled.")}
          </p>
        </div>
        <button type="button" className="cp-btn shrink-0 py-1 text-[12px]" disabled={busy} onClick={() => void load()}>
          <RefreshIcon className="mr-1 inline h-3 w-3" />
          {t("Refresh")}
        </button>
      </div>

      {error ? <div className="rounded-sm bg-[var(--color-remove-dim)] px-2 py-1 text-[11px] text-[var(--color-remove)]">{error}</div> : null}

      {entries.length === 0 ? (
        <div className="rounded-sm border border-[var(--color-edge-subtle)] px-3 py-4 text-center text-[12px] text-[var(--color-ink-faint)]">
          {busy ? t("Loading…") : t("No stored memory yet.")}
        </div>
      ) : (
        <ul className="space-y-2">
          {entries.map((entry) => (
            <li key={`${entry.scope}:${entry.name}`} className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-2.5">
              <div className="flex items-center gap-2">
                <span className="shrink-0 rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">
                  {scopeLabel(entry.scope)}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--color-ink)]" title={entry.name}>
                  {entry.name}
                </span>
                <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">
                  {entry.size.toLocaleString()} B · {new Date(entry.updatedAt).toLocaleString()}
                </span>
                <button
                  type="button"
                  className="cp-icon-btn shrink-0 text-[var(--color-remove)]"
                  disabled={busy}
                  title={t("Delete")}
                  aria-label={t("Delete")}
                  onClick={() => void remove(entry)}
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                </button>
              </div>
              <pre className="mt-1.5 max-h-24 overflow-hidden whitespace-pre-wrap break-words text-[11px] leading-4 text-[var(--color-ink-dim)]">
                {entry.preview}
              </pre>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
