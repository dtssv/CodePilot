import type { ImageAttachment, PromptFile } from "@codepilot/core";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentHome } from "../components/AgentView.js";
import { Composer, ConnectScreen, ThemeToggle, useStickyScroll, WorkspaceSessionNav } from "../components/Chrome.js";
import { LazyFeatureDialogHost } from "../components/LazyFeatureDialog.js";
import { preload } from "../components/preload.js";
import { FeatureMenu } from "../components/FeatureMenu.js";
import { useFindShortcut } from "../components/FindBar.js";
import { FindOverlay } from "../components/FindOverlay.js";
import { CodeIcon, LogoMark, PlusIcon, RocketIcon, SidebarIcon, WrenchIcon, XIcon } from "../components/Icons.js";
import { Transcript } from "../components/Transcript.js";
import { TranscriptSearchContext } from "../components/transcript/contexts.js";
import { t } from "../i18n.js";
import { loadPrefs, sameCwd } from "../prefs.js";
import type { Row } from "../state/rows.js";
import type { Surface } from "../surface.js";
import { activePlan } from "../state/selectors.js";
import { fillComposer, needsConnectScreen, openResolvedPath, pickWorkspaceViaSystem, rowHeadKey, scrollSignature } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { ProjectTrustBanner } from "./ProjectTrustBanner.js";
import { ReconnectBanner } from "./ReconnectBanner.js";
import { TaskStatusChip } from "./TaskStatusChip.js";
import { useComposer } from "./useComposer.js";
import { fetchWorkspaceImageData } from "../state/workspaceImage.js";
import { fetchHistoryMediaData } from "../state/historyMedia.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";
import { dispatchSettingsNav } from "../components/settings/settingsNav.js";
import { isFeatureSection, openFeature } from "../components/featureNav.js";

const loadSettingsPanel = () => import("../components/SettingsPanel.js");
const SettingsPanel = lazy(() => loadSettingsPanel().then((m) => ({ default: m.SettingsPanel })));
const preloadSettingsPanel = (): void => preload(loadSettingsPanel);
const PluginUiPanelStack = lazy(() =>
  import("../components/PluginUiPanel.js").then((m) => ({ default: m.PluginUiPanelStack })),
);
const FilePreview = lazy(() => import("../components/FilePreview.js").then((m) => ({ default: m.FilePreview })));
const TaskPanel = lazy(() => import("../components/TaskPanel.js").then((m) => ({ default: m.TaskPanel })));

interface AgentNavProps {
  cp: LayoutProps["cp"];
  remote: boolean;
  connected: boolean;
  canPickWorkspace: boolean;
  surface: Surface;
  theme: LayoutProps["theme"];
  themePreference: LayoutProps["themePreference"];
  toggleTheme: LayoutProps["toggleTheme"];
  onSwitch(): void;
  setShowNav(open: boolean): void;
  setShowSettings(open: boolean): void;
}

function AgentNav({
  cp,
  remote,
  connected,
  canPickWorkspace,
  surface,
  theme,
  themePreference,
  toggleTheme,
  onSwitch,
  setShowNav,
  setShowSettings,
}: AgentNavProps): React.ReactElement {
  const { state } = cp;
  const running = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const s of state.sessions) if (s.running === true) map[s.id] = true;
    if (state.sessionId && state.status !== "idle") map[state.sessionId] = true;
    return map;
  }, [state.sessions, state.sessionId, state.status]);
  const openNewWorkspace = async (): Promise<void> => {
    if (!canPickWorkspace) return;
    const picked = await pickWorkspaceViaSystem(cp);
    if (picked) await cp.openWorkspace(picked);
  };

  const resumeInWorkspace = async (id: string, cwd: string): Promise<void> => {
    if (!sameCwd(cwd, state.cwd)) await cp.openWorkspace(cwd, { holdTranscript: true });
    await cp.resumeSession(id);
  };

  return (
    <>
      <div className={`flex h-14 shrink-0 items-center gap-2.5 px-4 ${surface.desktop ? "[-webkit-app-region:drag]" : ""}`}>
        <LogoMark size={26} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="text-[13px] font-semibold tracking-tight text-[var(--color-ink)]">CodePilot</div>
          <div className="text-[11px] text-[var(--color-ink-faint)]">{remote ? t("Remote control") : t("Agent")}</div>
        </div>
        {remote && (
          <button type="button" className="cp-icon-btn shrink-0" title={t("Close")} onClick={() => setShowNav(false)}>
            <XIcon className="h-4 w-4" />
          </button>
        )}
      </div>
      <WorkspaceSessionNav
        workspaces={cp.workspaces}
        sessions={state.sessions}
        waiting={state.waiting}
        running={running}
        activeCwd={state.cwd}
        activeSessionId={state.sessionId}
        connected={connected}
        newLabel={t("New task")}
        emptyText={t("No tasks yet.")}
        sessionIcon={<RocketIcon className="h-3.5 w-3.5" />}
        canOpenNewWorkspace={canPickWorkspace}
        primaryNav={!remote ? <FeatureMenu disabled={!connected} /> : undefined}
        onOpenWorkspace={(ws) => void cp.openWorkspace(ws)}
        onCloseWorkspace={(ws) => void cp.closeWorkspace(ws)}
        onOpenNewWorkspace={() => void openNewWorkspace()}
        onNewSession={() => cp.closeSession()}
        onResumeSession={(id, cwd) => void resumeInWorkspace(id, cwd)}
        onPinSession={(id, pinned) => void cp.pinSession(id, pinned)}
        onSearchSessions={(q) => cp.searchSessions(q)}
        onArchiveSession={(id, archived) => void cp.archiveSession(id, archived)}
      />
      <div className="flex items-center gap-1 border-t border-[var(--color-edge-subtle)] px-3 py-2">
        {!remote && (
          <button
            type="button"
            className="cp-btn-ghost flex items-center gap-1 py-1 text-[12px]"
            onClick={() => setShowSettings(true)}
            onMouseEnter={preloadSettingsPanel}
            onFocus={preloadSettingsPanel}
            title={t("Settings")}
            disabled={!connected}
          >
            <WrenchIcon className="h-3.5 w-3.5" />
            {t("Settings")}
          </button>
        )}
        <div className="ml-auto flex items-center">
          {!remote && (
            <button type="button" className="cp-icon-btn" onClick={onSwitch} title={t("Code view")}>
              <CodeIcon className="h-4 w-4" />
            </button>
          )}
          <ThemeToggle theme={theme} preference={themePreference} onToggle={toggleTheme} />
        </div>
      </div>
    </>
  );
}

interface AgentTaskPaneProps {
  cp: LayoutProps["cp"];
  remote: boolean;
  surface: Surface;
  setShowNav(open: boolean): void;
  taskTitle: string;
  scrollRef: (el: HTMLDivElement | null) => void;
  scrollElRef: React.RefObject<HTMLDivElement | null>;
  findRootRef: React.RefObject<HTMLDivElement>;
  findSearch: { query: string; caseSensitive: boolean } | undefined;
  showFind: boolean;
  findKey: number;
  onFindQuery(query: string, caseSensitive: boolean): void;
  onCloseFind(): void;
  setPreview(path: string | null): void;
  draft: string;
  setDraft(v: string): void;
  fetchWorkspaceImage(path: string): Promise<{ mediaType: string; base64: string } | null>;
  fetchHistoryMedia(mediaId: string): Promise<{ mediaType: string; base64: string } | null>;
  resolveWorkspacePath(path: string): ReturnType<typeof resolveWorkspacePathCached>;
  composer: ReturnType<typeof useComposer>;
}

function AgentTaskPane({
  cp,
  remote,
  surface,
  setShowNav,
  taskTitle,
  scrollRef,
  scrollElRef,
  findRootRef,
  findSearch,
  showFind,
  findKey,
  onFindQuery,
  onCloseFind,
  setPreview,
  draft,
  setDraft,
  fetchWorkspaceImage,
  fetchHistoryMedia,
  resolveWorkspacePath,
  composer,
}: AgentTaskPaneProps): React.ReactElement {
  const { state } = cp;
  return (
    <>
      <header
        className={`flex h-14 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 sm:gap-3 sm:px-5 ${
          surface.desktop ? "[-webkit-app-region:drag]" : ""
        }`}
      >
        {remote && (
          <button type="button" className="cp-icon-btn shrink-0" title={t("Sessions")} onClick={() => setShowNav(true)}>
            <SidebarIcon className="h-4 w-4" />
          </button>
        )}
        <span className="min-w-0 flex-1 select-text truncate text-[15px] font-semibold text-[var(--color-ink)] [-webkit-app-region:no-drag]">{taskTitle}</span>
        <TaskStatusChip cp={cp} />
        <div className="ml-auto flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          <button type="button" className="cp-btn-ghost py-1" onClick={() => cp.closeSession()}>
            <PlusIcon className="h-3 w-3" />
            <span className="hidden sm:inline">{t("New task")}</span>
          </button>
        </div>
      </header>
      <div key={state.sessionId ?? "none"} ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={findRootRef} className="mx-auto w-full max-w-3xl px-4 py-4 sm:px-6 sm:py-6">
          <TranscriptSearchContext.Provider value={findSearch}>
            <Transcript
              rows={state.rows}
              subagents={state.subagents}
              sessionId={state.sessionId}
              revealAll={showFind}
              scrollContainerRef={scrollElRef}
              status={state.status}
              activity={state.activity}
              plan={activePlan(state.plan, state.rows)}
              permission={state.permission}
              permissions={state.permissions}
              question={state.question}
              planInline={remote}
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
        </div>
      </div>
      <div className="shrink-0 pb-4 sm:pb-5">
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
          <ProjectTrustBanner cp={cp} autoTrust={surface.desktop} />
          <ReconnectBanner cp={cp} />
          <div className="pl-4 sm:pl-6">
            {/* The track's anchor sits on the input, not on a queue
                stacked above it — otherwise the corner mark lands beside
                the queue label. */}
            <Composer {...composer} trackAnchor />
          </div>
        </div>
      </div>
      {showFind && (
        <FindOverlay rootRef={findRootRef} onClose={onCloseFind} placeholder={t("Find in conversation…")} focusKey={findKey} onQueryChange={onFindQuery} />
      )}
    </>
  );
}

interface AgentSidePanelsProps {
  cp: LayoutProps["cp"];
  remote: boolean;
  inTask: boolean;
  preview: string | null;
  setPreview(path: string | null): void;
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

function AgentSidePanels({
  cp,
  remote,
  inTask,
  preview,
  setPreview,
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
}: AgentSidePanelsProps): React.ReactElement {
  const { state } = cp;
  const [settingsMounted, setSettingsMounted] = useState(showSettings);
  useEffect(() => {
    if (showSettings) setSettingsMounted(true);
  }, [showSettings]);
  return (
    <>
      {inTask && !remote && (
        <Suspense fallback={null}>
          <TaskPanel state={state} onOpenFile={setPreview} client={cp.client} sessionId={state.sessionId} />
        </Suspense>
      )}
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
      {!remote && (showSettings || settingsMounted) && (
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
      {!remote && (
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
      )}
    </>
  );
}

function subscribeAgentSettingsEvents(setShowSettings: (open: boolean) => void): () => void {
  const open = (ev: Event): void => {
    const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
    if (isFeatureSection(section)) {
      openFeature(section);
      return;
    }
    setShowSettings(true);
    if (section) {
      requestAnimationFrame(() => dispatchSettingsNav(section));
    }
  };
  window.addEventListener("codepilot:open-settings", open);
  return () => window.removeEventListener("codepilot:open-settings", open);
}

export function AgentLayout({
  cp,
  draft,
  setDraft,
  theme,
  toggleTheme,
  themePreference,
  setThemePersist,
  setLocalePersist,
  panelPosition,
  setPanelPosition,
  themeName,
  setThemeNamePersist,
  layout,
  switchLayout,
  surface,
  onSwitch,
}: LayoutProps & { surface: Surface; onSwitch(): void }): React.ReactElement {
  const { state } = cp;
  const prefs = useMemo(loadPrefs, []);
  const [preview, setPreview] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  /** Transcript content searched by ⌘F; excludes header/composer chrome. */
  const findRootRef = useRef<HTMLDivElement>(null);
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  /** Live transcript find query — folded steps with a hit force themselves
   * open while this is set. undefined when the bar is closed or empty. */
  const [findSearch, setFindSearch] = useState<{ query: string; caseSensitive: boolean } | undefined>(undefined);
  const onFindQuery = useCallback((query: string, caseSensitive: boolean) => {
    setFindSearch(query === "" ? undefined : { query, caseSensitive });
  }, []);
  const remote = surface.remote || cp.client.isRemoteControl();
  const canPickWorkspace = !remote && (!!window.codepilotDesktop || cp.client.canPickWorkspace());
  const [showNav, setShowNav] = useState(() => !remote);
  const { setRef: scrollRef, elRef: scrollElRef } = useStickyScroll(scrollSignature(state.rows) + (state.permission ? "p" : "") + (state.question ? "q" : ""), {
    sessionKey: state.sessionId,
    headKey: rowHeadKey(state.rows),
    onNearTop: () => void cp.loadOlderHistory(),
  });
  const connected = state.connection === "connected";
  const inTask = !!state.sessionId;
  const fetchWorkspaceImage = useCallback((p: string) => fetchWorkspaceImageData(cp.client, p, state.cwd), [cp.client, state.cwd]);
  const fetchHistoryMedia = useCallback(
    (mediaId: string) => (state.sessionId ? fetchHistoryMediaData(cp.client, state.sessionId, mediaId) : Promise.resolve(null)),
    [cp.client, state.sessionId],
  );
  const resolveWorkspacePath = useCallback((p: string) => resolveWorkspacePathCached(cp.client, state.cwd, p), [cp.client, state.cwd]);
  // ⌘F opens the transcript find bar while a task is open; an open file preview
  // registers a later scope and takes the shortcut over.
  useFindShortcut(openFind, inTask && state.rows.length > 0);
  // A session switch invalidates every match in the previous transcript.
  useEffect(() => setShowFind(false), []);

  // The first-run guide can request the Settings panel via a window event.
  useEffect(() => subscribeAgentSettingsEvents(setShowSettings), []);

  const homeComposer = {
    ...useComposer(cp, draft, setDraft, t("Describe a task for CodePilot…")),
    onSend: (text: string, images?: ImageAttachment[], files?: PromptFile[]) => cp.startTask(text, state.agentMode, images, files),
  };
  const taskComposer = useComposer(cp, draft, setDraft, t("Ask CodePilot…"));
  const canBootstrap = !!(surface.autoConnect?.token || surface.autoConnect?.url || (prefs.url && prefs.token));

  if (needsConnectScreen(cp, canBootstrap)) {
    return (
      <ConnectScreen
        state={state}
        defaultUrl={surface.autoConnect?.url ?? prefs.url}
        defaultToken={prefs.token || surface.autoConnect?.token || ""}
        onConnect={(o) => void cp.connect(o)}
        topRight={<ThemeToggle theme={theme} preference={themePreference} onToggle={toggleTheme} />}
      />
    );
  }

  const taskTitle =
    state.sessions.find((s) => s.id === state.sessionId)?.title ||
    state.rows.find((r): r is Extract<Row, { kind: "message" }> => r.kind === "message" && r.msg.role === "user")?.msg.text ||
    t("New task");

  const nav = (
    <AgentNav
      cp={cp}
      remote={remote}
      connected={connected}
      canPickWorkspace={canPickWorkspace}
      surface={surface}
      theme={theme}
      themePreference={themePreference}
      toggleTheme={toggleTheme}
      onSwitch={onSwitch}
      setShowNav={setShowNav}
      setShowSettings={setShowSettings}
    />
  );

  return (
    <div className="relative flex h-full bg-[var(--color-bg)]">
      {!remote && (
        <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
          {window.codepilotDesktop?.platform === "darwin" && <div className="h-7 shrink-0 [-webkit-app-region:drag]" />}
          {nav}
        </aside>
      )}

      {remote && showNav && (
        <div className="absolute inset-0 z-40 flex">
          <button type="button" className="absolute inset-0 bg-black/40" aria-label={t("Close")} onClick={() => setShowNav(false)} />
          <aside className="relative z-10 flex h-full w-[min(18rem,88vw)] flex-col bg-[var(--color-surface)] shadow-2xl">{nav}</aside>
        </div>
      )}

      <main className="relative flex min-w-0 flex-1 flex-col">
        {window.codepilotDesktop?.platform === "darwin" && !remote && <div className="h-7 shrink-0 [-webkit-app-region:drag]" />}
        {inTask ? (
          <AgentTaskPane
            cp={cp}
            remote={remote}
            surface={surface}
            setShowNav={setShowNav}
            taskTitle={taskTitle}
            scrollRef={scrollRef}
            scrollElRef={scrollElRef}
            findRootRef={findRootRef}
            findSearch={findSearch}
            showFind={showFind}
            findKey={findKey}
            onFindQuery={onFindQuery}
            onCloseFind={() => setShowFind(false)}
            setPreview={setPreview}
            draft={draft}
            setDraft={setDraft}
            fetchWorkspaceImage={fetchWorkspaceImage}
            fetchHistoryMedia={fetchHistoryMedia}
            resolveWorkspacePath={resolveWorkspacePath}
            composer={taskComposer}
          />
        ) : (
          <div className={`relative min-h-0 flex-1 overflow-auto ${surface.desktop ? "[-webkit-app-region:drag]" : ""}`}>
            {remote && (
              <div className="absolute left-2 top-2 z-10 [-webkit-app-region:no-drag]">
                <button type="button" className="cp-icon-btn bg-[var(--color-surface)] shadow" title={t("Sessions")} onClick={() => setShowNav(true)}>
                  <SidebarIcon className="h-4 w-4" />
                </button>
              </div>
            )}
            <div className="[-webkit-app-region:no-drag]">
              <AgentHome composer={homeComposer} cwd={state.cwd} onPickTemplate={(p) => setDraft(p)} />
            </div>
          </div>
        )}
      </main>

      <AgentSidePanels
        cp={cp}
        remote={remote}
        inTask={inTask}
        preview={preview}
        setPreview={setPreview}
        showSettings={showSettings}
        setShowSettings={setShowSettings}
        themePreference={themePreference}
        setThemePersist={setThemePersist}
        themeName={themeName}
        setThemeNamePersist={setThemeNamePersist}
        setLocalePersist={setLocalePersist}
        panelPosition={panelPosition}
        setPanelPosition={setPanelPosition}
        layout={layout}
        switchLayout={switchLayout}
        setDraft={setDraft}
      />
    </div>
  );
}
