import { useContext, useMemo, useState } from "react";

import type { ToolRow } from "../../state/rows.js";
import { toolMatchesQuery } from "../../state/toolSearch.js";
import {
  deriveUsageMetrics,
  formatDuration,
  formatTokens,
  toolCategory,
  toolFilePaths,
  toolTarget,
  toolVerb,
} from "../../state/selectors.js";
import { t } from "../../i18n.js";
import { looksLikeWorkspacePath } from "../../state/paths.js";
import {
  classifyInterruptedResult,
  formatToolResultForDisplay,
} from "../../state/toolResultDisplay.js";
import { DiffBlock } from "../DiffBlock.js";
import {
  AlertIcon,
  CheckIcon,
  ChevronIcon,
  SpinnerIcon,
  XIcon,
} from "../Icons.js";
import { SubagentContext, OpenDiffContext, OpenPathContext, TranscriptSearchContext } from "./contexts.js";
import { CATEGORY_ICON, CategoryIcon, SubagentStateIcon } from "./icons.js";
import { ImageStrip } from "./MessageViews.js";

function isInterruptedTool(tool: ToolRow): boolean {
  return tool.status === "error" && classifyInterruptedResult(tool.result) !== null;
}

export function StepGroup({ tools, live }: { tools: ToolRow[]; live: boolean }): React.ReactElement {
  const running = tools.some((x) => x.status === "running");
  const interrupted = tools.filter((x) => isInterruptedTool(x)).length;
  const failed = tools.filter((x) => x.status === "error" && !isInterruptedTool(x)).length;
  const taskTools = tools.filter((x) => x.name === "task");
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const search = useContext(TranscriptSearchContext);
 // While the in-conversation find bar carries a query, a group whose tools
 // match anywhere (input, result, name) opens so the DOM find pass can reach
 // the hit. This is an overlay on top of the fold's own state — the user's
 // open/closed choice is preserved untouched and resumes when the bar closes.
  const searchOpen = useMemo(
    () => search !== undefined && tools.some((x) => toolMatchesQuery(x, search.query, search.caseSensitive)),
    [tools, search],
  );
 // Live groups stay open so progress is visible; finished ones fold to a
 // one-line summary unless the user opened them — keep open when the group
 // delegated to sub-agents so their transcripts stay one click away.
  const open = searchOpen || (userOpen ?? (running || live || tools.length <= 2 || taskTools.length > 0));

  const categories = [...new Set(tools.map((x) => toolCategory(x.name)))].slice(0, 5);
  const startedAt = tools[0]?.startedAt;
  const finishedAt = tools[tools.length - 1]?.finishedAt;

  return (
    <div className="animate-fade-in overflow-hidden rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
      <button
        type="button"
        onClick={() => setUserOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]"
      >
        {running ? (
          <SpinnerIcon className="h-3.5 w-3.5 text-[var(--color-accent)]" />
        ) : failed > 0 ? (
          <AlertIcon className="h-3.5 w-3.5 text-[var(--color-warn)]" />
        ) : (
          <CheckIcon className="h-3.5 w-3.5 text-[var(--color-add)]" />
        )}
        <span className="font-medium text-[var(--color-ink)]">
          {running ? t("Running") : t("Ran")} {tools.length} {t(tools.length === 1 ? "step" : "steps")}
        </span>
        <span className="flex items-center gap-1 text-[var(--color-ink-faint)]">
          {categories.map((c) => {
            const Icon = CATEGORY_ICON[c];
            return <Icon key={c} className="h-3 w-3" />;
          })}
        </span>
        {failed > 0 && (
          <span className="rounded-full bg-[var(--color-warn-dim)] px-1.5 text-[10px] text-[var(--color-warn)]">
            {failed} {t("failed")}
          </span>
        )}
        {interrupted > 0 && (
          <span className="rounded-full bg-[var(--color-surface-sunken)] px-1.5 text-[10px] text-[var(--color-ink-dim)]">
            {interrupted} {t("interrupted")}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 text-[11px] text-[var(--color-ink-faint)]">
          {!running && startedAt && finishedAt && formatDuration(finishedAt - startedAt)}
          <ChevronIcon open={open} className="h-3 w-3" />
        </span>
      </button>
      {open && (
        <ul className="border-t border-[var(--color-edge-subtle)] py-1">
          {/* Inline chips under each `task` so later parent tools in the same
           * merged group stay *below* the subagent block (not above it). */}
          {tools.map((tool) => (
            <StepItem key={tool.id} tool={tool} showSubagents />
          ))}
        </ul>
      )}
      {/* Folded group: keep chips reachable without expanding the whole list. */}
      {!open && taskTools.length > 0 && (
        <div className="space-y-1 border-t border-[var(--color-edge-subtle)] px-2 pt-1.5 pb-2">
          {taskTools.map((tool) => (
            <SubagentChips key={tool.id} toolCallId={tool.id} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Stable, human-distinguishable tag for one sub-agent. The per-`task` `index`
 * restarts at 0 each call (bare `#1` repeats), so prefer the session-global
 * `runSeq` (monotonic `#N`) + a short slice of the sub-agent id
 * (`#3·a9f2`); fall back to the parent tool-call id prefix for old runs.
 */
export function subagentTag(toolCallId: string, run: { index: number; runSeq?: number; sessionId?: string }): string {
  const seq = run.runSeq ?? run.index + 1;
  const id = run.sessionId
    ? run.sessionId.replace(/[^a-z0-9]/gi, "").slice(-4)
    : toolCallId.replace(/[^a-z0-9]/gi, "").slice(-4) || toolCallId.slice(0, 4);
  return `#${seq}·${id}`;
}

/** One clickable chip per sub-agent of a `task` call (available after completion too). */
function SubagentChips({ toolCallId }: { toolCallId: string }): React.ReactElement | null {
  const nav = useContext(SubagentContext);
  const runs = nav?.runs[toolCallId];
  if (!nav || !runs?.length) return null;
  return (
    <div className="flex flex-col gap-1 px-1">
      {runs.map((r) => {
        const steps = r.view.rows.filter((x) => x.kind === "tool").length;
        const last = [...r.view.rows].reverse().find((x) => x.kind === "tool");
        const doing =
          r.state === "running" && last?.kind === "tool"
            ? toolTarget(last.tool.input, last.tool.name) || toolVerb(last.tool.name, last.tool.input)
            : "";
        const statusLabel =
          r.state === "running"
            ? t("Running")
            : r.state === "failed"
              ? t("failed")
              : r.state === "interrupted"
                ? t("interrupted")
                : t("done");
        // Same token semantics as the trajectory footers and usage rows:
        // deriveUsageMetrics' total (cache-aware, provider-shape-corrected).
        // Showing input/output only here underreported cache-heavy runs by
        // ~10x next to the trajectory totals — one number, breakdown in the
        // tooltip, keeps every surface consistent.
        const usageMetrics = deriveUsageMetrics(r.view.usage);
        const tok = usageMetrics.total > 0 ? formatTokens(usageMetrics.total) : "";
        const tokTitle =
          usageMetrics.total > 0
            ? `${t("tokens")}: ${t("in")} ${formatTokens(usageMetrics.input)} · ${t("out")} ${formatTokens(usageMetrics.output)}` +
              (usageMetrics.cache > 0 ? ` · ${t("cache")} ${formatTokens(usageMetrics.cache)}` : "")
            : undefined;
        return (
          <button
            key={`${toolCallId}:${r.index}`}
            type="button"
            onClick={() => nav.open(toolCallId, r.index)}
            title={t("View subtask")}
            className="flex items-center gap-2 rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1.5 text-left text-[11.5px] transition-colors hover:border-[var(--color-accent)]"
          >
            <SubagentStateIcon state={r.state} />
            <span className="shrink-0 font-mono text-[var(--color-ink-faint)]">{subagentTag(toolCallId, r)}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--color-ink)]">{r.objective}</span>
            {doing && (
              <span className="min-w-0 max-w-[35%] truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">
                {doing}
              </span>
            )}
            {tok && (
              <span className="shrink-0 text-[10.5px] text-[var(--color-ink-faint)]" {...(tokTitle ? { title: tokTitle } : {})}>
                {tok}
              </span>
            )}
            <span className="shrink-0 text-[10.5px] text-[var(--color-ink-faint)]">{statusLabel}</span>
            <span className="shrink-0 text-[10.5px] text-[var(--color-accent)]">
              {steps} {t(steps === 1 ? "step" : "steps")} · {t("View subtask")} ›
            </span>
          </button>
        );
      })}
    </div>
  );
}

function PathChip({ path }: { path: string }): React.ReactElement {
  const onOpen = useContext(OpenPathContext);
  if (!onOpen || !looksLikeWorkspacePath(path)) {
    return (
      <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--color-ink)]" title={path}>
        {path}
      </span>
    );
  }
  return (
    <button
      type="button"
      title={`${t("Preview")} ${path}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(path);
      }}
      className="min-w-0 truncate font-mono text-[11.5px] text-[var(--color-accent)] underline-offset-2 hover:underline"
    >
      {path}
    </button>
  );
}

function StepItem({
  tool,
  showSubagents = true,
}: {
  tool: ToolRow;
  /** When false, omit inline SubagentChips (folded StepGroup paints them once). */
  showSubagents?: boolean;
}): React.ReactElement {
  // Failed steps open by default so the error text is one click away (or
  // already visible) — a buried "input" JSON alone does not explain a failure.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const search = useContext(TranscriptSearchContext);
 // Same search-driven expansion as the group level: a hit inside this step's
 // detail forces it open while the find bar is active, then the fold's own
 // state resumes untouched.
  const searchOpen = search !== undefined && toolMatchesQuery(tool, search.query, search.caseSensitive);
  const open = searchOpen || (userOpen ?? tool.status === "error");
  const onOpenPath = useContext(OpenPathContext);
  const onOpenDiff = useContext(OpenDiffContext);
  const paths = toolFilePaths(tool.input);
  const target =
    toolTarget(tool.input, tool.name) ||
    (tool.status === "streaming" ? tool.inputStream?.path ?? "" : "");
  const verb = toolVerb(tool.name, tool.input);
  const duration =
    tool.startedAt && tool.finishedAt ? formatDuration(tool.finishedAt - tool.startedAt) : undefined;
  const isFileEdit =
    tool.name === "edit_file" || tool.name === "write_file" || tool.name === "apply_patch";
  const display = formatToolResultForDisplay(tool.result, {
    status: tool.status,
    translate: t,
    toolName: tool.name,
  });
  const interrupted = display.kind === "interrupted";
  const resultLabel = t(display.labelKey);
  const resultText = display.text;
  return (
    <li>
      <button
        type="button"
        onClick={() => {
          setUserOpen(!open);
          // IDE: open native before↔after when the user clicks a finished edit.
          if (onOpenDiff && isFileEdit && tool.status === "ok") onOpenDiff(tool.id);
        }}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]"
        title={
          onOpenDiff && isFileEdit && tool.status === "ok" ? t("Open diff") : undefined
        }
      >
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md ${
            interrupted
              ? "bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]"
              : tool.status === "error"
                ? "bg-[var(--color-remove-dim)] text-[var(--color-remove)]"
                : tool.status === "running" || tool.status === "streaming"
                  ? "bg-[var(--color-accent-dim)] text-[var(--color-accent)]"
                  : "bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]"
          }`}
        >
          {tool.status === "running" || tool.status === "streaming" ? (
            <SpinnerIcon className="h-3 w-3" />
          ) : (
            <CategoryIcon name={tool.name} className="h-3 w-3" />
          )}
        </span>
        <span className="shrink-0 text-[var(--color-ink-dim)]">{t(verb)}</span>
        {paths.length > 0 ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {paths.map((p, i) => (
              <span key={`${p}-${i}`} className="flex min-w-0 items-center gap-1">
                {i > 0 && <span className="text-[var(--color-ink-faint)]">·</span>}
                <PathChip path={p} />
              </span>
            ))}
          </span>
        ) : target ? (
          <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--color-ink)]">{target}</span>
        ) : null}
        {tool.change && (
          <span className="shrink-0 font-mono text-[10.5px]">
            {tool.change.added > 0 && <span className="text-[var(--color-add)]">+{tool.change.added}</span>}
            {tool.change.removed > 0 && (
              <span className="ml-1 text-[var(--color-remove)]">−{tool.change.removed}</span>
            )}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[10.5px] text-[var(--color-ink-faint)]">
          {tool.permission?.decision === "allow" &&
            (tool.permission.source === "rule" || tool.permission.source === "classifier") && (
            <span
              className="rounded border border-[var(--color-edge-subtle)] px-1 py-px text-[9.5px] text-[var(--color-ink-faint)]"
              title={
                (tool.permission.source === "rule"
                  ? `${t("Auto-allowed by rule")} · ${tool.permission.scope}`
                  : `${t("Auto-allowed by review")} · ${tool.permission.scope}`) +
                (tool.permission.reason ? `
${tool.permission.reason}` : "")
              }
            >
              {tool.permission.source === "rule" ? t("rule") : t("auto-review")}
            </span>
          )}
          {interrupted ? (
            <span className="text-[var(--color-ink-dim)]">{t("interrupted")}</span>
          ) : (
            tool.status === "error" && <XIcon className="h-3 w-3 text-[var(--color-remove)]" />
          )}
          {duration}
          <ChevronIcon open={open} className="h-3 w-3" />
        </span>
      </button>
      {showSubagents && tool.name === "task" && <SubagentChips toolCallId={tool.id} />}
      {tool.status === "streaming" && tool.inputStream && (
        <div className="px-3 pb-1.5 pl-10">
          <div className="text-[10.5px] text-[var(--color-ink-faint)]">
            {t("generating input")}
            {" — "}
            {(tool.inputStream.content?.chars ?? tool.inputStream.bytes).toLocaleString()}
            {" chars"}
            {tool.inputStream.content ? ` · ${tool.inputStream.content.lines} lines` : ""}
          </div>
          {tool.inputStream.content && tool.inputStream.content.tail.trim().length > 0 && (
            <pre className="mt-1 max-h-28 overflow-auto rounded-lg bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
              {tool.inputStream.content.tail}
            </pre>
          )}
        </div>
      )}
      {open && (
        <div className="space-y-2 px-3 pt-1 pb-2.5 pl-10">
          {tool.change ? (
            <DiffBlock change={tool.change} onOpenPath={onOpenPath} />
          ) : tool.input !== undefined ? (
            <Labelled label={t("input")}>
              <pre className="max-h-48 overflow-auto rounded-lg bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
                {formatInput(tool.input)}
              </pre>
            </Labelled>
          ) : null}
          {tool.result !== undefined && (
            <Labelled label={resultLabel}>
              <pre
                className={`max-h-72 overflow-auto rounded-lg p-2 text-[11px] leading-5 whitespace-pre-wrap ${
                  interrupted
                    ? "bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]"
                    : tool.status === "error"
                      ? "bg-[var(--color-remove-dim)] text-[var(--color-remove)]"
                      : "bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)]"
                }`}
              >
                {resultText}
              </pre>
            </Labelled>
          )}
          {tool.images && tool.images.length > 0 && <ImageStrip images={tool.images} />}
          {tool.artifactRef && (
            <div className="text-[11px] text-[var(--color-ink-faint)]">
              {t("Full output saved as artifact")} <code className="cp-chip">{tool.artifactRef}</code>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold tracking-wide text-[var(--color-ink-faint)] uppercase">{label}</div>
      {children}
    </div>
  );
}

export function formatInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (typeof input === "object" && input !== null) {
    const o = input as Record<string, unknown>;
    // apply_patch: prefer file list (+ optional patch body) over opaque JSON.
    const filesFromField =
      Array.isArray(o.files) && o.files.every((f) => typeof f === "string") ? (o.files as string[]) : null;
    const filesFromPatch =
      typeof o.patch === "string"
        ? toolFilePaths(o)
        : null;
    const files = filesFromField ?? filesFromPatch;
    if (files && (files.length > 0 || typeof o.patch === "string")) {
      const head = files.length ? `Files:\n${files.map((f) => `  ${f}`).join("\n")}` : "Files: (none)";
      if (typeof o.patch === "string" && o.patch.length > 0) {
        const max = 4000;
        const body = o.patch.length > max ? `${o.patch.slice(0, max)}\n…` : o.patch;
        return `${head}\n\n${body}`;
      }
      return head;
    }
    // Background-job tools: prefer the resolved command over bare job_id JSON.
    if (typeof o.command === "string" && typeof o.job_id === "string") {
      const parts = [o.command];
      const meta = [`job ${o.job_id}`];
      if (typeof o.status === "string") meta.push(o.status);
      parts.push(`(${meta.join(", ")})`);
      if (typeof o.input === "string" && o.input.length > 0) {
        parts.push(`stdin:\n${o.input}`);
      }
      return parts.join("\n\n");
    }
    // task control: human lines instead of raw { action, session_id } JSON.
    if (typeof o.action === "string" && (o.action === "wait" || o.action === "interrupt" || o.action === "list")) {
      if (o.action === "list") return "action: list";
      const sid = typeof o.session_id === "string" ? o.session_id : "";
      return sid ? `action: ${o.action}\nsession: ${sid}` : `action: ${o.action}`;
    }
    if (typeof o.command === "string") {
      // Keep the command primary, but surface non-default args (timeout/cwd/…)
      // so validation / interrupt failures aren't mysterious in the UI.
      const meta: string[] = [];
      if (typeof o.timeout === "number") meta.push(`timeout: ${o.timeout}ms`);
      if (typeof o.cwd === "string" && o.cwd.trim()) meta.push(`cwd: ${o.cwd}`);
      if (o.run_in_background === true) meta.push("background");
      if (o.tty === true) meta.push("tty");
      if (o.escalate_sandbox === true) meta.push("escalate_sandbox");
      return meta.length > 0 ? `${o.command}\n\n(${meta.join(" · ")})` : o.command;
    }
    if (typeof o.path === "string") {
      const meta: string[] = [];
      if (typeof o.offset === "number") meta.push(`offset: ${o.offset}`);
      if (typeof o.limit === "number") meta.push(`limit: ${o.limit}`);
      if (typeof o.pattern === "string" && o.pattern) meta.push(`pattern: ${o.pattern}`);
      if (typeof o.glob === "string" && o.glob) meta.push(`glob: ${o.glob}`);
      if (typeof o.content === "string") meta.push(`content: ${o.content.length} chars`);
      if (typeof o.old_string === "string" || typeof o.search === "string") {
        const old = typeof o.old_string === "string" ? o.old_string : String(o.search ?? "");
        meta.push(`search: ${old.length} chars`);
      }
      if (typeof o.new_string === "string" || typeof o.replace === "string") {
        const neu = typeof o.new_string === "string" ? o.new_string : String(o.replace ?? "");
        meta.push(`replace: ${neu.length} chars`);
      }
      return meta.length > 0 ? `${o.path}\n\n(${meta.join(" · ")})` : o.path;
    }
    if (typeof o.url === "string") {
      const meta: string[] = [];
      if (typeof o.query === "string" && o.query) meta.push(`query: ${o.query}`);
      if (typeof o.max_chars === "number") meta.push(`max_chars: ${o.max_chars}`);
      return meta.length > 0 ? `${o.url}\n\n(${meta.join(" · ")})` : o.url;
    }
    if (typeof o.query === "string" && !("command" in o) && !("path" in o)) {
      return o.query;
    }
  }
  try {
    return JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    return String(input);
  }
}