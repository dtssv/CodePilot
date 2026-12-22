import { useEffect, useMemo, useRef, useState } from "react";

import type { Event, PlanStep, UsageInfo } from "@codepilot/core";
import type { Row, ToolRow } from "../state/rows.js";
import {
  assistantTtftMs,
  deriveUsageMetrics,
  formatCacheRatio,
  toolTarget,
  toolVerb,
  touchedFiles,
  type TouchedFile,
} from "../state/selectors.js";
import { t } from "../i18n.js";
import { attemptSummaryBits } from "../state/attemptBits.js";
import { formatToolResultForDisplay } from "../state/toolResultDisplay.js";
import { formatInput } from "./transcript/Steps.js";
import { FileIcon, ListIcon, XIcon } from "./Icons.js";

/**
 * Session execution trajectory: one chronological step per transcript row
 * (user → assistant → tools → …), not a collapsed “all replies in one blob”.
 */
export function TrajectoryPanel({
  rows,
  sessionId,
  usage,
  onClose,
  onOpenPath,
}: {
  rows: Row[];
  sessionId: string;
  usage: UsageInfo;
  onClose(): void;
  onOpenPath?(path: string): void;
}): React.ReactElement {
  const steps = useMemo(() => buildSteps(rows), [rows]);
  const deliverables = useMemo(() => touchedFiles(rows), [rows]);
  const scroller = useRef<HTMLDivElement>(null);
  const prevLen = useRef(0);
  // Two independent views in one panel: the chronological request trajectory
  // and the changed-files list. They are tabs (not stacked) so a long list of
  // deliverables never crowds out the steps — the previous layout stacked a
  // fixed-height Deliverables block above the steps, which hid the trajectory
  // whenever files were touched.
  const [tab, setTab] = useState<"steps" | "files">("steps");

  // Follow the live end of the trajectory when new steps arrive (steps tab only).
  useEffect(() => {
    if (tab === "steps" && steps.length > prevLen.current) {
      const el = scroller.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    prevLen.current = steps.length;
  }, [steps.length, tab]);

  return (
    <aside className="flex w-[22rem] shrink-0 flex-col border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3">
        <ListIcon className="h-4 w-4 text-[var(--color-accent)]" />
        <span className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Trajectory")}</span>
        <span className="ml-1 truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">
          {sessionId.slice(0, 8)}
        </span>
        <button type="button" className="cp-icon-btn ml-auto" title={t("Close")} onClick={onClose}>
          <XIcon className="h-4 w-4" />
        </button>
      </div>

      <div className="shrink-0 border-b border-[var(--color-edge-subtle)] px-3 py-2">
        <div className="cp-eyebrow mb-1">{t("Session totals")}</div>
        <TokenGrid usage={usage} />
      </div>

      {/* Tabs: request trajectory ↔ changed files. */}
      <div className="flex shrink-0 border-b border-[var(--color-edge-subtle)] text-[12px]">
        <TabButton
          active={tab === "steps"}
          onClick={() => setTab("steps")}
          label={t("Trajectory")}
          count={steps.length}
        />
        <TabButton
          active={tab === "files"}
          onClick={() => setTab("files")}
          label={t("Changed files")}
          count={deliverables.length}
        />
      </div>

      {tab === "files" ? (
        <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
          {deliverables.length === 0 ? (
            <div className="text-[12px] leading-5 text-[var(--color-ink-faint)]">
              {t("No files changed yet this session.")}
            </div>
          ) : (
            <ul className="-mx-1 space-y-0.5">
              {deliverables.map((f) => (
                <DeliverableRow key={f.path} file={f} onOpen={onOpenPath ? () => onOpenPath(f.path) : undefined} />
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div ref={scroller} className="min-h-0 flex-1 overflow-auto px-3 py-3">
          {steps.length === 0 ? (
            <div className="text-[12px] leading-5 text-[var(--color-ink-faint)]">
              {t("No steps yet — send a message to start this session’s trajectory.")}
            </div>
          ) : (
            <ol className="space-y-2">
              {steps.map((step, i) => (
                <li key={step.id}>
                  <StepCard step={step} index={i + 1} />
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </aside>
  );
}

/** One tab header with a live count badge. */
function TabButton({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick(): void;
  label: string;
  count: number;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex flex-1 items-center justify-center gap-1.5 px-2 py-2 font-medium transition-colors ${
        active
          ? "border-b-2 border-[var(--color-accent)] text-[var(--color-ink)]"
          : "border-b-2 border-transparent text-[var(--color-ink-faint)] hover:text-[var(--color-ink-dim)]"
      }`}
    >
      <span>{label}</span>
      <span className="font-mono text-[10.5px] text-[var(--color-ink-faint)]">{count}</span>
    </button>
  );
}

/** One deliverable file row (created/edited this session), with +/- line counts. */
function DeliverableRow({ file, onOpen }: { file: TouchedFile; onOpen?(): void }): React.ReactElement {
  const name = file.path.split("/").pop() ?? file.path;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        disabled={!onOpen}
        title={file.path}
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)] disabled:cursor-default disabled:hover:bg-transparent"
      >
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--color-accent-dim)] text-[var(--color-accent)]">
          <FileIcon className="h-3 w-3" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] text-[var(--color-ink)]">{name}</span>
          <span className="block truncate font-mono text-[10px] text-[var(--color-ink-faint)]">{file.path}</span>
        </span>
        <span className="shrink-0 text-right font-mono text-[10px]">
          {file.added > 0 && <span className="text-[var(--color-add)]">+{file.added}</span>}
          {file.removed > 0 && <span className="ml-1 text-[var(--color-remove)]">−{file.removed}</span>}
        </span>
      </button>
    </li>
  );
}

type Step =
  | { kind: "user"; id: string; at: number; text: string }
  | {
      kind: "assistant";
      id: string;
      at: number;
      text: string;
      model?: string;
      streaming?: boolean;
      /** Measured from THIS request's stream start, not the turn's prompt. */
      ttftMs?: number;
    }
  | { kind: "tool"; id: string; at: number; tool: ToolRow }
  | { kind: "usage"; id: string; at: number; usage: UsageInfo }
  | { kind: "error"; id: string; at: number; message: string; recoverable: boolean }
  | { kind: "plan"; id: string; at: number; steps: PlanStep[] }
  | { kind: "compaction"; id: string; at: number; summary: string }
  | { kind: "mode"; id: string; at: number; mode: string }
  | { kind: "system_notice"; id: string; at: number; noticeKind: string; text: string }
  | { kind: "retry"; id: string; at: number; attempt: number; maxAttempts: number; reason: string }
  | { kind: "attempt"; id: string; at: number; attempt: Extract<Event, { type: "attempt" }> }
  | { kind: "team"; id: string; at: number; from: string; to: string; text: string };

function buildSteps(rows: Row[]): Step[] {
  const steps: Step[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === "message" && row.msg.role === "user") {
      steps.push({
        kind: "user",
        id: `user-${row.msg.id}`,
        at: row.at,
        text: row.msg.steer ? `[inject] ${row.msg.text}` : row.msg.text,
      });
    } else if (row.kind === "message" && row.msg.role === "assistant") {
      steps.push({
        kind: "assistant",
        id: `asst-${row.msg.id}-${i}`,
        at: row.at,
        text: row.msg.text,
        model: row.msg.model,
        streaming: row.msg.streaming,
        ttftMs: assistantTtftMs(row.msg),
      });
    } else if (row.kind === "tool") {
      steps.push({
        kind: "tool",
        id: `tool-${row.tool.id}`,
        at: row.at,
        tool: row.tool,
      });
    } else if (row.kind === "usage") {
      steps.push({
        kind: "usage",
        id: `usage-${row.at}-${i}`,
        at: row.at,
        usage: row.usage,
      });
    } else if (row.kind === "error") {
      steps.push({
        kind: "error",
        id: `err-${row.at}-${i}`,
        at: row.at,
        message: row.message,
        recoverable: row.recoverable,
      });
    } else if (row.kind === "plan") {
      steps.push({
        kind: "plan",
        id: `plan-${row.at}-${i}`,
        at: row.at,
        steps: row.steps,
      });
    } else if (row.kind === "compaction") {
      steps.push({
        kind: "compaction",
        id: `compact-${row.at}-${i}`,
        at: row.at,
        summary: row.summary,
      });
    } else if (row.kind === "mode") {
      steps.push({
        kind: "mode",
        id: `mode-${row.at}-${i}`,
        at: row.at,
        mode: row.mode,
      });
    } else if (row.kind === "system_notice") {
      steps.push({
        kind: "system_notice",
        id: `notice-${row.id}`,
        at: row.at,
        noticeKind: row.noticeKind,
        text: row.text,
      });
    } else if (row.kind === "attempt") {
      steps.push({
        kind: "attempt",
        id: `attempt-${row.at}-${i}`,
        at: row.at,
        attempt: row.attempt,
      });
    } else if (row.kind === "retry") {
      steps.push({
        kind: "retry",
        id: `retry-${row.at}-${i}`,
        at: row.at,
        attempt: row.retry.attempt,
        maxAttempts: row.retry.maxAttempts,
        reason: row.retry.reason,
      });
    } else if (row.kind === "team") {
      steps.push({
        kind: "team",
        id: `team-${row.at}-${i}`,
        at: row.at,
        from: row.team.from,
        to: row.team.to,
        text: row.team.text,
      });
    }
  }
  return steps;
}

function StepCard({ step, index }: { step: Step; index: number }): React.ReactElement {
  switch (step.kind) {
    case "user":
      return (
        <Block
          index={index}
          label={t("Request")}
          tone="info"
          right={formatClock(step.at)}
        >
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-[var(--color-ink)]">
            {step.text || "(empty)"}
          </pre>
        </Block>
      );
    case "assistant": {
      const ttft = step.ttftMs;
      return (
        <Block
          index={index}
          label={t("Response")}
          tone={step.streaming ? "running" : "ok"}
          right={[formatClock(step.at), ttft !== undefined ? `TTFT ${formatMs(ttft)}` : ""]
            .filter(Boolean)
            .join(" · ")}
        >
          {step.model && (
            <div className="mb-1 font-mono text-[10.5px] text-[var(--color-ink-faint)]">{step.model}</div>
          )}
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-[var(--color-ink)]">
            {step.text || (step.streaming ? "…" : "(empty)")}
          </pre>
        </Block>
      );
    }
    case "tool":
      return <ToolStep index={index} tool={step.tool} at={step.at} />;
    case "usage":
      return (
        <Block index={index} label={t("Metrics")} tone="info" right={formatClock(step.at)}>
          <TokenGrid usage={step.usage} />
        </Block>
      );
    case "error":
      return (
        <Block
          index={index}
          label={step.recoverable ? t("Error (recoverable)") : t("Error")}
          tone="error"
          right={formatClock(step.at)}
        >
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-[var(--color-ink)]">
            {step.message}
          </pre>
        </Block>
      );
    case "system_notice":
      return (
        <Block index={index} label={step.noticeKind === "background_subagent_completion" ? t("Background sub-agent") : t("System notice")} tone="info" right={formatClock(step.at)}>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-[var(--color-ink)]">
            {step.text}
          </pre>
        </Block>
      );
    case "plan":
      return (
        <Block index={index} label={t("Updated plan")} tone="info" right={formatClock(step.at)}>
          <ul className="space-y-0.5 font-mono text-[11px] text-[var(--color-ink)]">
            {step.steps.map((s) => (
              <li key={s.id}>
                <span className="text-[var(--color-ink-faint)]">[{s.status}]</span> {s.title}
              </li>
            ))}
          </ul>
        </Block>
      );
    case "compaction":
      return (
        <Block index={index} label={t("Compaction")} tone="info" right={formatClock(step.at)}>
          <pre className="max-h-28 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-[var(--color-ink-dim)]">
            {step.summary}
          </pre>
        </Block>
      );
    case "mode":
      return (
        <Block index={index} label={t("Mode")} tone="info" right={formatClock(step.at)}>
          <span className="font-mono text-[11px] text-[var(--color-ink)]">{step.mode}</span>
        </Block>
      );
    case "attempt": {
      return (
        <Block index={index} label={t("Provider attempt")} tone="info" right={formatClock(step.at)}>
          <span className="text-[11px] text-[var(--color-ink-dim)]">{attemptSummaryBits(step.attempt).join(" · ")}</span>
        </Block>
      );
    }
    case "retry": {
      const showReason =
        step.reason.trim() !== "" &&
        !/\b429\b|rate.?limit|too many requests|overloaded|\b529\b|tokens?\s*limit|访问限制|tpm/i.test(
          step.reason,
        );
      return (
        <Block
          index={index}
          label={`${t("Retry")} ${step.attempt}/${step.maxAttempts}`}
          tone="running"
          right={formatClock(step.at)}
        >
          {showReason ? (
            <pre className="whitespace-pre-wrap font-mono text-[11px] text-[var(--color-ink-dim)]">
              {step.reason}
            </pre>
          ) : (
            <span className="text-[11px] text-[var(--color-ink-dim)]">{t("Connection hiccup, retrying")}</span>
          )}
        </Block>
      );
    }
    case "team":
      return (
        <Block
          index={index}
          label={`${step.from} → ${step.to}`}
          tone="info"
          right={formatClock(step.at)}
        >
          <pre className="max-h-28 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-[var(--color-ink)]">
            {step.text}
          </pre>
        </Block>
      );
  }
}

function ToolStep({ index, tool, at }: { index: number; tool: ToolRow; at: number }): React.ReactElement {
  const [showResult, setShowResult] = useState(false);
  const target = toolTarget(tool.input, tool.name);
  const dur =
    tool.startedAt && tool.finishedAt ? tool.finishedAt - tool.startedAt : undefined;
  const display = formatToolResultForDisplay(tool.result, {
    status: tool.status,
    translate: t,
    toolName: tool.name,
  });
  const interrupted = display.kind === "interrupted";
  const tone = interrupted
    ? "info"
    : tool.status === "error"
      ? "error"
      : tool.status === "running" || tool.status === "streaming"
        ? "running"
        : "ok";
  // Errors / interrupts always show their message; success stays behind a toggle.
  const resultOpen = tool.status === "error" || showResult;
  // formatInput appends timeout/cwd/path meta when present — prefer it over a bare target.
  const inputView = tool.input !== undefined ? formatInput(tool.input) : undefined;
  const streamingPath = tool.status === "streaming" ? tool.inputStream?.path : undefined;
  const primary = inputView || target || streamingPath || "—";
  const showingFormatted = Boolean(inputView);

  return (
    <Block
      index={index}
      label={t(toolVerb(tool.name, tool.input))}
      tone={tone}
      right={[
        formatClock(tool.startedAt ?? at),
        dur !== undefined ? formatMs(dur) : tool.status === "running" ? "…" : "",
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      <div className="font-mono text-[11px] text-[var(--color-ink)] whitespace-pre-wrap">{primary}</div>
      {tool.input !== undefined && !showingFormatted && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[10.5px] text-[var(--color-ink-faint)]">
            {t("Input")}
          </summary>
          <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10.5px] text-[var(--color-ink-dim)]">
            {formatInput(tool.input)}
          </pre>
        </details>
      )}
      {tool.status === "streaming" && tool.inputStream && (
        // Pre-seal generation: the input is still arriving and nothing has
        // executed. The growing content is the progress — char/line counts
        // plus the tail of the largest string member.
        <div className="mt-1">
          <div className="text-[10.5px] text-[var(--color-ink-faint)]">
            {t("generating input")}
            {" — "}
            {(tool.inputStream.content?.chars ?? tool.inputStream.bytes).toLocaleString()}
            {" chars"}
            {tool.inputStream.content ? ` · ${tool.inputStream.content.lines} lines` : ""}
          </div>
          {tool.inputStream.content && tool.inputStream.content.tail.trim().length > 0 && (
            <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--color-bg)] p-1.5 font-mono text-[10.5px] text-[var(--color-ink-dim)]">
              {tool.inputStream.content.tail}
            </pre>
          )}
        </div>
      )}
      {tool.status === "running" && tool.liveOutput && tool.liveOutput.tail.trim().length > 0 && (
        // Live output streamed from the running foreground bash call —
        // newest-last tail slice, replaced wholesale per emission. The
        // authoritative result supersedes it on completion.
        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--color-bg)] p-1.5 font-mono text-[10.5px] text-[var(--color-ink-dim)]">
          {(tool.liveOutput.truncated ? "(output truncated — showing end)\n" : "") +
            tool.liveOutput.tail.replace(/\n+$/, "").split("\n").slice(-12).join("\n")}
        </pre>
      )}
      {tool.result !== undefined && (
        <div className="mt-1">
          {tool.status !== "error" && (
            <button
              type="button"
              className="text-[10.5px] text-[var(--color-accent)] hover:underline"
              onClick={() => setShowResult((v) => !v)}
            >
              {showResult ? t("Hide result") : t("Show result")}
              {` (${tool.result.length} chars)`}
            </button>
          )}
          {tool.status === "error" && (
            <div
              className={`mb-0.5 text-[10px] font-semibold tracking-wide uppercase ${
                interrupted ? "text-[var(--color-ink-dim)]" : "text-[var(--color-remove)]"
              }`}
            >
              {t(display.labelKey)}
            </div>
          )}
          {resultOpen && (
            <pre
              className={`mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md p-1.5 font-mono text-[10.5px] ${
                interrupted
                  ? "bg-[var(--color-bg)] text-[var(--color-ink-dim)]"
                  : tool.status === "error"
                    ? "bg-[var(--color-remove-dim)] text-[var(--color-remove)]"
                    : "bg-[var(--color-bg)] text-[var(--color-ink-dim)]"
              }`}
            >
              {display.text}
            </pre>
          )}
        </div>
      )}
    </Block>
  );
}

function Block({
  index,
  label,
  tone,
  right,
  children,
}: {
  index: number;
  label: string;
  tone: "ok" | "error" | "running" | "info";
  right?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const dot =
    tone === "error"
      ? "bg-[var(--color-remove)]"
      : tone === "running"
        ? "bg-[var(--color-accent)]"
        : tone === "ok"
          ? "bg-[var(--color-add)]"
          : "bg-[var(--color-ink-faint)]";
  return (
    <div className="rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-bg)] px-2 py-1.5">
      <div className="mb-1 flex items-center gap-1.5">
        <span className="w-5 shrink-0 text-right font-mono text-[10px] text-[var(--color-ink-faint)]">
          {index}
        </span>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
        <span className="text-[11px] font-medium text-[var(--color-ink-dim)]">{label}</span>
        {right && (
          <span className="ml-auto font-mono text-[10.5px] text-[var(--color-ink-faint)]">{right}</span>
        )}
      </div>
      {children}
    </div>
  );
}

function TokenGrid({ usage }: { usage: UsageInfo }): React.ReactElement {
  const m = deriveUsageMetrics(usage);
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-[var(--color-ink-dim)]">
      <span>{t("Total tokens")}</span>
      <span className="text-right text-[var(--color-ink)]">{m.total.toLocaleString()}</span>
      <span>{t("Input tokens")}</span>
      <span className="text-right text-[var(--color-ink)]">{m.input.toLocaleString()}</span>
      <span>{t("Output tokens")}</span>
      <span className="text-right text-[var(--color-ink)]">{m.output.toLocaleString()}</span>
      <span>{t("Cache")}</span>
      <span className="text-right text-[var(--color-ink)]">{m.cache.toLocaleString()}</span>
      <span>{t("Cache ratio")}</span>
      <span className="text-right text-[var(--color-ink)]">{formatCacheRatio(m.cacheRatio)}</span>
      {(usage.cacheWrite ?? 0) > 0 && (
        <>
          <span>{t("Cache write")}</span>
          <span className="text-right text-[var(--color-ink)]">
            {(usage.cacheWrite ?? 0).toLocaleString()}
          </span>
        </>
      )}
      {usage.costUSD !== undefined && (
        <>
          <span>{t("Cost")}</span>
          <span className="text-right text-[var(--color-ink)]">${usage.costUSD.toFixed(4)}</span>
        </>
      )}
    </div>
  );
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = ((ms % 60_000) / 1000).toFixed(0);
  return `${m}m ${s}s`;
}
