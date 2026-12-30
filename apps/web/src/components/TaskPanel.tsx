import { useEffect, useRef, useState } from "react";

import type { SessionUsageSummary } from "@codepilot/core";
import type { CodepilotClient } from "../protocol/client.js";
import type { AppState } from "../state/reducer.js";
import {
  activePlan,
  currentActivity,
  deriveUsageMetrics,
  formatCacheRatio,
  formatTokens,
  planProgress,
  sessionTouchedFiles,
  toolTarget,
  toolVerb,
  type TouchedFile,
} from "../state/selectors.js";
import { contextCategoryColor, contextRefreshKey, effectiveContextTokens, loadSessionContextReport } from "../state/context.js";
import { t } from "../i18n.js";
import { FileIcon, RocketIcon, SpinnerIcon } from "./Icons.js";
import { PlanChecklist, ProgressBar } from "./Transcript.js";

/** Right-hand panel of a running task: progress, activity, deliverables. */
export function TaskPanel({
  state,
  onOpenFile,
  client,
  sessionId,
}: {
  state: AppState;
  onOpenFile(path: string): void;
  client?: CodepilotClient;
  sessionId?: string;
}): React.ReactElement {
  const plan = activePlan(state.plan, state.rows);
  const progress = planProgress(plan);
  const files = sessionTouchedFiles(state.touchedFiles, state.rows, state.cwd);
  const activity = currentActivity(state.rows);
  const busy = state.status !== "idle";

  return (
    <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-auto border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)] p-3">
      <Section title={t("Progress")} right={progress.total > 0 ? `${progress.done}/${progress.total}` : undefined}>
        {progress.total === 0 ? (
          <div className="text-[12px] text-[var(--color-ink-faint)]">{busy ? `${t("Thinking")}…` : t("No plan yet")}</div>
        ) : (
          <>
            <div className="mb-3">
              <ProgressBar done={progress.done} total={progress.total} />
            </div>
            <PlanChecklist steps={plan} dense />
          </>
        )}
      </Section>

      <Section title={t("Activity")}>
        {activity ? (
          <div className="flex items-center gap-2 text-[12px]">
            <SpinnerIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
            <span className="shrink-0 text-[var(--color-ink-dim)]">{t(toolVerb(activity.name, activity.input))}</span>
            <span className="min-w-0 truncate font-mono text-[12px] text-[var(--color-ink)]">{toolTarget(activity.input, activity.name)}</span>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-[12px] text-[var(--color-ink-faint)]">
            {busy ? <SpinnerIcon className="h-3.5 w-3.5 text-[var(--color-accent)]" /> : <RocketIcon className="h-3.5 w-3.5" />}
            {busy ? `${t("Working")}…` : t("Idle")}
          </div>
        )}
        {client && sessionId && (
          <UsageAttribution client={client} sessionId={sessionId} refreshKey={contextRefreshKey(state)} />
        )}
        {state.usage.input > 0 && (
          <div className="mt-2 text-[11px] text-[var(--color-ink-faint)]">
            {(() => {
              const m = deriveUsageMetrics(state.usage);
              return (
                <>
                  {formatTokens(m.total)} {t("tokens")}
                  {` · ${t("in")} ${formatTokens(m.input)}`}
                  {` · ${t("out")} ${formatTokens(m.output)}`}
                  {m.cache > 0 ? ` · ${t("cache")} ${formatTokens(m.cache)} (${formatCacheRatio(m.cacheRatio)})` : ""}
                  {state.model ? ` · ${state.model}` : ""}
                </>
              );
            })()}
          </div>
        )}
      </Section>

      {client && sessionId && (
        <ContextSection
          client={client}
          sessionId={sessionId}
          // Re-fetch when the transcript, usage, or active model/mode changes —
          // the report reflects the current event log + prompt/tool schemas.
          refreshKey={contextRefreshKey(state)}
        />
      )}

      <Section title={t("Deliverables")} right={files.length > 0 ? String(files.length) : undefined}>
        {files.length === 0 ? (
          <div className="text-[12px] leading-5 text-[var(--color-ink-faint)]">{t("Files the agent creates or edits show up here.")}</div>
        ) : (
          <ul className="-mx-1 space-y-0.5">
            {files.map((f) => (
              <DeliverableItem key={f.path} file={f} onOpen={() => onOpenFile(f.path)} />
            ))}
          </ul>
        )}
      </Section>
    </aside>
  );
}

function DeliverableItem({ file, onOpen }: { file: TouchedFile; onOpen(): void }): React.ReactElement {
  const name = file.path.split("/").pop() ?? file.path;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        title={file.path}
        className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)]"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]">
          <FileIcon className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-[var(--color-ink)]">{name}</span>
          <span className="block truncate font-mono text-[11px] text-[var(--color-ink-faint)]">{file.path}</span>
        </span>
        <span className="shrink-0 text-right font-mono text-[11px]">
          {file.added > 0 && <span className="text-[var(--color-add)]">+{file.added}</span>}
          {file.removed > 0 && <span className="ml-1 text-[var(--color-remove)]">−{file.removed}</span>}
        </span>
      </button>
    </li>
  );
}

function Section({ title, right, children }: { title: string; right?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <section className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-3">
      <div className="mb-2.5 flex items-center">
        <span className="text-[12px] font-semibold text-[var(--color-ink)]">{title}</span>
        {right && <span className="ml-auto text-[11px] text-[var(--color-ink-faint)]">{right}</span>}
      </div>
      {children}
    </section>
  );
}

/** Human labels + accent tints for the semantic context categories. */
const CONTEXT_CATEGORY_LABELS: Record<string, string> = {
  system: "System prompt",
  skills: "Skills",
  tools: "Tool definitions",
  mcp: "MCP tools",
  mcp_deferred: "MCP tools (deferred)",
  native_compaction: "Native compaction",
  conversation: "Conversation",
  lastMessage: "Current message",
  subagent: "Sub-agents",
};

/**
 * Context-window usage with a semantic breakdown (system prompt, skills,
 * tool/MCP schemas, conversation, sub-agents) and each one's share. Fetched
 * from the live session over the protocol; re-fetched when `refreshKey`
 * changes. Fails quietly (the panel just omits itself) so a remote/stub
 * session without the report never breaks the view.
 */
function UsageAttribution({ client, sessionId, refreshKey }: { client: CodepilotClient; sessionId: string; refreshKey: string }): React.ReactElement | null {
  const [report, setReport] = useState<SessionUsageSummary | null>(null);
  const reportSessionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    void refreshKey;
    if (reportSessionRef.current !== sessionId) {
      reportSessionRef.current = sessionId;
      setReport(null);
    }
    let alive = true;
    client
      .sessionUsage(sessionId)
      .then((r) => {
        if (alive) setReport(r);
      })
      .catch(() => {
        if (alive) setReport(null);
      });
    return () => {
      alive = false;
    };
  }, [client, sessionId, refreshKey]);

  if (!report || report.subagentRows.length === 0) return null;
  const money = (value: number | undefined) => (value === undefined ? t("unpriced") : `$${value.toFixed(4)}`);
  // Same semantics as every other token surface: every provider mapping
  // normalizes UsageInfo to exclusive input/cache lanes, so the total is the
  // sum of all lanes via deriveUsageMetrics.
  const tokens = (usage: SessionUsageSummary["direct"]) => `${formatTokens(deriveUsageMetrics(usage).total)} ${t("tokens")}`;

  return (
    <div className="mt-2 border-t border-[var(--color-edge-subtle)] pt-2 text-[11px] text-[var(--color-ink-faint)]">
      <div>
        {t("Session")} {tokens(report)}
        {report.costUSD !== undefined ? ` · ${money(report.costUSD)}` : ""}
      </div>
      <div>
        {t("Direct")} {tokens(report.direct)} · {money(report.direct.costUSD)}
        {" · "}
        {t("Sub-agents")} {tokens(report.subagents)} · {money(report.subagents.costUSD)}
      </div>
      {report.treeBudget && (
        <div>
          {t("Tree budget")} ${report.treeBudget.usd.toFixed(4)} / ${report.treeBudget.budgetUsd.toFixed(2)}
          {report.treeBudget.exceeded ? ` · ${t("exhausted")}` : ""}
        </div>
      )}
      <ul className="mt-1 space-y-0.5">
        {report.subagentRows.slice(0, 4).map((row, i) => (
          <li key={`${row.parentToolCallId ?? row.subagentSessionId ?? i}`} className="truncate">
            {row.teamMember ?? row.agentType ?? row.subagentSessionId ?? t("sub-agent")}
            {row.teamRole ? `/${row.teamRole}` : ""}
            {row.model ? ` · ${row.model}` : ""}
            {` · ${tokens(row.usage)} · ${money(row.usage.costUSD)}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContextSection({ client, sessionId, refreshKey }: { client: CodepilotClient; sessionId: string; refreshKey: string }): React.ReactElement | null {
  const [report, setReport] = useState<Awaited<ReturnType<CodepilotClient["sessionContextReport"]>> | null>(null);
  useEffect(() => {
    // `refreshKey` is a trigger-only dep: changing it (transcript grew / run
    // settled) re-runs the fetch so the report stays current. Read it so the
    // dependency is not flagged as unused.
    void refreshKey;
    let alive = true;
    loadSessionContextReport(client, sessionId, refreshKey)
      .then((r) => {
        if (alive) setReport(r);
      })
      .catch(() => {
        if (alive) setReport(null);
      });
    return () => {
      alive = false;
    };
  }, [client, sessionId, refreshKey]);

  if (!report || !report.byCategory || report.byCategory.length === 0) return null;
  // Deferred MCP schemas are shown separately and excluded from the counted
  // per-turn total so the bars reflect what actually rides each request.
  const cats = report.byCategory.filter((c) => !c.isDeferred);
  const deferredCats = report.byCategory.filter((c) => c.isDeferred);
  const catTotal = cats.reduce((n, c) => n + c.tokens, 0);
  const used = effectiveContextTokens(report);
  const pct = report.window > 0 ? (used / report.window) * 100 : 0;

  return (
    <Section title={t("Context window")} right={`${pct.toFixed(1)}%`}>
      <div className="mb-2">
        <ProgressBar done={used} total={report.window || 1} />
        <div className="mt-1 text-[11px] text-[var(--color-ink-faint)]">
          {formatTokens(used)} / {formatTokens(report.window)} {t("tokens")}
          {report.autoCompactEnabled ? ` · ${t("auto-compact at")} ${(report.triggerFraction * 100).toFixed(0)}%` : ""}
        </div>
        {report.nativeCompaction ? (
          <div className="mt-1 text-[11px] text-[var(--color-ink-dim)]">
            {t("Native compaction active · covers {n} messages").replace("{n}", String(report.nativeCompaction.coversMessages))}
          </div>
        ) : null}
      </div>
      <div className="space-y-1.5">
        {cats.map((c) => {
          const share = catTotal > 0 ? (c.tokens / catTotal) * 100 : 0;
          return (
            <div key={c.category}>
              <div className="flex items-center justify-between text-[11px] text-[var(--color-ink-dim)]">
                <span>{t(CONTEXT_CATEGORY_LABELS[c.category] ?? c.category)}</span>
                <span className="tabular-nums text-[var(--color-ink-faint)]">
                  {share.toFixed(1)}% · {formatTokens(c.tokens)}
                </span>
              </div>
              <ProgressBar done={c.tokens} total={catTotal || 1} color={contextCategoryColor(c.category)} />
            </div>
          );
        })}
      </div>
      {deferredCats.length > 0 && (
        <div className="mt-2 border-t border-[var(--color-edge-subtle)] pt-2">
          {deferredCats.map((c) => (
            <div key={c.category} className="flex items-center justify-between text-[11px] text-[var(--color-ink-faint)]">
              <span>{t(CONTEXT_CATEGORY_LABELS[c.category] ?? c.category)}</span>
              <span className="tabular-nums">
                {formatTokens(c.tokens)} · {t("on demand, not counted")}
              </span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}
