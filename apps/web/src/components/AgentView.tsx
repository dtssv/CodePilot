import { useCallback, useEffect, useRef, useState } from "react";

import type { SessionUsageSummary } from "@codepilot/core";
import type { CodepilotClient } from "../protocol/client.js";
import type { AppState } from "../state/reducer.js";
import {
  currentActivity,
  deriveUsageMetrics,
  formatCacheRatio,
  formatTokens,
  planProgress,
  toolTarget,
  toolVerb,
  touchedFiles,
  type TouchedFile,
} from "../state/selectors.js";
import { t } from "../i18n.js";
import { effectiveContextTokens } from "../state/context.js";
import { Composer, type ComposerProps } from "./Chrome.js";
import {
  BookIcon,
  ChartIcon,
  ExternalIcon,
  FileIcon,
  FolderIcon,
  GlobeIcon,
  LogoMark,
  PencilIcon,
  RocketIcon,
  SpinnerIcon,
  WrenchIcon,
  XIcon,
} from "./Icons.js";
import { parentPath, previewKind } from "../state/paths.js";
import { formatBytes } from "../state/images.js";
import { langFromPath } from "../state/highlighter.js";
import { FindOverlay } from "./FindOverlay.js";
import { useFindShortcut } from "./FindBar.js";
import { HighlightedCode } from "./HighlightedCode.js";
import { Markdown } from "./Markdown.js";
import { PlanChecklist, ProgressBar } from "./Transcript.js";

interface Template {
  title: string;
  prompt: string;
  icon: (p: { className?: string }) => React.ReactElement;
  tint: string;
}

const TEMPLATES: Template[] = [
  {
    title: "Organize a folder",
    prompt: "Sort the files in this folder into sensible subfolders and give me a summary of what moved.",
    icon: FolderIcon,
    tint: "from-[#8b7cff]/25 to-[#8b7cff]/5 text-[#8b7cff]",
  },
  {
    title: "Write a weekly report",
    prompt: "Read the git log of the last 7 days and write a concise weekly report grouped by theme.",
    icon: PencilIcon,
    tint: "from-[#3fc6ff]/25 to-[#3fc6ff]/5 text-[#29a8db]",
  },
  {
    title: "Analyze data",
    prompt: "Find the CSV/Excel files here, analyze them and summarize the key findings with numbers.",
    icon: ChartIcon,
    tint: "from-[#3fb97f]/25 to-[#3fb97f]/5 text-[#2f9e6a]",
  },
  {
    title: "Fix failing tests",
    prompt: "Run the test suite, find the failing tests and fix them. Explain each fix.",
    icon: WrenchIcon,
    tint: "from-[#e8b04a]/25 to-[#e8b04a]/5 text-[#c48a1f]",
  },
  {
    title: "Write documentation",
    prompt: "Write a README for this project: what it does, how to run it, and the main modules.",
    icon: BookIcon,
    tint: "from-[#f0616d]/20 to-[#f0616d]/5 text-[#d94a57]",
  },
  {
    title: "Research a topic",
    prompt: "Research the topic I describe next on the web and write a sourced summary.",
    icon: GlobeIcon,
    tint: "from-[#5b8dff]/25 to-[#5b8dff]/5 text-[#4a7ae8]",
  },
];

/** Landing screen of the agent app: one big prompt and task templates. */
export function AgentHome({
  composer,
  cwd,
  onPickTemplate,
}: {
  composer: ComposerProps;
  cwd: string;
  onPickTemplate(prompt: string): void;
}): React.ReactElement {
  return (
    <div className="relative flex min-h-full flex-col items-center justify-center px-6 py-10">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-72 opacity-70 [background:radial-gradient(50%_60%_at_50%_0%,var(--color-accent-dim),transparent)]" />
      <div className="relative w-full max-w-2xl">
        <div className="mb-7 flex flex-col items-center text-center">
          <LogoMark size={52} className="mb-4 drop-shadow-[0_8px_24px_rgba(109,91,246,0.35)]" />
          <h1 className="text-[24px] font-semibold tracking-tight text-[var(--color-ink)]">
            {t("What should we get done today?")}
          </h1>
          <p className="mt-2 max-w-md text-[13px] leading-5 text-[var(--color-ink-dim)]">
            {t("CodePilot plans the work, carries it out step by step and reports back.")}
          </p>
        </div>
        <Composer {...composer} size="lg" autoFocus />
        {cwd && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[11.5px] text-[var(--color-ink-faint)]">
            <FolderIcon className="h-3 w-3" />
            <span className="truncate font-mono">{cwd}</span>
          </div>
        )}
        <div className="mt-8 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {TEMPLATES.map((tpl) => (
            <button
              key={tpl.title}
              type="button"
              onClick={() => onPickTemplate(t(tpl.prompt))}
              className="group flex items-start gap-3 rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] p-3 text-left transition-all hover:-translate-y-0.5 hover:border-[var(--color-edge)] hover:shadow-md"
            >
              <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br ${tpl.tint}`}>
                <tpl.icon className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-[12.5px] font-medium text-[var(--color-ink)]">{t(tpl.title)}</span>
                <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-4 text-[var(--color-ink-faint)]">
                  {t(tpl.prompt)}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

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
  const progress = planProgress(state.plan);
  const files = touchedFiles(state.rows);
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
            <PlanChecklist steps={state.plan} dense />
          </>
        )}
      </Section>

      <Section title={t("Activity")}>
        {activity ? (
          <div className="flex items-center gap-2 text-[12px]">
            <SpinnerIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
            <span className="shrink-0 text-[var(--color-ink-dim)]">{t(toolVerb(activity.name, activity.input))}</span>
            <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--color-ink)]">
              {toolTarget(activity.input, activity.name)}
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-[12px] text-[var(--color-ink-faint)]">
            {busy ? <SpinnerIcon className="h-3.5 w-3.5 text-[var(--color-accent)]" /> : <RocketIcon className="h-3.5 w-3.5" />}
            {busy ? `${t("Working")}…` : t("Idle")}
          </div>
        )}
        {client && sessionId && (
          <UsageAttribution
            client={client}
            sessionId={sessionId}
            refreshKey={`${state.rows.length}:${state.status}:${state.usage.input}`}
          />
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
                  {m.cache > 0
                    ? ` · ${t("cache")} ${formatTokens(m.cache)} (${formatCacheRatio(m.cacheRatio)})`
                    : ""}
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
          // Re-fetch when the transcript grows or a run settles — the report
          // reflects the current event log + prompt/tool schemas.
          refreshKey={`${state.rows.length}:${state.status}`}
        />
      )}

      <Section title={t("Deliverables")} right={files.length > 0 ? String(files.length) : undefined}>
        {files.length === 0 ? (
          <div className="text-[12px] leading-5 text-[var(--color-ink-faint)]">
            {t("Files the agent creates or edits show up here.")}
          </div>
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
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)]"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--color-accent-dim)] text-[var(--color-accent)]">
          <FileIcon className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] text-[var(--color-ink)]">{name}</span>
          <span className="block truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">{file.path}</span>
        </span>
        <span className="shrink-0 text-right font-mono text-[10.5px]">
          {file.added > 0 && <span className="text-[var(--color-add)]">+{file.added}</span>}
          {file.removed > 0 && <span className="ml-1 text-[var(--color-remove)]">−{file.removed}</span>}
        </span>
      </button>
    </li>
  );
}

function Section({
  title,
  right,
  children,
}: {
  title: string;
  right?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section className="rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-3">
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
function UsageAttribution({
  client,
  sessionId,
  refreshKey,
}: {
  client: CodepilotClient;
  sessionId: string;
  refreshKey: string;
}): React.ReactElement | null {
  const [report, setReport] = useState<SessionUsageSummary | null>(null);
  const reportSessionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (reportSessionRef.current !== sessionId) {
      reportSessionRef.current = sessionId;
      setReport(null);
    }
    let alive = true;
    client
      .sessionUsage(sessionId)
      .then((r) => { if (alive) setReport(r); })
      .catch(() => { if (alive) setReport(null); });
    return () => { alive = false; };
  }, [client, sessionId, refreshKey]);

  if (!report || report.subagentRows.length === 0) return null;
  const money = (value: number | undefined) => value === undefined ? t("unpriced") : `$${value.toFixed(4)}`;
  // Same semantics as every other token surface: deriveUsageMetrics corrects
  // the provider shape (OpenAI cached_tokens ⊆ prompt_tokens would otherwise
  // double-count under a naive four-field sum).
  const tokens = (usage: SessionUsageSummary["direct"]) =>
    `${formatTokens(deriveUsageMetrics(usage).total)} ${t("tokens")}`;

  return (
    <div className="mt-2 border-t border-[var(--color-edge-subtle)] pt-2 text-[11px] text-[var(--color-ink-faint)]">
      <div>
        {t("Session")} {tokens(report)}{report.costUSD !== undefined ? ` · ${money(report.costUSD)}` : ""}
      </div>
      <div>
        {t("Direct")} {tokens(report.direct)} · {money(report.direct.costUSD)}
        {" · "}{t("Sub-agents")} {tokens(report.subagents)} · {money(report.subagents.costUSD)}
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
            {(row.teamMember ?? row.agentType ?? row.subagentSessionId ?? t("sub-agent"))}
            {row.teamRole ? `/${row.teamRole}` : ""}
            {row.model ? ` · ${row.model}` : ""}
            {` · ${tokens(row.usage)} · ${money(row.usage.costUSD)}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContextSection({
  client,
  sessionId,
  refreshKey,
}: {
  client: CodepilotClient;
  sessionId: string;
  refreshKey: string;
}): React.ReactElement | null {
  const [report, setReport] = useState<Awaited<
    ReturnType<CodepilotClient["sessionContextReport"]>
  > | null>(null);
  useEffect(() => {
    // `refreshKey` is a trigger-only dep: changing it (transcript grew / run
    // settled) re-runs the fetch so the report stays current. Read it so the
    // dependency is not flagged as unused.
    void refreshKey;
    let alive = true;
    client
      .sessionContextReport(sessionId)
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
          {report.autoCompactEnabled
            ? ` · ${t("auto-compact at")} ${(report.triggerFraction * 100).toFixed(0)}%`
            : ""}
        </div>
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
              <ProgressBar done={c.tokens} total={catTotal || 1} />
            </div>
          );
        })}
      </div>
      {deferredCats.length > 0 && (
        <div className="mt-2 border-t border-[var(--color-edge-subtle)] pt-2">
          {deferredCats.map((c) => (
            <div
              key={c.category}
              className="flex items-center justify-between text-[11px] text-[var(--color-ink-faint)]"
            >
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

/** One level of a folder shown in the preview: ".." first, then directories,
 * then files. Every row navigates inside the same modal — a folder drills down,
 * a file swaps the modal to that file's content. */
function DirectoryListing({
  entries,
  parent,
  onOpen,
  onUp,
}: {
  entries: Array<{ name: string; path: string; kind: "file" | "directory"; size?: number }>;
  /** Parent path for the ".." row; `null` at a root (no way up). */
  parent: string | null;
  onOpen(path: string): void;
  onUp(): void;
}): React.ReactElement {
  const rowClass =
    "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left font-mono text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]";
  return (
    <div>
      {parent && (
        <button type="button" className={rowClass} onClick={onUp} title={parent}>
          <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
          <span className="truncate text-[var(--color-ink-dim)]">..</span>
        </button>
      )}
      {entries.length === 0 ? (
        <div className="px-2 py-1.5 text-[12px] text-[var(--color-ink-faint)]">{t("Empty folder")}</div>
      ) : (
        entries.map((e) => (
          <button key={e.path} type="button" className={rowClass} onClick={() => onOpen(e.path)} title={e.path}>
            {e.kind === "directory" ? (
              <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
            ) : (
              <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
            )}
            <span className={`truncate ${e.kind === "directory" ? "text-[var(--color-ink)]" : "text-[var(--color-ink-dim)]"}`}>
              {e.name}
              {e.kind === "directory" ? "/" : ""}
            </span>
            {e.kind === "file" && e.size !== undefined && (
              <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-[var(--color-ink-faint)]">
                {formatBytes(e.size)}
              </span>
            )}
          </button>
        ))
      )}
    </div>
  );
}

/** In-app preview for deliverables / transcript paths (md, code, images, text).
 * A folder (`apps/web/src`) previews its listing: directories drill down, files
 * open in place, so a path link to a directory stays useful instead of EISDIR. */
export function FilePreview({
  client,
  path,
  cwd,
  onClose,
  onOpenExternally,
}: {
  client: CodepilotClient;
  path: string;
  cwd?: string;
  onClose(): void;
  onOpenExternally?: (path: string) => void;
}): React.ReactElement {
  const [payload, setPayload] = useState<
    | { kind: "file"; content: string; encoding: "utf8" | "base64"; mediaType?: string; truncated?: boolean }
    | { kind: "directory"; entries: Array<{ name: string; path: string; kind: "file" | "directory"; size?: number }> }
    | null
  >(null);
  /** Path the modal currently shows — the opened path, or wherever a folder
   * drill-down landed. Kept apart from the `path` prop so the modal can walk. */
  const [target, setTarget] = useState(path);
  // The server resolves a bare/relative name to the real workspace-relative
  // path (e.g. "subagent.ts" → "packages/core/src/subagent/subagent.ts"). Open-in-editor
  // must use THAT, not the original prop, or it joins the wrong path and the
  // host reports "Failed to open path".
  const [resolvedPath, setResolvedPath] = useState<string>(path);
  const [error, setError] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  const showFindRef = useRef(false);
  showFindRef.current = showFind;
  // This modal sits above the transcript, so its find scope is registered after
  // the layout's — ⌘F here searches the file, not the conversation.
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  useFindShortcut(openFind, payload?.kind === "file" && payload.encoding === "utf8");
  // A new target (or a reload of this one) invalidates the old match set.
  useEffect(() => setShowFind(false), [target]);
  // A fresh `path` prop (another transcript link clicked) restarts from there.
  useEffect(() => setTarget(path), [path]);

  useEffect(() => {
    let live = true;
    setPayload(null);
    setError(null);
    setResolvedPath(target);
    client
      .readWorkspace(target, cwd)
      .then((r) => {
        if (!live) return;
        if (r.path) setResolvedPath(r.path);
        if (r.kind === "directory") {
          setPayload({ kind: "directory", entries: r.entries ?? [] });
          return;
        }
        setPayload({
          kind: "file",
          content: r.content,
          encoding: r.encoding ?? "utf8",
          mediaType: r.mediaType,
          truncated: r.truncated,
        });
      })
      .catch((err) => live && setError(String(err instanceof Error ? err.message : err)));
    return () => {
      live = false;
    };
  }, [client, target, cwd]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // Find bar first: closing the whole preview on the same Escape would be a
      // surprise while the user is stepping through matches.
      if (showFindRef.current) {
        setShowFind(false);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const kind = previewKind(resolvedPath);
  const name = resolvedPath.split(/[/\\]/).pop() || resolvedPath;
  /** Parent of the shown folder, for the ".." row (`null` at a root). */
  const parent = parentPath(resolvedPath);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm sm:p-6" onClick={onClose}>
      <div
        className="relative flex max-h-full w-full max-w-4xl animate-fade-in flex-col overflow-hidden rounded-2xl border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[var(--color-edge-subtle)] px-4 py-2.5">
          {payload?.kind === "directory" ? (
            <FolderIcon className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />
          ) : (
            <FileIcon className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-[var(--color-ink)]">{name}</div>
            <div className="truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">{resolvedPath}</div>
          </div>
          <div className="ml-auto flex items-center gap-1">
            {onOpenExternally && (
              <button type="button" className="cp-icon-btn" title={t("Open in editor")} onClick={() => onOpenExternally(resolvedPath)}>
                <ExternalIcon />
              </button>
            )}
            <button type="button" className="cp-icon-btn" title={t("Close")} onClick={onClose}>
              <XIcon />
            </button>
          </div>
        </div>
        <div ref={contentRef} className="min-h-40 flex-1 overflow-auto p-4">
          {error ? (
            /ENOENT|no such file/i.test(error) ? (
              <div className="flex flex-col gap-1 text-[12.5px]">
                <span className="text-[var(--color-ink-dim)]">{t("File not found — it may have been moved or deleted since it was referenced.")}</span>
                <span className="font-mono text-[11px] text-[var(--color-ink-faint)]">{resolvedPath}</span>
              </div>
            ) : (
              <div className="text-[12.5px] text-[var(--color-remove)]">{error}</div>
            )
          ) : payload === null ? (
            <SpinnerIcon className="h-4 w-4 text-[var(--color-accent)]" />
          ) : payload.kind === "directory" ? (
            <DirectoryListing
              entries={payload.entries}
              parent={parent}
              onOpen={(p) => setTarget(p)}
              onUp={() => parent && setTarget(parent)}
            />
          ) : payload.encoding === "base64" && (kind === "image" || payload.mediaType?.startsWith("image/")) ? (
            <div className="flex justify-center">
              <img
                src={`data:${payload.mediaType ?? "image/png"};base64,${payload.content}`}
                alt={name}
                className="max-h-[70vh] max-w-full rounded-lg border border-[var(--color-edge-subtle)] object-contain"
              />
            </div>
          ) : kind === "markdown" ? (
            <Markdown text={payload.content} />
          ) : (
            <HighlightedCode
              code={payload.content}
              lang={langFromPath(resolvedPath)}
              className="overflow-x-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-3 text-[12px] leading-5 [&>pre]:m-0 [&>pre]:whitespace-pre-wrap"
              preClassName="overflow-x-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]"
            />
          )}
          {payload?.kind === "file" && payload.truncated && (
            <div className="mt-3 text-[11px] text-[var(--color-ink-faint)]">{t("Preview truncated (file larger than 512 KiB).")}</div>
          )}
        </div>
        {showFind && (
          <FindOverlay
            rootRef={contentRef}
            onClose={() => setShowFind(false)}
            placeholder={t("Find in file…")}
            focusKey={findKey}
          />
        )}
      </div>
    </div>
  );
}
