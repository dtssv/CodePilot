import type { BrowserHostController } from "../browser/controller.js";
import { FilePreview } from "../components/AgentView.js";
import { BrowserPanel } from "../components/BrowserPanel.js";
import { AgentBrowserPanel } from "../components/AgentBrowserPanel.js";
import { Composer, ThemeToggle, WorkspaceSessionNav } from "../components/Chrome.js";
import { CommandPalette, type PaletteCommand } from "../components/CommandPalette.js";
import { FeatureDialogHost } from "../components/FeatureDialog.js";
import { FeatureMenu } from "../components/FeatureMenu.js";
import { FindOverlay } from "../components/FindOverlay.js";
import { GitPanel } from "../components/GitPanel.js";
import { FolderIcon, GitIcon, ListIcon, LogoMark, PanelRightIcon, RocketIcon, SidebarIcon, WrenchIcon } from "../components/Icons.js";
import { SettingsPanel } from "../components/SettingsPanel.js";
import { TrajectoryPanel } from "../components/TrajectoryPanel.js";
import { PluginUiPanelStack } from "../components/PluginUiPanel.js";
import { Transcript } from "../components/Transcript.js";
import { TranscriptSearchContext } from "../components/transcript/contexts.js";
import { WorkspacePanel } from "../components/WorkspacePanel.js";
import { t } from "../i18n.js";
import { parseReference } from "../state/paths.js";
import { detectTailInterrupted } from "../state/selectors.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";
import type { Surface } from "../surface.js";
import { ChatEmpty } from "./ChatEmpty.js";
import { fillComposer, openResolvedPath } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { openNewWorkspaceFor, resumeSessionInWorkspace } from "./paletteCommands.js";
import { ProjectTrustBanner } from "./ProjectTrustBanner.js";
import { ReconnectBanner } from "./ReconnectBanner.js";
import { useComposer } from "./useComposer.js";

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
  setShowSidebar(update: React.SetStateAction<boolean>): void;
  setShowTrajectory(update: React.SetStateAction<boolean>): void;
  setShowWorkspace(update: React.SetStateAction<boolean>): void;
  setWorkspaceMax(update: React.SetStateAction<boolean>): void;
  setShowGit(update: React.SetStateAction<boolean>): void;
  setBrowserUrl(update: React.SetStateAction<string | null>): void;
}

export function WebMainHeader({
  cp,
  surface,
  showSidebar,
  showTrajectory,
  showGit,
  showWorkspace,
  setShowSidebar,
  setShowTrajectory,
  setShowWorkspace,
  setWorkspaceMax,
  setShowGit,
  setBrowserUrl,
}: WebMainHeaderProps): React.ReactElement {
  const { state } = cp;
  const title = state.sessions.find((s) => s.id === state.sessionId)?.title;
  return (
    <>
      {!showSidebar && surface.desktop && window.codepilotDesktop?.platform === "darwin" && <div className="h-10 shrink-0 [-webkit-app-region:drag]" />}
      <header
        className={`flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 ${surface.desktop ? "[-webkit-app-region:drag]" : ""}`}
      >
        <button type="button" className="cp-icon-btn [-webkit-app-region:no-drag]" onClick={() => setShowSidebar((v) => !v)} title={t("Sessions")}>
          <SidebarIcon className="h-4 w-4" />
        </button>
        <span className="min-w-0 truncate text-[13px] font-medium text-[var(--color-ink)]">{title || (state.sessionId ? state.sessionId : t("New chat"))}</span>
        {state.cwd && (
          <span className="cp-chip hidden max-w-64 truncate md:inline-flex" title={state.cwd}>
            <FolderIcon className="h-3 w-3" />
            {state.cwd}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5 [-webkit-app-region:no-drag]">
          <button
            type="button"
            className="cp-icon-btn"
            aria-pressed={showTrajectory}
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
  resolveWorkspacePath(path: string): ReturnType<typeof resolveWorkspacePathCached>;
  setPreview(path: string | null): void;
  composer: ReturnType<typeof useComposer>;
}

export function WebMainContent({
  cp,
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
                onOpenPath={(p) => setPreview(parseReference(p).path)}
                fetchWorkspaceImage={fetchWorkspaceImage}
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
            <PluginUiPanelStack
              panels={state.pluginUi}
              postEvent={(plugin, panelId, event) => {
                if (!state.sessionId) return;
                void cp.client.sessionPluginUiEvent(state.sessionId, plugin, panelId, event).catch(() => {});
              }}
            />
          )}
          <ProjectTrustBanner cp={cp} />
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
  agentBrowserOpen: boolean;
  agentBrowserContainerRef: React.RefObject<HTMLDivElement>;
  browserHostRef: React.RefObject<BrowserHostController | null>;
  preview: string | null;
  setPreview(path: string | null): void;
  setShowTrajectory(update: React.SetStateAction<boolean>): void;
  setShowWorkspace(update: React.SetStateAction<boolean>): void;
  setWorkspaceMax(update: React.SetStateAction<boolean>): void;
  setShowGit(update: React.SetStateAction<boolean>): void;
  setBrowserUrl(update: React.SetStateAction<string | null>): void;
  setAgentBrowserOpen(update: React.SetStateAction<boolean>): void;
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
  agentBrowserOpen,
  agentBrowserContainerRef,
  browserHostRef,
  preview,
  setPreview,
  setShowTrajectory,
  setShowWorkspace,
  setWorkspaceMax,
  setShowGit,
  setBrowserUrl,
  setAgentBrowserOpen,
}: WebSidePanelsProps): React.ReactElement {
  const { state } = cp;
  return (
    <>
      {connected && showTrajectory && state.sessionId && (
        <TrajectoryPanel
          key={state.sessionId}
          rows={state.rows}
          sessionId={state.sessionId}
          usage={state.usage}
          {...(state.touchedFiles !== undefined ? { filesTouched: state.touchedFiles } : {})}
          onClose={() => setShowTrajectory(false)}
          onOpenPath={(p) => setPreview(parseReference(p).path)}
        />
      )}
      {connected && showWorkspace && state.cwd && (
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
        />
      )}
      {connected && showGit && state.cwd && <GitPanel client={cp.client} cwd={state.cwd} sessionId={state.sessionId} onClose={() => setShowGit(false)} />}
      {browserUrl && (
        <BrowserPanel
          url={browserUrl}
          onClose={() => setBrowserUrl(null)}
          onOpenExternally={window.codepilotDesktop ? (u) => window.open(u, "_blank", "noopener,noreferrer") : undefined}
        />
      )}
      {surface.desktop && (
        <AgentBrowserPanel
          open={agentBrowserOpen}
          onClose={() => setAgentBrowserOpen(false)}
          onStop={() => {
            browserHostRef.current?.stop();
            setAgentBrowserOpen(false);
          }}
          containerRef={agentBrowserContainerRef}
        />
      )}
      {preview && (
        <FilePreview
          client={cp.client}
          path={preview}
          cwd={state.cwd}
          onClose={() => setPreview(null)}
          onOpenExternally={window.codepilotDesktop ? (p) => void openResolvedPath(cp.client, state.cwd, p) : undefined}
        />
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
  return (
    <>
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
      <FeatureDialogHost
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
