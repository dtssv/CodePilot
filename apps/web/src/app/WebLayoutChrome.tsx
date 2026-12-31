import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Composer, ThemeToggle, WorkspaceSessionNav } from "../components/Chrome.js";
import { CommandPalette, type PaletteCommand } from "../components/CommandPalette.js";
import { FeatureMenu } from "../components/FeatureMenu.js";
import { FindOverlay } from "../components/FindOverlay.js";
import { FolderIcon, GitIcon, GlobeIcon, ListIcon, LogoMark, PanelRightIcon, RocketIcon, SidebarIcon, WrenchIcon } from "../components/Icons.js";
import { LazyFeatureDialogHost } from "../components/LazyFeatureDialog.js";
import { preload } from "../components/preload.js";
import { Transcript } from "../components/Transcript.js";
import { TranscriptSearchContext } from "../components/transcript/contexts.js";
import { t } from "../i18n.js";
import { describeError } from "../protocol/client.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";
import { detectTailInterrupted } from "../state/selectors.js";
import type { Surface } from "../surface.js";
import type { AgentBrowserPanelView } from "./browserIntegration.js";
import { ChatEmpty } from "./ChatEmpty.js";
import { fillComposer, openResolvedPath } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { ProjectTrustBanner } from "./ProjectTrustBanner.js";
import { openNewWorkspaceFor, resumeSessionInWorkspace } from "./paletteCommands.js";
import { ReconnectBanner } from "./ReconnectBanner.js";
import { useComposer } from "./useComposer.js";

const loadBrowserPanel = () => import("../components/BrowserPanel.js");
const loadAgentBrowserPanel = () => import("../components/AgentBrowserPanel.js");
const loadFilePreview = () => import("../components/FilePreview.js");
const loadGitPanel = () => import("../components/GitPanel.js");
const loadSettingsPanel = () => import("../components/SettingsPanel.js");
const loadTrajectoryPanel = () => import("../components/TrajectoryPanel.js");
const loadWorkspacePanel = () => import("../components/WorkspacePanel.js");
const loadPluginUiPanelStack = () => import("../components/PluginUiPanel.js");
const BrowserPanel = lazy(() => loadBrowserPanel().then((m) => ({ default: m.BrowserPanel })));
const AgentBrowserPanel = lazy(() => loadAgentBrowserPanel().then((m) => ({ default: m.AgentBrowserPanel })));
const FilePreview = lazy(() => loadFilePreview().then((m) => ({ default: m.FilePreview })));
const GitPanel = lazy(() => loadGitPanel().then((m) => ({ default: m.GitPanel })));
const SettingsPanel = lazy(() => loadSettingsPanel().then((m) => ({ default: m.SettingsPanel })));
const TrajectoryPanel = lazy(() => loadTrajectoryPanel().then((m) => ({ default: m.TrajectoryPanel })));
const WorkspacePanel = lazy(() => loadWorkspacePanel().then((m) => ({ default: m.WorkspacePanel })));
const PluginUiPanelStack = lazy(() => loadPluginUiPanelStack().then((m) => ({ default: m.PluginUiPanelStack })));
const preloadSettingsPanel = (): void => preload(loadSettingsPanel);
const preloadGitPanel = (): void => preload(loadGitPanel);
const preloadTrajectoryPanel = (): void => preload(loadTrajectoryPanel);
const preloadWorkspacePanel = (): void => preload(loadWorkspacePanel);

type WebCp = LayoutProps["cp"];

interface WebSidebarProps {
  cp: WebCp;
  surface: Surface;
  connected: boolean;
  canPickWorkspace: boolean;
  theme: LayoutProps["theme"];
  themePreference: LayoutProps["themePreference"];
  toggleTheme: LayoutProps["toggleTheme"];
  onSwitch(): void;
  setShowSettings(open: boolean): void;
}

export function WebSidebar({
  cp,
  surface,
  connected,
  canPickWorkspace,
  theme,
  themePreference,
  toggleTheme,
  onSwitch,
  setShowSettings,
}: WebSidebarProps): React.ReactElement {
  const { state } = cp;
  const running = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const s of state.sessions) if (s.running === true) map[s.id] = true;
    if (state.sessionId && state.status !== "idle") map[state.sessionId] = true;
    return map;
  }, [state.sessions, state.sessionId, state.status]);
  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
      {surface.desktop && window.codepilotDesktop?.platform === "darwin" && <div className="h-10 shrink-0 [-webkit-app-region:drag]" />}
      <div className={`flex h-12 shrink-0 items-center gap-2 px-3 ${surface.desktop ? "[-webkit-app-region:drag]" : ""}`}>
        <LogoMark size={24} />
        <span className="text-[13px] font-semibold tracking-tight text-[var(--color-ink)]">CodePilot</span>
      </div>

      <WorkspaceSessionNav
        workspaces={cp.workspaces}
        sessions={state.sessions}
        waiting={state.waiting}
        running={running}
        activeCwd={state.cwd}
        activeSessionId={state.sessionId}
        connected={connected}
        newLabel={t("New chat")}
        emptyText={t("No saved sessions yet.")}
        canOpenNewWorkspace={canPickWorkspace}
        primaryNav={<FeatureMenu disabled={!connected} />}
        onOpenWorkspace={(ws) => void cp.openWorkspace(ws)}
        onCloseWorkspace={(ws) => void cp.closeWorkspace(ws)}
        onOpenNewWorkspace={() => void openNewWorkspaceFor(cp, canPickWorkspace)}
        onNewSession={() => {
          if (!state.cwd) {
            cp.notify(t("Select a workspace first, or open a new one."));
            return;
          }
          void cp.newSession();
        }}
        onResumeSession={(id, cwd) => void resumeSessionInWorkspace(cp, id, cwd)}
        onPinSession={(id, pinned) => void cp.pinSession(id, pinned)}
        onSearchSessions={(q) => cp.searchSessions(q)}
        onArchiveSession={(id, archived) => void cp.archiveSession(id, archived)}
      />
      <div className="flex items-center gap-1 border-t border-[var(--color-edge-subtle)] px-3 py-2">
        <button
          type="button"
          className="cp-btn-ghost flex items-center gap-1 py-1 text-[12px]"
          onClick={() => setShowSettings(true)}
          onMouseEnter={preloadSettingsPanel}
          onFocus={preloadSettingsPanel}
          disabled={!connected}
          title={t("Settings")}
        >
          <WrenchIcon className="h-3.5 w-3.5" />
          {t("Settings")}
        </button>
        <div className="ml-auto flex items-center">
          <button type="button" className="cp-icon-btn" onClick={onSwitch} title={t("Agent view")}>
            <RocketIcon className="h-4 w-4" />
          </button>
          <ThemeToggle theme={theme} preference={themePreference} onToggle={toggleTheme} />
        </div>
      </div>
    </aside>
  );
}

interface WebMainHeaderProps {
  cp: WebCp;
  surface: Surface;
  showSidebar: boolean;
  showTrajectory: boolean;
  showGit: boolean;
  showWorkspace: boolean;
  agentBrowserOpen: boolean;
  agentBrowserActive: boolean;
  setShowSidebar(update: React.SetStateAction<boolean>): void;
  setShowTrajectory(update: React.SetStateAction<boolean>): void;
  setShowWorkspace(update: React.SetStateAction<boolean>): void;
  setWorkspaceMax(update: React.SetStateAction<boolean>): void;
  setShowGit(update: React.SetStateAction<boolean>): void;
  setBrowserUrl(update: React.SetStateAction<string | null>): void;
  toggleAgentBrowser(): void;
}

export function WebMainHeader({
  cp,
  surface,
  showSidebar,
  showTrajectory,
  showGit,
  showWorkspace,
  agentBrowserOpen,
  agentBrowserActive,
  setShowSidebar,
  setShowTrajectory,
  setShowWorkspace,
  setWorkspaceMax,
  setShowGit,
  setBrowserUrl,
  toggleAgentBrowser,
}: WebMainHeaderProps): React.ReactElement {
  const { state } = cp;
  const activeSession = state.sessions.find((s) => s.id === state.sessionId);
  const title = activeSession?.title;
  const running = state.status !== "idle" || activeSession?.running === true;
  return (
    <>
      {!showSidebar && surface.desktop && window.codepilotDesktop?.platform === "darwin" && <div className="h-10 shrink-0 [-webkit-app-region:drag]" />}
      <header
        className={`flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 ${surface.desktop ? "[-webkit-app-region:drag]" : ""}`}
      >
        <button type="button" className="cp-icon-btn [-webkit-app-region:no-drag]" onClick={() => setShowSidebar((v) => !v)} title={t("Sessions")}>
          <SidebarIcon className="h-4 w-4" />
        </button>
        <span className="min-w-0 select-text truncate text-[13px] font-medium text-[var(--color-ink)] [-webkit-app-region:no-drag]">
          {title || (state.sessionId ? state.sessionId : t("New chat"))}
        </span>
        {running && (
          <span
            className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-[var(--color-accent)] border-t-transparent [-webkit-app-region:no-drag]"
            title={t("Running")}
            aria-label={t("Running")}
          />
        )}
        {state.cwd && (
          <span className="cp-chip hidden max-w-64 select-text truncate md:inline-flex [-webkit-app-region:no-drag]" title={state.cwd}>
            <FolderIcon className="h-3 w-3" />
            {state.cwd}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5 [-webkit-app-region:no-drag]">
          {surface.desktop && (
            <button
              type="button"
              className={`cp-icon-btn relative ${agentBrowserActive ? "text-[var(--color-accent)]" : ""}`}
              aria-pressed={agentBrowserOpen}
              aria-label={t("Browser")}
              onClick={toggleAgentBrowser}
              title={agentBrowserActive ? t("Agent is controlling this browser") : agentBrowserOpen ? t("Hide browser") : t("Open browser")}
              disabled={!state.sessionId}
            >
              <GlobeIcon className="h-4 w-4" />
              {agentBrowserActive && <span aria-hidden="true" className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />}
            </button>
          )}
          <button
            type="button"
            className="cp-icon-btn"
            aria-pressed={showTrajectory}
            onMouseEnter={preloadTrajectoryPanel}
            onFocus={preloadTrajectoryPanel}
            onClick={() => {
              setShowTrajectory((v) => !v);
              setShowWorkspace(false);
              setShowGit(false);
              setBrowserUrl(null);
            }}
            title={t("Trajectory")}
            disabled={!state.sessionId}
          >
            <ListIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            aria-pressed={showGit}
            onMouseEnter={preloadGitPanel}
            onFocus={preloadGitPanel}
            onClick={() => {
              setShowGit((v) => !v);
              setShowWorkspace(false);
              setShowTrajectory(false);
              setBrowserUrl(null);
            }}
            title={t("Git")}
            disabled={!state.cwd}
          >
            <GitIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            aria-pressed={showWorkspace}
            onMouseEnter={preloadWorkspacePanel}
            onFocus={preloadWorkspacePanel}
            onClick={() => {
              setShowWorkspace((v) => !v);
              setWorkspaceMax(false);
              setShowTrajectory(false);
              setShowGit(false);
              setBrowserUrl(null);
            }}
            title={t("Files")}
            disabled={!state.cwd}
          >
            <PanelRightIcon className="h-4 w-4" />
          </button>
        </div>
      </header>
    </>
  );
}

interface WebMainContentProps {
  cp: WebCp;
  autoTrust?: boolean;
  connected: boolean;
  showFind: boolean;
  findKey: number;
  findRootRef: React.RefObject<HTMLDivElement>;
  findSearch: { query: string; caseSensitive: boolean } | undefined;
  onFindQuery(query: string, caseSensitive: boolean): void;
  onCloseFind(): void;
  scrollRef: (el: HTMLDivElement | null) => void;
  scrollElRef: React.RefObject<HTMLDivElement | null>;
  draft: string;
  setDraft(v: string): void;
  canPickWorkspace: boolean;
  fetchWorkspaceImage(path: string): Promise<{ mediaType: string; base64: string } | null>;
  fetchHistoryMedia(mediaId: string): Promise<{ mediaType: string; base64: string } | null>;
  resolveWorkspacePath(path: string): ReturnType<typeof resolveWorkspacePathCached>;
  setPreview(path: string | null): void;
  composer: ReturnType<typeof useComposer>;
}

export function WebMainContent({
  cp,
  autoTrust = false,
  connected,
  showFind,
  findKey,
  findRootRef,
  findSearch,
  onFindQuery,
  onCloseFind,
  scrollRef,
  scrollElRef,
  draft,
  setDraft,
  canPickWorkspace,
  fetchWorkspaceImage,
  fetchHistoryMedia,
  resolveWorkspacePath,
  setPreview,
  composer,
}: WebMainContentProps): React.ReactElement {
  const { state } = cp;
  return (
    <>
      <div key={state.sessionId ?? "none"} ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={findRootRef} className="mx-auto w-full max-w-3xl px-5 py-6">
          {state.rows.length === 0 && !state.permission && !state.question && state.status === "idle" ? (
            <ChatEmpty
              hasSession={!!state.sessionId}
              hasWorkspace={!!state.cwd}
              canOpenWorkspace={canPickWorkspace}
              onOpenWorkspace={() => void openNewWorkspaceFor(cp, canPickWorkspace)}
              onPick={(p) => setDraft(p)}
            />
          ) : (
            <TranscriptSearchContext.Provider value={findSearch}>
              <Transcript
                rows={state.rows}
                subagents={state.subagents}
                sessionId={state.sessionId}
                revealAll={showFind}
                scrollContainerRef={scrollElRef}
                status={state.status}
                activity={state.activity}
                plan={state.plan}
                permission={state.permission}
                permissions={state.permissions}
                question={state.question}
                onDecide={(d, requestId) => void cp.decidePermission(d, requestId)}
                onAnswer={(a) => void cp.answerQuestion(a)}
                onRetry={() => void cp.retryLast()}
                onForkUserMessage={(id) => void cp.forkAtUserMessage(id)}
                onEditUserMessage={(id, text) => {
                  void cp.forkAtUserMessage(id, { before: true }).then((ok) => {
                    if (ok) fillComposer(setDraft, text);
                  });
                }}
                onUndoUserTurn={() => void cp.undoFileEdit()}
                onOpenPath={setPreview}
                fetchWorkspaceImage={fetchWorkspaceImage}
                fetchHistoryMedia={fetchHistoryMedia}
                resolveWorkspacePath={resolveWorkspacePath}
                onAddToChat={(text) => {
                  const quote = text
                    .split("\n")
                    .map((l) => `> ${l}`)
                    .join("\n");
                  setDraft(draft.trim() ? `${draft.trim()}\n\n${quote}` : quote);
                }}
              />
            </TranscriptSearchContext.Provider>
          )}
        </div>
      </div>

      <div className="shrink-0 px-5 pb-4">
        <div data-cp-composer className="mx-auto w-full max-w-3xl">
          {state.pluginUi && Object.keys(state.pluginUi).length > 0 && (
            <Suspense fallback={null}>
              <PluginUiPanelStack
                panels={state.pluginUi}
                postEvent={(plugin, panelId, event) => {
                  if (!state.sessionId) return;
                  void cp.client.sessionPluginUiEvent(state.sessionId, plugin, panelId, event).catch(() => {});
                }}
              />
            </Suspense>
          )}
          <ProjectTrustBanner cp={cp} autoTrust={autoTrust} />
          <ReconnectBanner cp={cp} />
          {connected && state.status === "idle" && !state.permission && !state.question && detectTailInterrupted(state.rows) && (
            <div className="mb-2 flex items-center gap-2 rounded-sm bg-[var(--color-warn-dim)] px-3 py-1.5 text-[12px] text-[var(--color-warn)]">
              <span className="min-w-0 flex-1">{t("The previous task was interrupted (service restarted).")}</span>
              <button type="button" className="cp-btn-primary shrink-0 px-2.5 py-0.5 text-[11px]" onClick={() => void cp.send(t("Continue"), [], [])}>
                {t("Continue task")}
              </button>
            </div>
          )}
          <Composer {...composer} />
        </div>
      </div>
      {showFind && (
        <FindOverlay rootRef={findRootRef} onClose={onCloseFind} placeholder={t("Find in conversation…")} focusKey={findKey} onQueryChange={onFindQuery} />
      )}
    </>
  );
}

interface WebSidePanelsProps {
  cp: WebCp;
  surface: Surface;
  connected: boolean;
  showTrajectory: boolean;
  showWorkspace: boolean;
  workspaceMax: boolean;
  showGit: boolean;
  browserUrl: string | null;
  agentBrowserPanels: AgentBrowserPanelView[];
  preview: string | null;
  setPreview(path: string | null): void;
  setShowTrajectory(update: React.SetStateAction<boolean>): void;
  setShowWorkspace(update: React.SetStateAction<boolean>): void;
  setWorkspaceMax(update: React.SetStateAction<boolean>): void;
  setShowGit(update: React.SetStateAction<boolean>): void;
  setBrowserUrl(update: React.SetStateAction<string | null>): void;
  closeAgentBrowser(sessionId: string): void;
  stopAgentBrowser(sessionId: string): void;
}

export function WebSidePanels({
  cp,
  surface,
  connected,
  showTrajectory,
  showWorkspace,
  workspaceMax,
  showGit,
  browserUrl,
  agentBrowserPanels,
  preview,
  setPreview,
  setShowTrajectory,
  setShowWorkspace,
  setWorkspaceMax,
  setShowGit,
  setBrowserUrl,
  closeAgentBrowser,
  stopAgentBrowser,
}: WebSidePanelsProps): React.ReactElement {
  const { state } = cp;
  const handoffPrompt = (prompt: string): void => {
    const run = state.sessionId ? cp.send(prompt) : cp.startTask(prompt);
    void run.catch((err: unknown) => {
      cp.notify(describeError(err));
    });
  };
  return (
    <>
      {connected && showTrajectory && state.sessionId && (
        <Suspense fallback={null}>
          <TrajectoryPanel
            key={state.sessionId}
            rows={state.rows}
            sessionId={state.sessionId}
            cwd={state.cwd}
            usage={state.usage}
            {...(state.touchedFiles !== undefined ? { filesTouched: state.touchedFiles } : {})}
            onClose={() => setShowTrajectory(false)}
            onOpenPath={setPreview}
          />
        </Suspense>
      )}
      {connected && showWorkspace && state.cwd && (
        <Suspense fallback={null}>
          <WorkspacePanel
            client={cp.client}
            cwd={state.cwd}
            connected={connected}
            rows={state.rows}
            maximized={workspaceMax}
            onToggleMaximize={() => setWorkspaceMax((v) => !v)}
            onClose={() => {
              setShowWorkspace(false);
              setWorkspaceMax(false);
            }}
            onHandoff={handoffPrompt}
          />
        </Suspense>
      )}
      {connected && showGit && state.cwd && (
        <Suspense fallback={null}>
          <GitPanel client={cp.client} cwd={state.cwd} sessionId={state.sessionId} onClose={() => setShowGit(false)} onHandoff={handoffPrompt} />
        </Suspense>
      )}
      {browserUrl && (
        <Suspense fallback={null}>
          <BrowserPanel
            url={browserUrl}
            onClose={() => setBrowserUrl(null)}
            onOpenExternally={window.codepilotDesktop ? (u) => window.open(u, "_blank", "noopener,noreferrer") : undefined}
          />
        </Suspense>
      )}
      {surface.desktop &&
        agentBrowserPanels.map((panel) => (
          <Suspense key={panel.sessionId} fallback={null}>
            <AgentBrowserPanel
              open={panel.open}
              active={panel.active}
              onClose={() => closeAgentBrowser(panel.sessionId)}
              onStop={() => stopAgentBrowser(panel.sessionId)}
              container={panel.container}
            />
          </Suspense>
        ))}
      {preview && (
        <Suspense fallback={null}>
          <FilePreview
            client={cp.client}
            path={preview}
            cwd={state.cwd}
            onClose={() => setPreview(null)}
            onOpenExternally={window.codepilotDesktop ? (p) => void openResolvedPath(cp.client, state.cwd, p) : undefined}
          />
        </Suspense>
      )}
    </>
  );
}

interface WebDialogsProps {
  cp: WebCp;
  showPalette: boolean;
  paletteCommands: PaletteCommand[];
  setShowPalette(update: React.SetStateAction<boolean>): void;
  showSettings: boolean;
  setShowSettings(open: boolean): void;
  themePreference: LayoutProps["themePreference"];
  setThemePersist: LayoutProps["setThemePersist"];
  themeName: LayoutProps["themeName"];
  setThemeNamePersist: LayoutProps["setThemeNamePersist"];
  setLocalePersist: LayoutProps["setLocalePersist"];
  panelPosition: LayoutProps["panelPosition"];
  setPanelPosition: LayoutProps["setPanelPosition"];
  layout: LayoutProps["layout"];
  switchLayout: LayoutProps["switchLayout"];
  setDraft(v: string): void;
}

export function WebDialogs({
  cp,
  showPalette,
  paletteCommands,
  setShowPalette,
  showSettings,
  setShowSettings,
  themePreference,
  setThemePersist,
  themeName,
  setThemeNamePersist,
  setLocalePersist,
  panelPosition,
  setPanelPosition,
  layout,
  switchLayout,
  setDraft,
}: WebDialogsProps): React.ReactElement {
  const [settingsMounted, setSettingsMounted] = useState(showSettings);
  useEffect(() => {
    if (showSettings) setSettingsMounted(true);
  }, [showSettings]);
  return (
    <>
      {(showSettings || settingsMounted) && (
        <Suspense fallback={null}>
          <SettingsPanel
            cp={cp}
            open={showSettings}
            onClose={() => setShowSettings(false)}
            themePreference={themePreference}
            onTheme={setThemePersist}
            themeName={themeName}
            onThemeName={setThemeNamePersist}
            onLocale={setLocalePersist}
            panelPosition={panelPosition}
            onPanelPosition={setPanelPosition}
            layout={layout}
            onLayout={switchLayout}
            onComposePrompt={(text) => {
              setDraft(text);
              setShowSettings(false);
            }}
          />
        </Suspense>
      )}
      <LazyFeatureDialogHost
        cp={cp}
        themePreference={themePreference}
        onTheme={setThemePersist}
        themeName={themeName}
        onThemeName={setThemeNamePersist}
        onLocale={setLocalePersist}
        panelPosition={panelPosition}
        onPanelPosition={setPanelPosition}
        layout={layout}
        onLayout={switchLayout}
        onComposePrompt={(text) => setDraft(text)}
      />
      {showPalette && <CommandPalette commands={paletteCommands} onClose={() => setShowPalette(false)} />}
    </>
  );
}
