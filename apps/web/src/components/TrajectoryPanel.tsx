// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { useEffect, useMemo, useRef, useState } from "react";

import type { Event, PlanStep, UsageInfo } from "@codepilot/core";
import { attemptRowCopy, formatCopy } from "@codepilot/ui-kit";
import type { Row, ToolRow } from "../state/rows.js";
import type { FileChange } from "../state/diff.js";
import { assistantTtftMs, deriveUsageMetrics, formatCacheRatio, toolTarget, toolVerb, sessionTouchedFiles, type TouchedFile } from "../state/selectors.js";
import { fileChangeForPath } from "../state/fileDiffs.js";
import { t } from "../i18n.js";
import { formatToolResultForDisplay } from "../state/toolResultDisplay.js";
import { formatInput } from "./transcript/Steps.js";
import { DiffBlock } from "./DiffBlock.js";
import { ChevronIcon, ExternalIcon, FileIcon, ListIcon, XIcon } from "./Icons.js";

/**
 * Session execution trajectory: one chronological step per transcript row
 * (user → assistant → tools → …), not a collapsed “all replies in one blob”.
 */
export function TrajectoryPanel({
  rows,
  sessionId,
  cwd,
  usage,
  onClose,
  onOpenPath,
  filesTouched,
}: {
  rows: Row[];
  sessionId: string;
  cwd?: string | undefined;
  usage: UsageInfo;
  onClose(): void;
  onOpenPath?(path: string): void;
  /** Authoritative whole-session ledger from the server (restart-proof);
   * absent falls back to the rows-derived projection. */
  filesTouched?: import("@codepilot/filechange/touchedFiles.js").TouchedFile[];
}): React.ReactElement {
  const steps = useMemo(() => buildSteps(rows), [rows]);
  const deliverables = useMemo(() => sessionTouchedFiles(filesTouched, rows, cwd), [filesTouched, rows, cwd]);
  const scroller = useRef<HTMLDivElement>(null);
  const prevTail = useRef("");
  // Two independent views in one panel: the chronological request trajectory
  // and the changed-files list. They are tabs (not stacked) so a long list of
  // deliverables never crowds out the steps — the previous layout stacked a
  // fixed-height Deliverables block above the steps, which hid the trajectory
  // whenever files were touched.
  const [tab, setTab] = useState<"steps" | "files">("steps");
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const expandedChange = useMemo(() => (expandedFile ? fileChangeForPath(rows, expandedFile, cwd) : null), [rows, expandedFile, cwd]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the expanded file when the active session changes
  useEffect(() => {
    setExpandedFile(null);
  }, [sessionId]);

  // Follow the live end of the trajectory when new steps arrive (steps tab
  // only). Key includes the session id so a session switch starts at the
  // live tail, while a history prepend above keeps the same tail key and
  // leaves the user's scroll position alone.
  useEffect(() => {
    const tailKey = steps.length > 0 ? `${sessionId}:${steps[steps.length - 1]!.id}` : "";
    if (tab === "steps" && steps.length > 0 && tailKey !== prevTail.current) {
      const el = scroller.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    prevTail.current = tailKey;
  }, [sessionId, steps, tab]);

  return (
    <aside className="flex w-[22rem] min-w-0 shrink-0 flex-col overflow-hidden border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
      <div className="flex h-12 min-w-0 shrink-0 items-center gap-2 overflow-hidden border-b border-[var(--color-edge-subtle)] px-3">
        <ListIcon className="h-4 w-4 shrink-0 text-[var(--color-ink-dim)]" />
        <span className="shrink-0 text-[13px] font-semibold text-[var(--color-ink)]">{t("Trajectory")}</span>
        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--color-ink-faint)]">{sessionId.slice(0, 8)}</span>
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
        <TabButton active={tab === "steps"} onClick={() => setTab("steps")} label={t("Trajectory")} count={steps.length} />
        <TabButton active={tab === "files"} onClick={() => setTab("files")} label={t("Changed files")} count={deliverables.length} />
      </div>

      {tab === "files" ? (
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-3">
          {deliverables.length === 0 ? (
            <div className="text-[12px] leading-5 text-[var(--color-ink-faint)]">{t("No files changed yet this session.")}</div>
          ) : (
            <ul className="-mx-1 space-y-0.5">
              {deliverables.map((f) => (
                <DeliverableRow
                  key={f.path}
                  file={f}
                  expanded={expandedFile === f.path}
                  change={expandedFile === f.path ? expandedChange : null}
                  onToggle={() => setExpandedFile((current) => (current === f.path ? null : f.path))}
                  onOpen={onOpenPath ? () => onOpenPath(f.path) : undefined}
                  onOpenPath={onOpenPath}
                />
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div ref={scroller} className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-1">
          {steps.length === 0 ? (
            <div className="py-2 text-[12px] leading-5 text-[var(--color-ink-faint)]">
              {t("No steps yet — send a message to start this session’s trajectory.")}
            </div>
          ) : (
            <ol>
              {steps.map((step, i) => (
                <li key={`${sessionId}:${step.id}`} className="min-w-0">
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
function TabButton({ active, onClick, label, count }: { active: boolean; onClick(): void; label: string; count: number }): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex flex-1 items-center justify-center gap-1.5 px-2 py-2 font-medium transition-colors ${
        active
          ? "border-b-2 border-[var(--color-ink)] text-[var(--color-ink)]"
          : "border-b-2 border-transparent text-[var(--color-ink-faint)] hover:text-[var(--color-ink-dim)]"
      }`}
    >
      <span>{label}</span>
      <span className="font-mono text-[11px] text-[var(--color-ink-faint)]">{count}</span>
    </button>
  );
}

/** One deliverable file row (created/edited this session), with +/- line counts and an expandable diff. */
function DeliverableRow({
  file,
  expanded,
  change,
  onToggle,
  onOpen,
  onOpenPath,
}: {
  file: TouchedFile;
  expanded: boolean;
  change: FileChange | null;
  onToggle(): void;
  onOpen?(): void;
  onOpenPath?(path: string): void;
}): React.ReactElement {
  const name = file.path.split("/").pop() ?? file.path;
  return (
    <li>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? t("Hide diff") : t("Show diff")}: ${file.path}`}
          title={`${expanded ? t("Hide diff") : t("Show diff")} · ${file.path}`}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)]"
        >
          <ChevronIcon open={expanded} className="h-3 w-3 shrink-0 text-[var(--color-ink-faint)]" />
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]">
            <FileIcon className="h-3 w-3" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12px] text-[var(--color-ink)]">{name}</span>
            <span className="block truncate font-mono text-[11px] text-[var(--color-ink-faint)]">{file.path}</span>
          </span>
          <span className="shrink-0 text-right font-mono text-[11px]">
            {file.added > 0 && <span className="text-[var(--color-add)]">+{file.added}</span>}
            {file.removed > 0 && <span className="ml-1 text-[var(--color-remove)]">−{file.removed}</span>}
          </span>
        </button>
        {onOpen && (
          <button
            type="button"
            onClick={onOpen}
            title={t("Open in editor")}
            aria-label={`${t("Open in editor")}: ${file.path}`}
            className="cp-icon-btn shrink-0"
          >
            <ExternalIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {expanded && (
        <div className="ml-4 mt-1 min-w-0">
          {change && change.hunks.length > 0 ? (
            <DiffBlock change={change} onOpenPath={onOpenPath} />
          ) : (
            <div className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 text-[11px] leading-5 text-[var(--color-ink-faint)]">
              {t("Diff details are not available for this file.")}
            </div>
          )}
        </div>
      )}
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
  | {
      kind: "error";
      id: string;
      at: number;
      message: string;
      recoverable: boolean;
    }
  | { kind: "plan"; id: string; at: number; steps: PlanStep[] }
  | { kind: "compaction"; id: string; at: number; summary: string }
  | { kind: "mode"; id: string; at: number; mode: string }
  | {
      kind: "system_notice";
      id: string;
      at: number;
      noticeKind: string;
      text: string;
    }
  | {
      kind: "retry";
      id: string;
      at: number;
      attempt: number;
      maxAttempts: number;
      reason: string;
    }
  | {
      kind: "attempt";
      id: string;
      at: number;
      attempt: Extract<Event, { type: "attempt" }>;
    }
  | {
      kind: "team";
      id: string;
      at: number;
      from: string;
      to: string;
      text: string;
    };

function buildSteps(rows: Row[]): Step[] {
  const steps: Step[] = [];

  for (const row of rows) {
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
        id: `asst-${row.msg.id}`,
        at: row.at,
        text: row.msg.text,
        model: row.msg.model,
        streaming: row.msg.streaming,
        ttftMs: assistantTtftMs(row.msg),
      });
    } else if (row.kind === "tool") {
      steps.push({
        kind: "tool",
        id: `tool-${row.tool.id}-${row.at}`,
        at: row.at,
        tool: row.tool,
      });
    } else if (row.kind === "usage") {
      steps.push({
        kind: "usage",
        id: `usage-${row.at}-${row.usage.input}-${row.usage.output}`,
        at: row.at,
        usage: row.usage,
      });
    } else if (row.kind === "error") {
      steps.push({
        kind: "error",
        id: `err-${row.at}-${row.message.length}`,
        at: row.at,
        message: row.message,
        recoverable: row.recoverable,
      });
    } else if (row.kind === "plan") {
      steps.push({
        kind: "plan",
        id: `plan-${row.at}`,
        at: row.at,
        steps: row.steps,
      });
    } else if (row.kind === "compaction") {
      steps.push({
        kind: "compaction",
        id: `compact-${row.at}-${row.summary.length}`,
        at: row.at,
        summary: row.summary,
      });
    } else if (row.kind === "mode") {
      steps.push({
        kind: "mode",
        id: `mode-${row.at}-${row.mode}`,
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
        id: `attempt-${row.at}`,
        at: row.at,
        attempt: row.attempt,
      });
    } else if (row.kind === "retry") {
      steps.push({
        kind: "retry",
        id: `retry-${row.at}-${row.retry.attempt}`,
        at: row.at,
        attempt: row.retry.attempt,
        maxAttempts: row.retry.maxAttempts,
        reason: row.retry.reason,
      });
    } else if (row.kind === "team") {
      steps.push({
        kind: "team",
        id: `team-${row.at}-${row.team.from}-${row.team.to}`,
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
        <Block index={index} label={t("Request")} tone="info" right={formatClock(step.at)}>
          <ClipText text={step.text || "(empty)"} />
        </Block>
      );
    case "assistant": {
      const ttft = step.ttftMs;
      return (
        <Block
          index={index}
          label={t("Response")}
          tone={step.streaming ? "running" : "ok"}
          right={[formatClock(step.at), ttft !== undefined ? `TTFT ${formatMs(ttft)}` : ""].filter(Boolean).join(" · ")}
        >
          {step.model && <div className="mb-1 font-mono text-[11px] text-[var(--color-ink-faint)]">{step.model}</div>}
          <ClipText text={step.text || (step.streaming ? "…" : "(empty)")} />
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
        <Block index={index} label={step.recoverable ? t("Error (recoverable)") : t("Error")} tone="error" right={formatClock(step.at)}>
          <ClipText text={step.message} />
        </Block>
      );
    case "system_notice":
      return (
        <Block
          index={index}
          label={step.noticeKind === "background_subagent_completion" ? t("Background sub-agent") : t("System notice")}
          tone="info"
          right={formatClock(step.at)}
        >
          <ClipText text={step.text} />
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
          <ClipText text={step.summary} tone="dim" />
        </Block>
      );
    case "mode":
      return (
        <Block index={index} label={t("Mode")} tone="info" right={formatClock(step.at)}>
          <span className="font-mono text-[11px] text-[var(--color-ink)]">{step.mode}</span>
        </Block>
      );
    case "attempt": {
      const copy = attemptRowCopy(step.attempt);
      return (
        <Block index={index} label={t("Provider attempt")} tone="info" right={formatClock(step.at)}>
          <span className="text-[11px] text-[var(--color-ink-dim)]">{formatCopy(t(copy.template), copy.params)}</span>
        </Block>
      );
    }
    case "retry": {
      const showReason =
        step.reason.trim() !== "" && !/\b429\b|rate.?limit|too many requests|overloaded|\b529\b|tokens?\s*limit|访问限制|tpm/i.test(step.reason);
      return (
        <Block index={index} label={`${t("Retry")} ${step.attempt}/${step.maxAttempts}`} tone="running" right={formatClock(step.at)}>
          {showReason ? (
            <ClipText text={step.reason} tone="dim" />
          ) : (
            <span className="text-[11px] text-[var(--color-ink-dim)]">{t("Connection hiccup, retrying")}</span>
          )}
        </Block>
      );
    }
    case "team":
      return (
        <Block index={index} label={`${step.from} → ${step.to}`} tone="info" right={formatClock(step.at)}>
          <ClipText text={step.text} />
        </Block>
      );
  }
}

function ToolStep({ index, tool, at }: { index: number; tool: ToolRow; at: number }): React.ReactElement {
  const [showResult, setShowResult] = useState(false);
  const target = toolTarget(tool.input, tool.name);
  const dur = tool.startedAt && tool.finishedAt ? tool.finishedAt - tool.startedAt : undefined;
  const display = formatToolResultForDisplay(tool.result, {
    status: tool.status,
    translate: t,
    toolName: tool.name,
  });
  const interrupted = display.kind === "interrupted";
  const tone = interrupted ? "info" : tool.status === "error" ? "error" : tool.status === "running" || tool.status === "streaming" ? "running" : "ok";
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
      right={[formatClock(tool.startedAt ?? at), dur !== undefined ? formatMs(dur) : tool.status === "running" ? "…" : ""].filter(Boolean).join(" · ")}
    >
      <ClipText text={primary} />
      {tool.input !== undefined && !showingFormatted && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-[var(--color-ink-faint)]">{t("Input")}</summary>
          <ClipText text={formatInput(tool.input)} tone="dim" />
        </details>
      )}
      {tool.status === "streaming" && tool.inputStream && (
        // Pre-seal generation: the input is still arriving and nothing has
        // executed. The growing content is the progress — char/line counts
        // plus the tail of the largest string member.
        <div className="mt-1">
          <div className="text-[11px] text-[var(--color-ink-faint)]">
            {tool.inputStream.content
              ? t("writing — {lines} lines so far").replace("{lines}", String(tool.inputStream.content.lines))
              : t("writing — {chars} chars so far").replace("{chars}", tool.inputStream.bytes.toLocaleString())}
          </div>
          {tool.inputStream.content && tool.inputStream.content.tail.trim().length > 0 && <ClipText text={tool.inputStream.content.tail} tone="dim" />}
        </div>
      )}
      {tool.status === "running" && tool.liveOutput && tool.liveOutput.tail.trim().length > 0 && (
        // Live output streamed from the running foreground bash call —
        // newest-last tail slice, replaced wholesale per emission. The
        // authoritative result supersedes it on completion.
        <ClipText
          text={
            (tool.liveOutput.truncated ? "(output truncated — showing end)\n" : "") + tool.liveOutput.tail.replace(/\n+$/, "").split("\n").slice(-12).join("\n")
          }
          tone="dim"
        />
      )}
      {tool.result !== undefined && (
        <div className="mt-1">
          {tool.status !== "error" && (
            <button type="button" className="text-[11px] text-[var(--color-ink-dim)] hover:underline" onClick={() => setShowResult((v) => !v)}>
              {showResult ? t("Hide result") : t("Show result")}
              {` (${tool.result.length} chars)`}
            </button>
          )}
          {tool.status === "error" && (
            <div
              className={`mb-0.5 text-[11px] font-semibold tracking-wide uppercase ${
                interrupted ? "text-[var(--color-ink-dim)]" : "text-[var(--color-remove)]"
              }`}
            >
              {t(display.labelKey)}
            </div>
          )}
          {resultOpen && <ClipText text={display.text} tone={tool.status === "error" && !interrupted ? "error" : "dim"} />}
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
    <div className="min-w-0 overflow-hidden border-b border-[var(--color-edge-subtle)] py-2">
      <div className="mb-1 flex min-w-0 items-center gap-1.5">
        <span className="w-5 shrink-0 text-right font-mono text-[11px] text-[var(--color-ink-faint)]">{index}</span>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
        <span className="min-w-0 truncate text-[11px] font-medium text-[var(--color-ink-dim)]">{label}</span>
        {right && <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--color-ink-faint)]">{right}</span>}
      </div>
      <div className="min-w-0 pl-6">{children}</div>
    </div>
  );
}

/** Keep long commands and paths inside the panel. Collapsed rows show the
 * opening lines; Expand reveals the rest inside the same clipped column. */
function ClipText({ text, tone = "ink" }: { text: string; tone?: "ink" | "dim" | "error" }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const long = text.length > 220 || text.split("\n").length > 4;
  const color = tone === "error" ? "text-[var(--color-remove)]" : tone === "dim" ? "text-[var(--color-ink-dim)]" : "text-[var(--color-ink)]";
  return (
    <div className="min-w-0 max-w-full">
      <pre
        className={`max-w-full whitespace-pre-wrap break-all font-mono text-[11px] leading-4 ${color} ${
          open || !long ? "max-h-48 overflow-auto" : "max-h-[4.5rem] overflow-hidden"
        }`}
      >
        {text}
      </pre>
      {long ? (
        <button type="button" className="mt-0.5 text-[11px] text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]" onClick={() => setOpen((v) => !v)}>
          {open ? t("Show less") : t("Expand")}
        </button>
      ) : null}
    </div>
  );
}

function TokenGrid({ usage }: { usage: UsageInfo }): React.ReactElement {
  const m = deriveUsageMetrics(usage);
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[11px] text-[var(--color-ink-dim)]">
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
          <span className="text-right text-[var(--color-ink)]">{(usage.cacheWrite ?? 0).toLocaleString()}</span>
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
  return d.toDateString() === new Date().toDateString() ? time : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = ((ms % 60_000) / 1000).toFixed(0);
  return `${m}m ${s}s`;
}
