/** Background sub-agent task center: durable jobs plus live controls. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { BackgroundSubagentJob } from "@codepilot/core";

import { describeError } from "../../protocol/client.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import { t } from "../../i18n.js";

function statusClass(status: BackgroundSubagentJob["status"]): string {
  if (status === "ok") return "border-[var(--color-add)]/30 bg-[var(--color-add)]/10 text-[var(--color-add)]";
  if (status === "failed") return "border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 text-[var(--color-remove)]";
  if (status === "interrupted") return "border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 text-[var(--color-warn)]";
  return "border-[var(--color-accent)]/30 bg-[var(--color-accent-dim)] text-[var(--color-accent)]";
}

function fmtTime(ts: number | undefined): string {
  return ts === undefined ? "—" : new Date(ts).toLocaleString();
}

function duration(job: BackgroundSubagentJob): string {
  if (job.startedAt === undefined) return "—";
  const end = job.finishedAt ?? Date.now();
  const secs = Math.max(0, Math.round((end - job.startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m${secs % 60}s`;
}

function Detail({ label, value, mono = false }: { label: string; value: string; mono?: boolean }): React.ReactElement {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">{label}</div>
      <div className={`mt-0.5 break-all text-[12px] text-[var(--color-ink-dim)] ${mono ? "font-mono" : ""}`}>{value}</div>
    </div>
  );
}

export function SubagentsSection({ cp }: { cp: Codepilot }): React.ReactElement {
  const [jobs, setJobs] = useState<BackgroundSubagentJob[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const sessionId = cp.state.sessionId;
    if (!sessionId) {
      setJobs([]);
      return;
    }
    setBusy("refresh");
    try {
      const r = await cp.client.sessionSubagentList(sessionId);
      setJobs(r.jobs);
      setError(undefined);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  }, [cp.client, cp.state.sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The core/server remains authoritative. Rows only act as a cheap invalidation
  // signal: when a background lifecycle row or durable completion notice arrives,
  // debounce and refetch the projected job list rather than interpreting events here.
  const liveSignal = useMemo(() => {
    let subagentRuns = 0;
    for (const runs of Object.values(cp.state.subagents ?? {})) subagentRuns += runs.length;
    let notices = 0;
    for (const row of cp.state.rows) if (row.kind === "system_notice") notices += 1;
    return `${subagentRuns}:${notices}`;
  }, [cp.state.rows, cp.state.subagents]);
  const firstSignal = useRef(true);
  useEffect(() => {
    if (firstSignal.current) {
      firstSignal.current = false;
      return;
    }
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [liveSignal, load]);

  const selected = jobs?.find((j) => j.sessionId === selectedId) ?? jobs?.[jobs.length - 1];
  const running = jobs?.filter((j) => j.status === "running").length ?? 0;

  const control = async (kind: "wait" | "interrupt", job: BackgroundSubagentJob): Promise<void> => {
    const sessionId = cp.state.sessionId;
    if (!sessionId || busy) return;
    setBusy(`${kind}:${job.sessionId}`);
    try {
      if (kind === "wait") await cp.client.sessionSubagentWait(sessionId, job.sessionId);
      else await cp.client.sessionSubagentInterrupt(sessionId, job.sessionId);
      setError(undefined);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
      await load();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 text-[12px] text-[var(--color-ink-dim)]">
          {jobs === null ? t("Loading…") : `${jobs.length} ${t("background sub-agents")} · ${running} ${t("running")}`}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="shrink-0 rounded-lg border border-[var(--color-edge)] px-3 py-2 text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
        >
          {busy === "refresh" ? t("Refreshing…") : t("Refresh")}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-h-0 overflow-auto rounded-xl border border-[var(--color-edge-subtle)]">
          {jobs && jobs.length === 0 && (
            <div className="p-4 text-[12px] text-[var(--color-ink-faint)]">{t("No background sub-agents in this session.")}</div>
          )}
          {(jobs ?? []).map((job) => {
            const active = selected?.sessionId === job.sessionId;
            return (
              <button
                key={`${job.sessionId}:${job.runSeq ?? 0}`}
                type="button"
                onClick={() => setSelectedId(job.sessionId)}
                className={`flex w-full items-center gap-3 border-b border-[var(--color-edge-subtle)] px-3 py-2.5 text-left last:border-b-0 ${
                  active ? "bg-[var(--color-accent-dim)]" : "hover:bg-[var(--color-surface-hover)]"
                }`}
              >
                <span className={`inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${statusClass(job.status)}`}>
                  {t(job.status)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] text-[var(--color-ink)]">{job.objective}</span>
                  <span className="block truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">
                    #{job.runSeq ?? "—"} · {job.sessionId} · {duration(job)}{job.live ? " · live" : ""}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="min-h-0 overflow-auto rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-3">
          {selected ? (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Background sub-agent")}</div>
                  <div className="mt-0.5 break-all font-mono text-[10.5px] text-[var(--color-ink-faint)]">{selected.sessionId}</div>
                </div>
                <span className={`inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${statusClass(selected.status)}`}>
                  {t(selected.status)}
                </span>
              </div>
              <Detail label={t("objective")} value={selected.objective} />
              <div className="grid grid-cols-2 gap-3">
                <Detail label={t("run")} value={`#${selected.runSeq ?? "—"}`} mono />
                <Detail label={t("steps")} value={selected.steps !== undefined ? String(selected.steps) : "—"} mono />
                <Detail label={t("started")} value={fmtTime(selected.startedAt)} />
                <Detail label={t("updated")} value={fmtTime(selected.updatedAt)} />
                <Detail label={t("duration")} value={duration(selected)} mono />
                <Detail label={t("owner")} value={selected.live ? t("this process") : selected.status === "running" ? t("not live here") : t("finished")} />
              </div>
              {selected.summary && (
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">{t("summary")}</div>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--color-surface)] p-2 font-mono text-[11px] leading-4 text-[var(--color-ink-dim)]">
                    {selected.summary}
                  </pre>
                </div>
              )}
              {selected.status === "running" && selected.live && (
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void control("wait", selected)}
                    className="rounded-lg border border-[var(--color-edge)] px-3 py-1.5 text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                  >
                    {busy === `wait:${selected.sessionId}` ? t("Waiting…") : t("Wait")}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void control("interrupt", selected)}
                    className="rounded-lg border border-[var(--color-remove)]/40 px-3 py-1.5 text-[12px] text-[var(--color-remove)] hover:bg-[var(--color-remove)]/10 disabled:opacity-50"
                  >
                    {busy === `interrupt:${selected.sessionId}` ? t("Interrupting…") : t("Interrupt")}
                  </button>
                </div>
              )}
              {selected.status === "running" && !selected.live && (
                <div className="rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-2 py-1.5 text-[11px] text-[var(--color-warn)]">
                  {t("This job is not owned by the connected process. A writer reload reconciles dead running jobs as interrupted.")}
                </div>
              )}
            </div>
          ) : (
            <div className="text-[12px] text-[var(--color-ink-faint)]">{t("Select a background sub-agent.")}</div>
          )}
        </div>
      </div>
    </div>
  );
}
