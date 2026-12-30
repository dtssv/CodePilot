import { useCallback, useEffect, useMemo, useState } from "react";
import { useSessionEnvironment } from "./useSessionEnvironment.js";
import { ConnectScreen, ThemeToggle, useStickyScroll } from "../components/Chrome.js";
import { useFindShortcut } from "../components/FindBar.js";
import { t } from "../i18n.js";
import { loadPrefs } from "../prefs.js";
import type { Surface } from "../surface.js";
import { needsConnectScreen, rowHeadKey, scrollSignature } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { useComposer } from "./useComposer.js";
import { fetchWorkspaceImageData } from "../state/workspaceImage.js";
import { fetchHistoryMediaData } from "../state/historyMedia.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";
import { useBrowserIntegration } from "./browserIntegration.js";
import { buildPaletteCommands } from "./paletteCommands.js";
import { useTranscriptFind, useWebShellEffects } from "./webShellEffects.js";
import { WebDialogs, WebMainContent, WebMainHeader, WebSidePanels, WebSidebar } from "./WebLayoutChrome.js";

export function WebLayout({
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
  const [showSidebar, setShowSidebar] = useState(true);
  const [showWorkspace, setShowWorkspace] = useState(false);
  const [workspaceMax, setWorkspaceMax] = useState(false);
  const [showTrajectory, setShowTrajectory] = useState(false);
  const [showGit, setShowGit] = useState(false);
  const _envLine = useSessionEnvironment(cp.client, state.sessionId, state.status);
  const [showSettings, setShowSettings] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const { showFind, setShowFind, findKey, findRootRef, findSearch, onFindQuery, openFind } = useTranscriptFind();
  const [preview, setPreview] = useState<string | null>(null);
  const fetchWorkspaceImage = useCallback((p: string) => fetchWorkspaceImageData(cp.client, p, state.cwd), [cp.client, state.cwd]);
  const fetchHistoryMedia = useCallback(
    (mediaId: string) => (state.sessionId ? fetchHistoryMediaData(cp.client, state.sessionId, mediaId) : Promise.resolve(null)),
    [cp.client, state.sessionId],
  );
  const resolveWorkspacePath = useCallback((p: string) => resolveWorkspacePathCached(cp.client, state.cwd, p), [cp.client, state.cwd]);
  const {
    browserUrl,
    setBrowserUrl,
    agentBrowserPanels,
    agentBrowserOpen,
    agentBrowserActive,
    toggleAgentBrowser,
    closeAgentBrowser,
    stopAgentBrowser,
    checkingUpdate,
    setCheckingUpdate,
  } = useBrowserIntegration(cp, surface, state, setShowTrajectory, setShowWorkspace, setShowGit);
  const checkForUpdate = useWebShellEffects(cp, checkingUpdate, setCheckingUpdate, setShowSettings, setShowSidebar, setShowPalette);
  const { setRef: scrollRef, elRef: scrollElRef } = useStickyScroll(scrollSignature(state.rows) + (state.permission ? "p" : "") + (state.question ? "q" : ""), {
    sessionKey: state.sessionId,
    headKey: rowHeadKey(state.rows),
    onNearTop: () => void cp.loadOlderHistory(),
  });
  // ⌘F opens the transcript find bar; the file preview (when open) registers a
  // later scope and takes the shortcut over.
  useFindShortcut(openFind, state.rows.length > 0);
  // A session switch must not leave matches pointing at the previous transcript.
  // biome-ignore lint/correctness/useExhaustiveDependencies: setShowFind is a stable state setter
  useEffect(() => setShowFind(false), []);
  const composer = useComposer(cp, draft, setDraft, t("Ask CodePilot…"));
  const connected = state.connection === "connected";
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

  const canPickWorkspace = !surface.remote && (!!window.codepilotDesktop || cp.client.canPickWorkspace());

  const paletteCommands = buildPaletteCommands({
    state,
    cp,
    connected,
    checkingUpdate,
    toggleTheme,
    onSwitch,
    checkForUpdate,
    setShowWorkspace,
    setWorkspaceMax,
    setShowTrajectory,
    setShowGit,
    setBrowserUrl,
    setShowSettings,
  });

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--color-bg)]">
      {showSidebar && (
        <WebSidebar
          cp={cp}
          surface={surface}
          connected={connected}
          canPickWorkspace={canPickWorkspace}
          theme={theme}
          themePreference={themePreference}
          toggleTheme={toggleTheme}
          onSwitch={onSwitch}
          setShowSettings={setShowSettings}
        />
      )}

      <main className={`relative min-w-0 flex-1 flex-col bg-[var(--color-bg)] ${workspaceMax && showWorkspace && state.cwd ? "hidden" : "flex"}`}>
        <WebMainHeader
          cp={cp}
          surface={surface}
          showSidebar={showSidebar}
          showTrajectory={showTrajectory}
          showGit={showGit}
          showWorkspace={showWorkspace}
          agentBrowserOpen={agentBrowserOpen}
          agentBrowserActive={agentBrowserActive}
          setShowSidebar={setShowSidebar}
          setShowTrajectory={setShowTrajectory}
          setShowWorkspace={setShowWorkspace}
          setWorkspaceMax={setWorkspaceMax}
          setShowGit={setShowGit}
          setBrowserUrl={setBrowserUrl}
          toggleAgentBrowser={toggleAgentBrowser}
        />
        <WebMainContent
          cp={cp}
          autoTrust={surface.desktop}
          connected={connected}
          showFind={showFind}
          findKey={findKey}
          findRootRef={findRootRef}
          findSearch={findSearch}
          onFindQuery={onFindQuery}
          onCloseFind={() => setShowFind(false)}
          scrollRef={scrollRef}
          scrollElRef={scrollElRef}
          draft={draft}
          setDraft={setDraft}
          canPickWorkspace={canPickWorkspace}
          fetchWorkspaceImage={fetchWorkspaceImage}
          fetchHistoryMedia={fetchHistoryMedia}
          resolveWorkspacePath={resolveWorkspacePath}
          setPreview={setPreview}
          composer={composer}
        />
      </main>

      <WebSidePanels
        cp={cp}
        surface={surface}
        connected={connected}
        showTrajectory={showTrajectory}
        showWorkspace={showWorkspace}
        workspaceMax={workspaceMax}
        showGit={showGit}
        browserUrl={browserUrl}
        agentBrowserPanels={agentBrowserPanels}
        preview={preview}
        setPreview={setPreview}
        setShowTrajectory={setShowTrajectory}
        setShowWorkspace={setShowWorkspace}
        setWorkspaceMax={setWorkspaceMax}
        setShowGit={setShowGit}
        setBrowserUrl={setBrowserUrl}
        closeAgentBrowser={closeAgentBrowser}
        stopAgentBrowser={stopAgentBrowser}
      />
      <WebDialogs
        cp={cp}
        showPalette={showPalette}
        paletteCommands={paletteCommands}
        setShowPalette={setShowPalette}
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
