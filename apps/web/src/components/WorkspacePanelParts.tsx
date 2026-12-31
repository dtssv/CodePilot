// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { t } from "../i18n.js";
import type { CodepilotClient } from "../protocol/client.js";
import type { GitDiffController, GitDiffState } from "../state/gitDiff.js";
import type { Row } from "../state/rows.js";
import { formatToolResultForDisplay } from "../state/toolResultDisplay.js";
import { canSave, type EditorFile } from "../state/workspaceEditor.js";
import { FileIcon, FolderIcon, GitIcon, PanelRightIcon, RefreshIcon, SaveIcon, SearchIcon, TerminalIcon, XIcon } from "./Icons.js";

// CodeMirror and xterm are heavy and only needed once their panels open —
// load them on demand so the chat-only flow never pays for either.
const loadCodeEditor = () => import("./CodeEditor.js");
const loadInteractiveTerminal = () => import("./InteractiveTerminal.js");
const CodeEditor = lazy(() => loadCodeEditor().then((m) => ({ default: m.CodeEditor })));
const InteractiveTerminal = lazy(() => loadInteractiveTerminal().then((m) => ({ default: m.InteractiveTerminal })));

/** Warm the heavy editor/terminal chunks on hover or keyboard focus. */
export function preloadCodeEditor(): void {
  void loadCodeEditor().catch(() => undefined);
}
export function preloadInteractiveTerminal(): void {
  void loadInteractiveTerminal().catch(() => undefined);
}

export type WorkspaceEntry = {
  name: string;
  path: string;
  kind: "file" | "directory";
  size?: number;
};
export type WorkspaceGitSummary = {
  branch: string;
  files: Array<{ path: string; status: string }>;
};
export type WorkspaceBashRun = {
  id: string;
  command: string | undefined;
  result: Extract<Row, { kind: "tool" }>["tool"]["result"];
  status: Extract<Row, { kind: "tool" }>["tool"]["status"];
};

export function WorkspacePanelHeader({
  path,
  maximized,
  onToggleMaximize,
  terminalOpen,
  onToggleTerminal,
  onLoad,
  onClose,
}: {
  path: string;
  maximized: boolean;
  onToggleMaximize?: (() => void) | undefined;
  terminalOpen: boolean;
  onToggleTerminal(): void;
  onLoad(): void;
  onClose?: (() => void) | undefined;
}): React.ReactElement {
  return (
    <>
      <PanelHeader>
        <span className="text-[11px] font-semibold tracking-wide text-[var(--color-ink-dim)]">{t("Workspace")}</span>
        <div className="ml-auto flex items-center gap-1">
          {onToggleMaximize && (
            <HeaderButton onClick={onToggleMaximize} active={maximized} title={maximized ? t("Show chat") : t("Workspace only")}>
              <PanelRightIcon className="h-3.5 w-3.5" />
              <span className="ml-1 text-[11px]">{maximized ? t("Show chat") : t("Workspace only")}</span>
            </HeaderButton>
          )}
          <HeaderButton onClick={onToggleTerminal} active={terminalOpen} title={t("Open terminal")} prefetch={preloadInteractiveTerminal}>
            <TerminalIcon className="h-3.5 w-3.5" />
            <span className="ml-1 text-[11px]">{t("Terminal")}</span>
          </HeaderButton>
          <HeaderButton onClick={onLoad} title={t("Refresh listing")}>
            <RefreshIcon className="h-3.5 w-3.5" />
          </HeaderButton>
          {onClose && (
            <HeaderButton onClick={onClose} title={t("Close")}>
              <XIcon className="h-3.5 w-3.5" />
            </HeaderButton>
          )}
        </div>
      </PanelHeader>
      <div className="flex items-center gap-1 border-b border-[var(--color-edge-subtle)] px-3 py-1.5 font-mono text-[11px] text-[var(--color-ink-faint)]">
        <FolderIcon className="h-3 w-3 shrink-0" />
        <span className="truncate">{path}</span>
      </div>
    </>
  );
}

function PanelHeader({ children }: { children: React.ReactNode }): React.ReactElement {
  return <div className="flex h-11 shrink-0 items-center border-b border-[var(--color-edge-subtle)] px-3">{children}</div>;
}

function HeaderButton({
  onClick,
  active,
  title,
  prefetch,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  title: string;
  prefetch?: () => void;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={prefetch}
      onFocus={prefetch}
      title={title}
      aria-pressed={active}
      className={`inline-flex items-center rounded-sm border px-1.5 py-1 transition-colors ${
        active
          ? "border-[var(--color-edge-subtle)] bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
          : "border-transparent text-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
      }`}
    >
      {children}
    </button>
  );
}

export function WorkspaceSearchArea({
  client,
  path,
  cwd,
  error,
  watchError,
  onOpenFile,
  onError,
}: {
  client: CodepilotClient;
  path: string;
  cwd: string;
  error: string | null;
  watchError: string | null;
  onOpenFile(path: string, line?: number): Promise<void>;
  onError(message: string | null): void;
}): React.ReactElement {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Array<{ path: string; line: number; text: string }>>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const searchRevision = useRef(0);
  useEffect(
    () => () => {
      searchRevision.current++;
      setMatches([]);
      setSearchTruncated(false);
    },
    [],
  );

  const submit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const revision = ++searchRevision.current;
    void client
      .searchWorkspace(query, path, 100, cwd)
      .then((r) => {
        if (revision === searchRevision.current) {
          setMatches(r.matches);
          setSearchTruncated(r.truncated);
          onError(null);
        }
      })
      .catch((err) => {
        if (revision === searchRevision.current) onError(String(err));
      });
  };

  return (
    <>
      <form className="flex shrink-0 items-center gap-1.5 border-b border-[var(--color-edge-subtle)] p-2" onSubmit={submit}>
        <SearchIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("Search workspace…")}
          className="min-w-0 flex-1 rounded-sm border border-[var(--color-edge-subtle)] bg-transparent px-2 py-1 text-xs text-[var(--color-ink)] outline-none placeholder:text-[var(--color-ink-faint)] focus:border-[var(--color-ink)]"
        />
        <button
          type="submit"
          className="rounded-sm border border-[var(--color-edge-subtle)] px-2 py-0.5 text-[11px] text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
        >
          {t("Go")}
        </button>
      </form>

      {error && (
        <div className="mx-2 mt-2 shrink-0 rounded-sm border border-[var(--color-remove-dim)] bg-[var(--color-remove-dim)] px-2 py-1 text-[11px] text-[var(--color-remove)]">
          {error}
        </div>
      )}
      {watchError && (
        <div role="status" className="shrink-0 px-3 py-1 text-[11px] text-[var(--color-ink-faint)]">
          {t("Live watch unavailable; polling.")} ({watchError})
        </div>
      )}
      {searchTruncated && (
        <div role="status" className="shrink-0 px-3 py-1 text-[11px] text-[var(--color-ink-faint)]">
          {t("Search results truncated.")}
        </div>
      )}

      {matches.length > 0 && (
        <div className="max-h-28 shrink-0 overflow-auto border-b border-[var(--color-edge-subtle)]">
          {matches.map((m, i) => (
            <button
              key={`${m.path}:${m.line}:${i}`}
              type="button"
              onClick={() => void onOpenFile(m.path, m.line)}
              onMouseEnter={preloadCodeEditor}
              onFocus={preloadCodeEditor}
              className="block w-full truncate px-3 py-1 text-left transition-colors hover:bg-[var(--color-surface-raised)]"
            >
              <span className="font-mono text-[11px] text-[var(--color-ink-dim)]">
                {m.path}:{m.line}
              </span>{" "}
              <span className="text-[11px] text-[var(--color-ink-dim)]">{m.text}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export function WorkspaceGitBar({
  git,
  onLoad,
  onFileClick,
}: {
  git: WorkspaceGitSummary | null;
  onLoad(): void;
  onFileClick(path: string): void;
}): React.ReactElement {
  return (
    <>
      <button
        type="button"
        onClick={onLoad}
        className="group flex w-full items-center gap-1.5 border-b border-[var(--color-edge-subtle)] px-3 py-1.5 text-left text-[11px] text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-raised)]"
      >
        <GitIcon className="h-3 w-3 shrink-0 text-[var(--color-ink-faint)] group-hover:text-[var(--color-ink-dim)]" />
        <span className="font-mono">{git?.branch ?? t("load status")}</span>
        {git && git.files.length > 0 && (
          <span className="ml-auto rounded-sm bg-[var(--color-surface-sunken)] px-1.5 font-mono text-[11px] text-[var(--color-ink-dim)]">
            {git.files.length}
          </span>
        )}
      </button>
      {git && (
        <div className="max-h-20 shrink-0 overflow-auto border-b border-[var(--color-edge-subtle)]">
          {git.files.length ? (
            git.files.map((f) => (
              <button
                type="button"
                key={f.path}
                onClick={() => onFileClick(f.path)}
                className="group flex w-full items-center gap-1.5 px-3 py-1 text-left text-[11px] transition-colors hover:bg-[var(--color-surface-raised)]"
              >
                <span className={`shrink-0 rounded-sm px-1 font-mono ${gitStatusTone(f.status)}`}>{f.status}</span>
                <span className="truncate font-mono text-[var(--color-ink-dim)]">{f.path}</span>
              </button>
            ))
          ) : (
            <div className="px-3 py-1 text-[11px] text-[var(--color-ink-faint)]">{t("Clean")}</div>
          )}
        </div>
      )}
    </>
  );
}

export function WorkspaceGitDiffView({
  gitDiff,
  onToggleStaged,
  onClose,
  onAskAgent,
}: {
  gitDiff: GitDiffState;
  onToggleStaged(): void;
  onClose(): void;
  onAskAgent?: ((prompt: string) => void) | undefined;
}): React.ReactElement {
  return (
    <section aria-label={t("Git diff")} className="max-h-[40%] shrink-0 overflow-auto border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
      <div className="sticky top-0 flex items-center gap-2 border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-3 py-1 text-[11px] text-[var(--color-ink-dim)]">
        <FileIcon className="h-3 w-3 shrink-0" />
        <span className="truncate font-mono">{gitDiff.path}</span>
        <span className="rounded-sm bg-[var(--color-surface-hover)] px-1 text-[11px]">{gitDiff.staged ? t("staged") : t("unstaged")}</span>
        <div className="ml-auto flex shrink-0 gap-2">
          {onAskAgent && !gitDiff.loading && gitDiff.diff ? (
            <button
              type="button"
              onClick={() =>
                onAskAgent(
                  `${t("Review this diff and flag bugs or risks. Do not modify files yet.")}\n\n${gitDiff.path}\n\`\`\`diff\n${gitDiff.diff.slice(0, 8000)}\n\`\`\``,
                )
              }
              className="text-[var(--color-ink-dim)] hover:underline"
            >
              {t("Ask agent")}
            </button>
          ) : null}
          <button type="button" aria-pressed={gitDiff.staged} onClick={onToggleStaged} className="text-[var(--color-ink-dim)] hover:underline">
            {t("Toggle staged")}
          </button>
          <button type="button" aria-label={t("Close Git diff")} onClick={onClose} className="text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]">
            <XIcon className="h-3 w-3" />
          </button>
        </div>
      </div>
      {gitDiff.loading ? (
        <p role="status" className="px-3 py-2 text-[11px] text-[var(--color-ink-faint)]">
          {t("Loading diff…")}
        </p>
      ) : gitDiff.error ? (
        <p role="alert" className="px-3 py-2 text-[11px] text-[var(--color-remove)]">
          {gitDiff.error}
        </p>
      ) : (
        <>
          {gitDiff.truncated && (
            <p role="status" className="px-3 py-1 text-[11px] text-[var(--color-ink-faint)]">
              {t("Diff truncated by server.")}
            </p>
          )}
          <pre className="whitespace-pre-wrap px-3 py-2 font-mono text-[11px] leading-4 text-[var(--color-ink-dim)]">
            {gitDiff.diff || t("No $1 diff (untracked files have no Git patch).").replace("$1", gitDiff.staged ? t("staged") : t("unstaged"))}
          </pre>
        </>
      )}
    </section>
  );
}

export function WorkspaceFileTree({
  path,
  entries,
  selectedPath,
  onParent,
  onEntryClick,
}: {
  path: string;
  entries: WorkspaceEntry[];
  selectedPath: string | undefined;
  onParent(): void;
  onEntryClick(entry: WorkspaceEntry): void;
}): React.ReactElement {
  return (
    <div className="flex w-[11.5rem] shrink-0 flex-col overflow-auto border-r border-[var(--color-edge-subtle)] py-1">
      {path !== "." && (
        <button
          type="button"
          onClick={onParent}
          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-[11px] text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-raised)]"
        >
          <FolderIcon className="h-3.5 w-3.5" /> ..
        </button>
      )}
      {entries.map((e) => (
        <button
          key={e.path}
          type="button"
          onClick={() => onEntryClick(e)}
          onMouseEnter={e.kind === "file" ? preloadCodeEditor : undefined}
          onFocus={e.kind === "file" ? preloadCodeEditor : undefined}
          className={`flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--color-surface-hover)] ${
            selectedPath === e.path ? "bg-[var(--color-surface-raised)] text-[var(--color-ink)]" : "text-[var(--color-ink-dim)]"
          }`}
        >
          {e.kind === "directory" ? (
            <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-dim)]/70" />
          ) : (
            <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
          )}
          <span className="truncate">{e.name}</span>
        </button>
      ))}
    </div>
  );
}

export function WorkspaceFileEditor({
  selected,
  dirty,
  saving,
  externalChanged,
  showDiff,
  dark,
  onReload,
  onToggleDiff,
  onSave,
  onClose,
  onChange,
}: {
  selected: EditorFile;
  dirty: boolean;
  saving: boolean;
  externalChanged: boolean;
  showDiff: boolean;
  dark: boolean;
  onReload(): void;
  onToggleDiff(): void;
  onSave(): void;
  onClose(): void;
  onChange(content: string): void;
}): React.ReactElement {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-3 py-1.5 font-mono text-[11px]">
        <FileIcon className="h-3 w-3 shrink-0 text-[var(--color-ink-faint)]" />
        <span className="truncate text-[var(--color-ink)]">{selected.path}</span>
        {selected.truncated && <span className="shrink-0 text-[var(--color-warn)]">{t("(truncated — read-only)")}</span>}
        {dirty && <span className="shrink-0 rounded-sm bg-[var(--color-surface-sunken)] px-1 text-[var(--color-ink-dim)]">{t("modified")}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {externalChanged && <span className="text-[var(--color-remove)]">{t("changed externally")}</span>}
          <button type="button" disabled={saving} onClick={onReload} className="text-[var(--color-ink-dim)] hover:text-[var(--color-ink)] disabled:opacity-40">
            {t("Reload")}
          </button>
          {dirty && (
            <>
              <button type="button" onClick={onToggleDiff} className="text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]">
                {showDiff ? t("Hide diff") : t("Diff")}
              </button>
              <button
                type="button"
                disabled={!canSave(selected, saving, externalChanged)}
                onClick={onSave}
                title={t("Save changes")}
                className="flex items-center gap-1 text-[var(--color-ink-dim)] hover:underline disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:no-underline"
              >
                <SaveIcon className="h-3 w-3" />
                {saving ? t("Saving…") : t("Save")}
              </button>
            </>
          )}
          <button type="button" aria-label={t("Close file")} onClick={onClose} className="text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]">
            <XIcon className="h-3 w-3" />
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 overflow-hidden text-[12px] leading-5">
        {showDiff && (
          <pre className="shrink-0 overflow-auto border-r border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2 font-mono text-[11px] text-[var(--color-ink-dim)]">
            {selected.original === selected.content ? t("No changes") : `--- original\n+++ edited\n${selected.content}`}
          </pre>
        )}
        <div aria-label={t("File editor")} className="min-w-0 flex-1 overflow-hidden">
          <Suspense fallback={<pre className="h-full overflow-auto p-3 font-mono text-[12px] text-[var(--color-ink-dim)]">{selected.content}</pre>}>
            <CodeEditor
              path={selected.path}
              value={selected.content}
              readOnly={selected.truncated || saving}
              dark={dark}
              onChange={onChange}
              line={selected.line}
            />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

export function WorkspaceEmptyEditor(): React.ReactElement {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
      <FileIcon className="h-8 w-8 text-[var(--color-ink-faint)]" />
      <p className="text-[12px] text-[var(--color-ink-dim)]">{t("Select a file to preview and edit")}</p>
      <p className="text-[11px] text-[var(--color-ink-faint)]">{t("Files the agent creates or edits show up here.")}</p>
    </div>
  );
}

export function WorkspaceFileArea({
  path,
  entries,
  selected,
  gitDiff,
  dirty,
  saving,
  externalChanged,
  showDiff,
  dark,
  diffController,
  onParent,
  onEntryClick,
  onOpenFile,
  onToggleStaged,
  onSave,
  onCloseSelected,
  onToggleDiff,
  onChangeContent,
  onAskAgent,
}: {
  path: string;
  entries: WorkspaceEntry[];
  selected: EditorFile | null;
  gitDiff: GitDiffState | null;
  dirty: boolean;
  saving: boolean;
  externalChanged: boolean;
  showDiff: boolean;
  dark: boolean;
  diffController: GitDiffController;
  onParent(): void;
  onEntryClick(entry: WorkspaceEntry): void;
  onOpenFile(path: string, line?: number): Promise<void>;
  onToggleStaged(): void;
  onSave(): void;
  onCloseSelected(): void;
  onToggleDiff(): void;
  onChangeContent(content: string): void;
  onAskAgent?: ((prompt: string) => void) | undefined;
}): React.ReactElement {
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <WorkspaceFileTree path={path} entries={entries} selectedPath={selected?.path} onParent={onParent} onEntryClick={onEntryClick} />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--color-surface-sunken)]">
        {gitDiff !== null && (
          <WorkspaceGitDiffView gitDiff={gitDiff} onToggleStaged={onToggleStaged} onClose={() => diffController.close()} onAskAgent={onAskAgent} />
        )}

        {selected ? (
          <WorkspaceFileEditor
            selected={selected}
            dirty={dirty}
            saving={saving}
            externalChanged={externalChanged}
            showDiff={showDiff}
            dark={dark}
            onReload={() => void onOpenFile(selected.path, selected.line)}
            onToggleDiff={onToggleDiff}
            onSave={onSave}
            onClose={onCloseSelected}
            onChange={onChangeContent}
          />
        ) : (
          <WorkspaceEmptyEditor />
        )}
      </div>
    </div>
  );
}

export function WorkspaceTerminalDock({
  client,
  cwd,
  connected,
  terminalTab,
  bashRuns,
  onTerminalTabChange,
  onClose,
}: {
  client: CodepilotClient;
  cwd: string;
  connected: boolean;
  terminalTab: "pty" | "bash";
  bashRuns: WorkspaceBashRun[];
  onTerminalTabChange(tab: "pty" | "bash"): void;
  onClose(): void;
}): React.ReactElement {
  return (
    <div className="flex h-[min(38vh,22rem)] shrink-0 flex-col border-t border-[var(--color-edge-subtle)]">
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-2 py-1">
        <button
          type="button"
          className={
            terminalTab === "pty"
              ? "rounded-sm px-2 py-0.5 text-[11px] font-medium text-[var(--color-ink-dim)]"
              : "rounded-sm px-2 py-0.5 text-[11px] text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
          }
          onClick={() => onTerminalTabChange("pty")}
        >
          {t("Terminal")}
        </button>
        <button
          type="button"
          className={
            terminalTab === "bash"
              ? "rounded-sm px-2 py-0.5 text-[11px] font-medium text-[var(--color-ink-dim)]"
              : "rounded-sm px-2 py-0.5 text-[11px] text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
          }
          onClick={() => onTerminalTabChange("bash")}
        >
          {t("Agent bash")}
        </button>
        <button
          type="button"
          className="ml-auto rounded-sm p-1 text-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
          title={t("Close")}
          onClick={onClose}
        >
          <XIcon className="h-3 w-3" />
        </button>
      </div>
      <div className={terminalTab === "pty" ? "min-h-0 flex-1" : "hidden"}>
        <Suspense fallback={<div className="flex h-full items-center justify-center text-[11px] text-[var(--color-ink-faint)]">{t("Loading…")}</div>}>
          <InteractiveTerminal client={client} cwd={cwd} connected={connected} />
        </Suspense>
      </div>
      {terminalTab === "pty" ? null : (
        <div className="min-h-0 flex-1 overflow-auto bg-[var(--color-surface-sunken)] p-3 font-mono text-[11px]">
          <div className="mb-1 flex items-center gap-1.5 text-[var(--color-ink-faint)]">
            <TerminalIcon className="h-3 w-3" />
            <span>{t("Bash tool output")}</span>
          </div>
          {bashRuns.length === 0 ? (
            <p className="text-[11px] leading-4 text-[var(--color-ink-faint)]">
              {t(
                "This panel mirrors commands the agent runs with the bash tool. It is not an interactive terminal — ask the agent to run a command, then output appears here.",
              )}
            </p>
          ) : (
            <div className="space-y-2">
              {bashRuns.map((run) => {
                const display = formatToolResultForDisplay(run.result, {
                  status: run.status,
                  translate: t,
                });
                const interrupted = display.kind === "interrupted";
                return (
                  <div key={run.id} className="rounded-sm border border-[var(--color-edge-subtle)]/60 p-1.5">
                    {run.command && <div className="whitespace-pre-wrap text-[var(--color-ink-dim)]">$ {run.command}</div>}
                    {run.status === "running" && <div className="text-[var(--color-ink-faint)]">{t("… running")}</div>}
                    {run.result !== undefined ? (
                      <div
                        className={`mt-0.5 whitespace-pre-wrap ${
                          interrupted ? "text-[var(--color-ink-dim)]" : run.status === "error" ? "text-[var(--color-remove)]" : "text-[var(--color-add)]"
                        }`}
                      >
                        {display.text}
                      </div>
                    ) : run.status !== "running" ? (
                      <div className="text-[var(--color-ink-faint)]">{t("(no output)")}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Color class for a two-letter git status code (M / A / D / ??…). */
function gitStatusTone(status: string): string {
  const c = status.trim()[0] ?? "";
  if (c === "M") return "bg-[var(--color-warn-dim)] text-[var(--color-warn)]";
  if (c === "A" || c === "?") return "bg-[var(--color-add-dim)] text-[var(--color-add)]";
  if (c === "D") return "bg-[var(--color-remove-dim)] text-[var(--color-remove)]";
  return "bg-[var(--color-surface-hover)] text-[var(--color-ink-dim)]";
}
