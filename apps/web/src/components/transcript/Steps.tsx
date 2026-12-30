// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { useContext, useMemo, useState } from "react";

import type { ToolRow } from "../../state/rows.js";
import type { StepItem as StepItemState } from "../../state/selectors.js";
import { toolMatchesQuery } from "../../state/toolSearch.js";
import { deriveUsageMetrics, formatDuration, formatTokens, toolFilePaths, toolTarget, toolVerb } from "../../state/selectors.js";
import { t } from "../../i18n.js";
import { looksLikeWorkspacePath } from "../../state/paths.js";
import { classifyInterruptedResult, formatToolResultForDisplay, toolExitCode } from "../../state/toolResultDisplay.js";
import { DiffBlock } from "../DiffBlock.js";
import { ChevronIcon } from "../Icons.js";
import { SubagentContext, OpenDiffContext, OpenPathContext, TranscriptSearchContext } from "./contexts.js";
import { SubagentStateIcon } from "./icons.js";
import { CopyIconButton, ImageStrip, ReasoningBlock } from "./MessageViews.js";
import { TrackRow } from "./Track.js";

function isInterruptedTool(tool: ToolRow): boolean {
  return tool.status === "error" && classifyInterruptedResult(tool.result) !== null;
}

/** Tool rows of an interleaved steps run, in order (thinking entries skipped). */
function stepItemsTools(items: StepItemState[]): ToolRow[] {
  return items.filter((x): x is Extract<StepItemState, { type: "tool" }> => x.type === "tool").map((x) => x.tool);
}

export function StepGroup({ items, live }: { items: StepItemState[]; live: boolean }): React.ReactElement {
  const tools = stepItemsTools(items);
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
  const searchOpen = useMemo(() => search !== undefined && tools.some((x) => toolMatchesQuery(x, search.query, search.caseSensitive)), [tools, search]);
  // Live groups stay open so progress is visible; finished ones fold to a
  // one-line summary unless the user opened them — keep open when the group
  // delegated to sub-agents so their transcripts stay one click away.
  const open = searchOpen || (userOpen ?? (running || live || tools.length <= 2 || taskTools.length > 0));

  // Merged summary for a settled group: count by verb so the fold line reads
  // as the work done ("Read ×4 · Search ×2"), not as a celebration banner.
  const verbCounts = new Map<string, number>();
  for (const x of tools) {
    const v = toolVerb(x.name, x.input);
    verbCounts.set(v, (verbCounts.get(v) ?? 0) + 1);
  }
  const mergedSummary = [...verbCounts.entries()]
    .slice(0, 4)
    .map(([v, n]) => `${t(v)} ×${n}`)
    .join(" · ");
  const startedAt = tools[0]?.startedAt;
  const finishedAt = tools[tools.length - 1]?.finishedAt;

  if (!open) {
    return (
      <div className="animate-fade-in">
        <TrackRow glyph="├">
          <button
            type="button"
            onClick={() => setUserOpen(true)}
            className="flex w-full items-center gap-2 py-1 text-left text-[13px] transition-colors hover:bg-[var(--color-surface-hover)]"
          >
            <span className="min-w-0 flex-1 truncate text-[var(--color-ink-dim)]">{mergedSummary}</span>
            {failed > 0 && (
              <span className="shrink-0 text-[11px] text-[var(--color-remove)]">
                {failed} {t("failed")}
              </span>
            )}
            {interrupted > 0 && (
              <span className="shrink-0 text-[11px] text-[var(--color-ink-dim)]">
                {interrupted} {t("interrupted")}
              </span>
            )}
            <span className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--color-ink-faint)]">
              {startedAt && finishedAt && formatDuration(finishedAt - startedAt)}
              <ChevronIcon open={false} className="h-3 w-3" />
            </span>
          </button>
        </TrackRow>
        {/* Folded group: keep chips reachable without expanding the whole list. */}
        {taskTools.length > 0 && (
          <TrackRow>
            <div className="space-y-1 py-1 pl-4">
              {taskTools.map((tool) => (
                <SubagentChips key={tool.id} toolCallId={tool.id} />
              ))}
            </div>
          </TrackRow>
        )}
      </div>
    );
  }

  return (
    <div className="animate-fade-in">
      {tools.length > 2 || running ? (
        <TrackRow className="sticky top-0 z-10 bg-[var(--color-bg)]">
          <button
            type="button"
            onClick={() => setUserOpen(false)}
            className="flex w-full items-center gap-2 py-0.5 text-left text-[11px] text-[var(--color-ink-faint)] transition-colors hover:text-[var(--color-ink-dim)]"
          >
            <span className="min-w-0 flex-1 truncate">
              {running ? `${t("Running")} ${tools.length} ${t(tools.length === 1 ? "step" : "steps")}` : mergedSummary}
            </span>
            <ChevronIcon open className="h-3 w-3" />
          </button>
        </TrackRow>
      ) : null}
      {/* Inline chips under each `task` so later parent tools in the same
       * merged group stay *below* the subagent block (not above it). */}
      {items.map((item) =>
        item.type === "thinking" ? (
          // Thinking rows ride the spine like every other row — a bare div left the
          // vertical rule broken above and below them, and their icon floated at a
          // different x-origin than the gutter-carrying tool rows.
          <TrackRow key={item.key}>
            <ReasoningBlock text={item.text} streaming={false} />
          </TrackRow>
        ) : (
          <StepItem key={item.tool.id} tool={item.tool} showSubagents depth={tools.length > 2 || running ? 1 : 0} />
        ),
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
  const id = run.sessionId ? run.sessionId.replace(/[^a-z0-9]/gi, "").slice(-4) : toolCallId.replace(/[^a-z0-9]/gi, "").slice(-4) || toolCallId.slice(0, 4);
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
          r.state === "running" && last?.kind === "tool" ? toolTarget(last.tool.input, last.tool.name) || toolVerb(last.tool.name, last.tool.input) : "";
        const statusLabel =
          r.state === "running" ? t("Running") : r.state === "failed" ? t("failed") : r.state === "interrupted" ? t("interrupted") : t("done");
        // Same token semantics as the trajectory footers and usage rows:
        // deriveUsageMetrics' total over the normalized cache lanes.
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
            className="flex items-center gap-2 rounded-[10px] bg-[var(--color-surface-sunken)] px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]"
          >
            <SubagentStateIcon state={r.state} />
            <span className="shrink-0 font-mono text-[var(--color-ink-faint)]">{subagentTag(toolCallId, r)}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--color-ink)]">{r.objective}</span>
            {doing && <span className="min-w-0 max-w-[35%] truncate font-mono text-[11px] text-[var(--color-ink-faint)]">{doing}</span>}
            {tok && (
              <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]" {...(tokTitle ? { title: tokTitle } : {})}>
                {tok}
              </span>
            )}
            <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">{statusLabel}</span>
            <span className="shrink-0 text-[11px] text-[var(--color-ink-dim)]">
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
      <span className="min-w-0 truncate font-mono text-[12px] text-[var(--color-ink)]" title={path}>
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
      className="min-w-0 truncate font-mono text-[12px] text-[var(--color-ink-dim)] underline-offset-2 hover:underline"
    >
      {path}
    </button>
  );
}

/** `task` delegation as a readable brief instead of the input JSON dump:
 * agent type + objective prose; parallel fan-out and teams enumerate. */
function TaskToolDetail({ tool }: { tool: ToolRow }): React.ReactElement {
  const input = (tool.input ?? {}) as {
    objective?: string;
    agent_type?: string;
    tasks?: { objective?: string; agent_type?: string }[];
    members?: { role?: string; name?: string; objective?: string }[];
    action?: string;
  };
  const rows: { label?: string; text: string }[] = [];
  if (typeof input.objective === "string" && input.objective.trim()) {
    rows.push({ label: input.agent_type ?? "explore", text: input.objective });
  }
  for (const sub of input.tasks ?? []) {
    if (sub?.objective) rows.push({ label: sub.agent_type ?? "explore", text: sub.objective });
  }
  for (const m of input.members ?? []) {
    if (m?.objective || m?.name) {
      rows.push({
        label: [m.role, m.name].filter(Boolean).join(" · ") || "member",
        text: m.objective ?? "",
      });
    }
  }
  return (
    <div className="space-y-2 pt-1 pb-2.5 pl-18">
      {rows.length > 0 ? (
        <div className="space-y-1.5">
          {rows.map((r, i) => (
            <div key={i} className="flex items-start gap-2 text-[12px]">
              <span className="cp-chip mt-px shrink-0">{r.label}</span>
              <span className="min-w-0 select-text whitespace-pre-wrap break-words text-[var(--color-ink-dim)]">{r.text}</span>
            </div>
          ))}
        </div>
      ) : input.action ? (
        <div className="text-[12px] text-[var(--color-ink-dim)]">{input.action}</div>
      ) : (
        <pre className="max-h-48 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
          {formatInput(tool.input)}
        </pre>
      )}
      {tool.result !== undefined && (
        <Labelled label={t("result")}>
          <pre className="max-h-72 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
            {
              formatToolResultForDisplay(tool.result, {
                status: tool.status,
                translate: t,
                toolName: tool.name,
              }).text
            }
          </pre>
        </Labelled>
      )}
    </div>
  );
}

/** `ask_user_question` input/result as structured Q&A instead of raw JSON:
 * the wire format is a mechanism detail — the user reads questions and the
 * answers they gave. */
function QuestionToolDetail({ tool }: { tool: ToolRow }): React.ReactElement {
  const questions = Array.isArray((tool.input as { questions?: unknown[] })?.questions)
    ? (
        tool.input as {
          questions: { id: string; header?: string; question: string }[];
        }
      ).questions
    : [];
  // Result text is the "User answers:" Q/A pair format (or the declined
  // variant). Pair them back up for display; unparsable tails pass through.
  const pairs: { q: string; a: string }[] = [];
  let passthrough = "";
  if (tool.result) {
    const lines = tool.result.split("\n").filter((l) => !l.startsWith("User answers:") && !l.startsWith("The user did not pick"));
    let cur: { q: string; a: string } | null = null;
    for (const line of lines) {
      if (line.startsWith("Q (")) {
        if (cur) pairs.push(cur);
        cur = { q: line.replace(/^Q \([^)]*\):\s*/, ""), a: "" };
      } else if (line.startsWith("A:") && cur) {
        cur.a = line.slice(2).trim();
      } else if (line.trim()) {
        passthrough += (passthrough ? "\n" : "") + line;
      }
    }
    if (cur) pairs.push(cur);
  }
  return (
    <div className="space-y-2 pt-1 pb-2.5 pl-18">
      {questions.length > 0 && pairs.length === 0 && (
        <div className="space-y-1.5">
          {questions.map((q) => (
            <div key={q.id} className="text-[12px]">
              {q.header && <span className="cp-eyebrow mr-1.5">{q.header}</span>}
              <span className="text-[var(--color-ink-dim)]">{q.question}</span>
            </div>
          ))}
        </div>
      )}
      {pairs.length > 0 && (
        <div className="space-y-1.5">
          {pairs.map((p, i) => (
            <div key={i} className="text-[12px]">
              <div className="text-[var(--color-ink-dim)]">{p.q}</div>
              <div className="mt-0.5 flex items-start gap-1.5">
                <span className="shrink-0 text-[var(--color-ink-dim)]">→</span>
                <span className="select-text text-[var(--color-ink)]">{p.a || t("(no answer)")}</span>
              </div>
            </div>
          ))}
        </div>
      )}
      {passthrough && (
        <pre className="max-h-40 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
          {passthrough}
        </pre>
      )}
    </div>
  );
}

function StepItem({
  tool,
  showSubagents = true,
  depth = 0,
}: {
  tool: ToolRow;
  /** When false, omit inline SubagentChips (folded StepGroup paints them once). */
  showSubagents?: boolean;
  /** 1 = nested under an expanded group summary — content indents so the
   * rows read as the summary's children, not as parallel siblings. */
  depth?: number;
}): React.ReactElement {
  // Failed steps open by default so the error text is one click away (or
  // already visible) — a buried "input" JSON alone does not explain a failure.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const search = useContext(TranscriptSearchContext);
  // Same search-driven expansion as the group level: a hit inside this step's
  // detail forces it open while the find bar is active, then the fold's own
  // state resumes untouched.
  const searchOpen = search !== undefined && toolMatchesQuery(tool, search.query, search.caseSensitive);
  // Delegation rows never expand: their input brief and result belong to the
  // sub-agent rows underneath, which already carry per-child status and the
  // drill-in — a second detail box duplicated both.
  const expandable = tool.name !== "task";
  const open = expandable && (searchOpen || (userOpen ?? tool.status === "error"));
  const onOpenPath = useContext(OpenPathContext);
  const onOpenDiff = useContext(OpenDiffContext);
  const paths = toolFilePaths(tool.input);
  const target = toolTarget(tool.input, tool.name) || (tool.status === "streaming" ? (tool.inputStream?.path ?? "") : "");
  const verb = toolVerb(tool.name, tool.input);
  const duration = tool.startedAt && tool.finishedAt ? formatDuration(tool.finishedAt - tool.startedAt) : undefined;
  const isFileEdit = tool.name === "edit_file" || tool.name === "write_file" || tool.name === "apply_patch";
  const isShell = tool.name === "bash" || tool.name === "shell" || tool.name === "run_command";
  const matchCount = grepMatchCount(tool);
  const display = formatToolResultForDisplay(tool.result, {
    status: tool.status,
    translate: t,
    toolName: tool.name,
  });
  const interrupted = display.kind === "interrupted";
  const resultLabel = t(display.labelKey);
  const resultText = display.text;
  return (
    <TrackRow glyph="├">
      <div className={depth > 0 ? "pl-4" : undefined}>
        <button
          type="button"
          onClick={() => {
            setUserOpen(!open);
            // IDE: open native before↔after when the user clicks a finished edit.
            if (onOpenDiff && isFileEdit && tool.status === "ok") onOpenDiff(tool.id);
          }}
          className="flex w-full items-center gap-2 py-1 text-left text-[13px] transition-colors hover:text-[var(--color-ink)]"
          title={onOpenDiff && isFileEdit && tool.status === "ok" ? t("Open diff") : undefined}
        >
          <span className="w-16 shrink-0 truncate text-[var(--color-ink-dim)]">
            {tool.status === "running" || tool.status === "streaming" ? <span className="text-[var(--color-ink-dim)]">{t(verb)}</span> : t(verb)}
          </span>
          {duration ? (
            <span className="shrink-0 text-[11px] tabular-nums text-[var(--color-ink-faint)]">{t("Ran in {d}").replaceAll("{d}", duration)}</span>
          ) : null}
          {paths.length > 0 ? (
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {paths.map((p, i) => (
                <span key={`${p}-${i}`} className="flex min-w-0 items-center gap-1">
                  {i > 0 && <span className="text-[var(--color-ink-faint)]">·</span>}
                  <PathChip path={p} />
                </span>
              ))}
            </span>
          ) : target ? (
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--color-ink)]">{target}</span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          {matchCount !== undefined ? (
            <span className="shrink-0 rounded-full bg-[var(--color-surface-sunken)] px-1.5 py-px text-[11px] text-[var(--color-ink-dim)]">
              {t("{n} matches").replaceAll("{n}", String(matchCount))}
            </span>
          ) : null}
          {tool.change && (
            <span className="shrink-0 font-mono text-[12px]">
              {tool.change.added > 0 && <span className="text-[var(--color-add)]">+{tool.change.added}</span>}
              {tool.change.removed > 0 && <span className="ml-1 text-[var(--color-remove)]">−{tool.change.removed}</span>}
            </span>
          )}
          <span className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--color-ink-faint)]">
            {tool.permission?.decision === "allow" && (tool.permission.source === "rule" || tool.permission.source === "classifier") && (
              <span
                className="rounded-sm border border-[var(--color-edge-subtle)] px-1 py-px text-[11px] text-[var(--color-ink-faint)]"
                title={
                  (tool.permission.source === "rule"
                    ? `${t("Auto-allowed by rule")} · ${tool.permission.scope}`
                    : `${t("Auto-allowed by review")} · ${tool.permission.scope}`) +
                  (tool.permission.reason
                    ? `
${tool.permission.reason}`
                    : "")
                }
              >
                {tool.permission.source === "rule" ? t("rule") : t("auto-review")}
              </span>
            )}
            {interrupted ? (
              <span className="text-[var(--color-ink-dim)]">{t("interrupted")}</span>
            ) : tool.status === "error" ? (
              <span className="rounded-sm bg-[var(--color-remove-dim)] px-1 py-px text-[11px] text-[var(--color-remove)]">
                {(() => {
                  const code = toolExitCode(tool.result);
                  return code !== undefined ? t("exit code {n}").replaceAll("{n}", String(code)) : t("error");
                })()}
              </span>
            ) : null}
            {expandable && <ChevronIcon open={open} className="h-3 w-3" />}
          </span>
        </button>
        {showSubagents && tool.name === "task" && <SubagentChips toolCallId={tool.id} />}
        {tool.status === "streaming" && tool.inputStream && (
          <div className="pb-1.5 pl-18">
            <div className="text-[11px] text-[var(--color-ink-faint)]">
              {tool.inputStream.content
                ? t("writing — {lines} lines so far").replace("{lines}", String(tool.inputStream.content.lines))
                : t("writing — {chars} chars so far").replace("{chars}", tool.inputStream.bytes.toLocaleString())}
            </div>
            {tool.inputStream.content && tool.inputStream.content.tail.trim().length > 0 && (
              <pre className="mt-1 max-h-28 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
                {tool.inputStream.content.tail}
              </pre>
            )}
          </div>
        )}
        {open && tool.name === "ask_user_question" ? (
          <QuestionToolDetail tool={tool} />
        ) : open && tool.name === "task" ? (
          <TaskToolDetail tool={tool} />
        ) : open && isShell ? (
          <ShellCard
            command={shellCommandText(tool)}
            output={tool.result !== undefined ? resultText : undefined}
            ok={tool.status === "ok"}
            failed={tool.status === "error" && !interrupted}
          />
        ) : (
          open && (
            <div className="space-y-2 pt-1 pb-2.5 pl-18">
              {tool.change ? (
                <DiffBlock change={tool.change} onOpenPath={onOpenPath} />
              ) : tool.input !== undefined ? (
                <Labelled label={t("input")}>
                  <pre className="max-h-48 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap text-[var(--color-ink-dim)]">
                    {formatInput(tool.input)}
                  </pre>
                </Labelled>
              ) : null}
              {tool.result !== undefined && (
                <Labelled label={resultLabel}>
                  <pre
                    className={`max-h-72 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2 text-[11px] leading-5 whitespace-pre-wrap ${
                      tool.status === "error" && !interrupted ? "text-[var(--color-remove)]" : "text-[var(--color-ink-dim)]"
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
          )
        )}
      </div>
    </TrackRow>
  );
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div>
      <div className="mb-1 text-[11px] text-[var(--color-ink-faint)]">{label}</div>
      {children}
    </div>
  );
}

/** Count grep/search hits from a settled result so the collapsed row can
 * carry a match-count pill. */
function grepMatchCount(tool: ToolRow): number | undefined {
  if (tool.name !== "grep" && tool.name !== "search" && tool.name !== "glob") return undefined;
  if (tool.status !== "ok" || !tool.result) return undefined;
  const text = tool.result.trim();
  if (!text || text === "(no matches)") return 0;
  const header = /^(\d+)\s+match/i.exec(text);
  if (header) return Number(header[1]);
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  return lines.length > 0 ? lines.length : undefined;
}

/** Expanded shell output as one card: command, then output, copy on hover,
 * and a quiet success marker at the bottom-right. */
function ShellCard({ command, output, ok, failed }: { command: string; output?: string; ok: boolean; failed: boolean }): React.ReactElement {
  return (
    <div className="mb-2 ml-0 overflow-hidden rounded-[12px] bg-[var(--color-surface-sunken)]">
      <div className="flex items-center justify-between px-3 pt-2">
        <span className="text-[11px] text-[var(--color-ink-faint)]">{t("Shell")}</span>
        <CopyIconButton text={command} />
      </div>
      <pre className="max-h-48 overflow-auto px-3 pb-2 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">{command}</pre>
      {output !== undefined ? (
        <>
          <div className="flex items-center justify-end px-3">
            <CopyIconButton text={output} />
          </div>
          <pre
            className={`max-h-72 overflow-auto px-3 pb-2 font-mono text-[12px] leading-5 whitespace-pre-wrap ${
              failed ? "text-[var(--color-remove)]" : "text-[var(--color-ink-dim)]"
            }`}
          >
            {output}
          </pre>
        </>
      ) : null}
      {ok ? <div className="px-3 pb-2 text-right text-[11px] text-[var(--color-ink-faint)]">✓ {t("Succeeded")}</div> : null}
    </div>
  );
}

/** Command text for an expanded shell card. A missing input must not render
 * the word "undefined" — history tails can hold the result before the call. */
export function shellCommandText(tool: ToolRow): string {
  if (tool.input !== undefined && tool.input !== null) {
    const text = formatInput(tool.input);
    if (text && text !== "undefined") return text;
  }
  const tail = tool.inputStream?.content?.tail?.trim();
  return tail ?? "";
}

export function formatInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object" && input !== null) {
    const o = input as Record<string, unknown>;
    // apply_patch: prefer file list (+ optional patch body) over opaque JSON.
    const filesFromField = Array.isArray(o.files) && o.files.every((f) => typeof f === "string") ? (o.files as string[]) : null;
    const filesFromPatch = typeof o.patch === "string" ? toolFilePaths(o) : null;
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
