/** Canonical tool invocation diagnostics: interactive audit timeline without tool inputs. */


import type { ToolInvocationLedgerEntry, ToolInvocationOutcome } from "@codepilot/core";
import {
  buildToolInvocationTimelineScale,
  collapseToolInvocationCausalRows,
  parseToolInvocationLedgerQuery,
  selectToolInvocationCausalRows,
  type ToolInvocationCausalRow,
  toolInvocationLedgerEntryKey,
  toolInvocationTimelineSegment,
} from "@codepilot/core/invocation-ledger";
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../../i18n.js";
import { describeError } from "../../protocol/client.js";
import type { Codepilot } from "../../state/useCodepilot.js";

function provenance(row: ToolInvocationLedgerEntry): string {
  if (row.invocation?.source === "mcp") return `mcp:${row.invocation.mcpServer ?? "unknown"}`;
  if (row.invocation?.source === "plugin") return `plugin:${row.invocation.pluginName ?? "unknown"}`;
  return "builtin";
}

function causality(causal: ToolInvocationCausalRow): string {
  const row = causal.entry;
  if (causal.relation === "orphan") {
    const missing = row.parentToolCallId ?? row.subagentParentToolCallId;
    return `orphan — parent ${missing ?? "unknown"} is outside the current evidence`;
  }
  if (row.parentToolCallId) return `nested child of ${row.parentToolCallId}`;
  if (row.subagentParentToolCallId) {
    return `spawned by ${row.subagentParentToolCallId} in ${row.subagentParentSessionId ?? "main"}`;
  }
  return "root";
}

function outcomeClass(outcome: ToolInvocationOutcome): string {
  if (outcome === "ok") return "border-[var(--color-add)]/30 bg-[var(--color-add)]/10 text-[var(--color-add)]";
  if (outcome === "error" || outcome === "interrupted") return "border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 text-[var(--color-remove)]";
  if (outcome === "rejected" || outcome === "unknown_outcome") return "border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 text-[var(--color-warn)]";
  return "border-[var(--color-edge)] bg-[var(--color-surface)] text-[var(--color-ink-dim)]";
}

function outcomeColorVar(outcome: ToolInvocationOutcome): string {
  if (outcome === "ok") return "var(--color-add)";
  if (outcome === "error" || outcome === "interrupted") return "var(--color-remove)";
  if (outcome === "rejected" || outcome === "unknown_outcome") return "var(--color-warn)";
  return "var(--color-ink-faint)";
}

function time(ts: number | undefined): string {
  return ts === undefined ? "—" : new Date(ts).toLocaleString();
}

function Detail({ label, value, mono = false }: { label: string; value: string; mono?: boolean }): React.ReactElement {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">{t(label)}</div>
      <div className={`mt-0.5 break-all text-[12px] text-[var(--color-ink-dim)] ${mono ? "font-mono" : ""}`}>{value}</div>
    </div>
  );
}

export function InvocationsSection({ cp, initialQuery }: { cp: Codepilot; initialQuery?: string }): React.ReactElement {
  const [entries, setEntries] = useState<ToolInvocationLedgerEntry[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [queryText, setQueryText] = useState(initialQuery ?? "");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const sessionId = cp.state.sessionId;
    if (!sessionId) {
      setEntries([]);
      return;
    }
    setBusy(true);
    try {
      const r = await cp.client.sessionIntrospectionInvocationLedger(sessionId);
      setEntries(r.entries);
      setError(undefined);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [cp.client, cp.state.sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (initialQuery !== undefined) setQueryText(initialQuery);
  }, [initialQuery]);

  const parsedQuery = useMemo(() => parseToolInvocationLedgerQuery(queryText), [queryText]);
  const causalRows = useMemo(() => {
    if (!entries) return [];
    return selectToolInvocationCausalRows(entries, parsedQuery);
  }, [entries, parsedQuery]);

  const timelineScale = useMemo(
    () => buildToolInvocationTimelineScale(entries ?? []),
    [entries],
  );
  const displayRows = useMemo(
    () => collapseToolInvocationCausalRows(causalRows, collapsedKeys),
    [causalRows, collapsedKeys],
  );
  const renderCap = Math.max(200, parsedQuery.limit ?? 0);
  const visible = displayRows.slice(-renderCap);
  const hidden = displayRows.length - visible.length;
  const keyOf = toolInvocationLedgerEntryKey;
  const selected = visible.find((causal) => keyOf(causal.entry) === selectedKey) ?? visible[visible.length - 1];

  const counts = new Map<ToolInvocationOutcome, number>();
  for (const causal of causalRows) {
    if (causal.matched) counts.set(causal.entry.outcome, (counts.get(causal.entry.outcome) ?? 0) + 1);
  }
  const interrupted = causalRows.filter((causal) =>
    causal.matched && (causal.entry.outcome === "interrupted" || causal.entry.outcome === "unknown_outcome"),
  );
  const verify = interrupted.filter((causal) => causal.entry.error?.retryable !== true);
  const retry = interrupted.filter((causal) => causal.entry.error?.retryable === true);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <input
          value={queryText}
          onChange={(e) => setQueryText(e.target.value)}
          placeholder={t("Filter: --interrupted write_file · --limit 50 · --all")}
          className="w-full rounded-lg border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-3 py-2 font-mono text-[12px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
        />
        <button
          type="button"
          onClick={() => void load()}
          className="shrink-0 rounded-lg border border-[var(--color-edge)] px-3 py-2 text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
        >
          {busy ? t("Refreshing…") : t("Refresh")}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {(["ok", "error", "rejected", "interrupted", "unknown_outcome", "incomplete"] as const).map((outcome) => (
          <span key={outcome} className={`rounded-full border px-2 py-0.5 ${outcomeClass(outcome)}`}>
            {outcome} {counts.get(outcome) ?? 0}
          </span>
        ))}
        {hidden > 0 && <span className="text-[var(--color-ink-faint)]">… {hidden} earlier hidden</span>}
      </div>

      {interrupted.length > 0 && (
        <div className="rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-3 py-2 text-[12px] text-[var(--color-ink-dim)]">
          <span className="font-semibold">{t("Recovery attention")}: </span>
          {verify.length > 0 && <span>{verify.length} {t("verify before replay")}</span>}
          {verify.length > 0 && retry.length > 0 && <span> · </span>}
          {retry.length > 0 && <span>{retry.length} {t("safe to retry")}</span>}
        </div>
      )}

      {!entries && !error && <div className="text-[12px] text-[var(--color-ink-dim)]">{t("Loading invocations…")}</div>}
      {entries && (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-h-0 overflow-auto rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
            {visible.length === 0 && <div className="p-3 text-[12px] text-[var(--color-ink-dim)]">{t("No matching invocations.")}</div>}
            {visible.map((causal) => {
              const row = causal.entry;
              const key = keyOf(row);
              const active = selected && keyOf(selected.entry) === key;
              const branch = causal.depth === 0
                ? causal.relation === "orphan" ? "!" : ""
                : causal.relation === "subagent" ? "→" : "↳";
              const segment = timelineScale
                ? toolInvocationTimelineSegment(row, timelineScale)
                : undefined;
              return (
                <button
                  key={key}
                  type="button"
                  aria-expanded={causal.childCount > 0 ? !causal.collapsed : undefined}
                  onClick={() => {
                    if (active && causal.childCount > 0) {
                      setCollapsedKeys((current) => {
                        const next = new Set(current);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      });
                    } else {
                      setSelectedKey(key);
                    }
                  }}
                  className={`flex w-full items-center gap-2 border-b border-[var(--color-edge-subtle)] py-2 pr-3 text-left last:border-b-0 ${active ? "bg-[var(--color-accent-dim)]" : "hover:bg-[var(--color-surface-hover)]"} ${causal.matched ? "" : "opacity-55"}`}
                  style={{ paddingLeft: `${12 + causal.depth * 16}px` }}
                >
                  <span className={`w-20 shrink-0 rounded-full border px-1.5 py-0.5 text-center text-[10px] ${outcomeClass(row.outcome)}`}>
                    {t(row.outcome)}
                  </span>
                  {branch && <span className="shrink-0 font-mono text-[12px] text-[var(--color-ink-faint)]">{branch}</span>}
                  {causal.childCount > 0 && (
                    <span className="shrink-0 font-mono text-[11px] text-[var(--color-ink-faint)]">
                      {causal.collapsed ? "▸" : "▾"}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--color-ink)]">
                    {row.name}
                  </span>
                  {causal.childCount > 0 && (
                    <span className="shrink-0 rounded-full border border-[var(--color-edge)] px-1.5 py-0.5 text-[10px] text-[var(--color-ink-faint)]">
                      {t("$1 children").replace("$1", String(causal.collapsed ? `+${causal.hiddenDescendants}` : causal.childCount))}
                    </span>
                  )}
                  {!causal.matched && <span className="shrink-0 text-[10px] uppercase text-[var(--color-ink-faint)]">{t("context")}</span>}
                  {segment && (
                    <span className="relative hidden h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-[var(--color-edge-subtle)] md:inline-block">
                      <span
                        className="absolute top-0 h-full rounded-full"
                        style={{
                          left: `${segment.leftPct}%`,
                          width: `${segment.widthPct}%`,
                          backgroundColor: outcomeColorVar(row.outcome),
                        }}
                      />
                    </span>
                  )}
                  <span className="hidden shrink-0 text-[11px] text-[var(--color-ink-faint)] sm:inline">
                    {provenance(row)}{row.durationMs !== undefined ? ` · ${row.durationMs}ms` : ""}
                  </span>
                </button>
              );
            })}
          </div>

          <aside className="min-h-0 overflow-auto rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-3">
            {selected ? (
              <div className="flex flex-col gap-3">
                <div>
                  <div className="text-[13px] font-semibold text-[var(--color-ink)]">{selected.entry.name}</div>
                  <div className={`mt-1 inline-block rounded-full border px-2 py-0.5 text-[10px] ${outcomeClass(selected.entry.outcome)}`}>
                    {selected.entry.outcome}
                  </div>
                </div>
                <Detail label="invocation" value={selected.entry.invocationId} mono />
                <Detail label="causality" value={causality(selected)} mono />
                <Detail label="children" value={String(selected.childCount)} />
                <Detail label="provenance" value={provenance(selected.entry)} />
                <Detail label="subagent" value={selected.entry.subagentSessionId ?? "—"} mono />
                <Detail label="started" value={time(selected.entry.startedAt)} />
                <Detail label="finished" value={time(selected.entry.finishedAt)} />
                <Detail label="duration" value={selected.entry.durationMs !== undefined ? `${selected.entry.durationMs}ms` : "—"} />
                <Detail
                  label="error"
                  value={selected.entry.error
                    ? `${selected.entry.error.code} · ${selected.entry.error.retryable ? "retryable" : "not retryable"} · ${selected.entry.error.origin}`
                    : "—"}
                />
                <Detail label="record" value={`${selected.entry.recordKind}${selected.matched ? "" : " · context"}`} />
              </div>
            ) : (
              <div className="text-[12px] text-[var(--color-ink-dim)]">{t("No invocation selected.")}</div>
            )}
          </aside>
        </div>
      )}
      <div className="text-[11px] text-[var(--color-ink-faint)]">
        {t("Causal lifecycle metadata only — tool inputs are never shown. Filters keep unmatched ancestors as context; click a selected parent again to fold its subtree.")}
      </div>
    </div>
  );
}
