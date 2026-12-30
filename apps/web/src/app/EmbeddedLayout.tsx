import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSessionEnvironment } from "./useSessionEnvironment.js";
import { Composer, SessionList, useStickyScroll } from "../components/Chrome.js";
import { LazyFeatureDialogHost } from "../components/LazyFeatureDialog.js";
import { isFeatureSection, openFeature } from "../components/featureNav.js";
import { preload } from "../components/preload.js";
import { FeatureOverflowMenu } from "../components/FeatureMenu.js";
import { useFindShortcut } from "../components/FindBar.js";
import { FindOverlay } from "../components/FindOverlay.js";
import { AlertIcon, ChatIcon, FolderIcon, LogoMark, PlusIcon, RefreshIcon, SpinnerIcon, WrenchIcon } from "../components/Icons.js";
import { Transcript } from "../components/Transcript.js";
import { TranscriptSearchContext } from "../components/transcript/contexts.js";
import { t } from "../i18n.js";
import { sameCwd } from "../prefs.js";
import { HostBridge } from "../protocol/bridge.js";
import { EmbeddedFiles } from "./EmbeddedFiles.js";
import { fillComposer, rowHeadKey, scrollSignature, shortCwd } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { ProjectTrustBanner } from "./ProjectTrustBanner.js";
import { ReconnectBanner } from "./ReconnectBanner.js";
import { useComposer } from "./useComposer.js";
import { fetchWorkspaceImageData } from "../state/workspaceImage.js";
import { fetchHistoryMediaData } from "../state/historyMedia.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";
import { dispatchSettingsNav } from "../components/settings/settingsNav.js";

const loadSettingsPanel = () => import("../components/SettingsPanel.js");
const SettingsPanel = lazy(() => loadSettingsPanel().then((m) => ({ default: m.SettingsPanel })));
const preloadSettingsPanel = (): void => preload(loadSettingsPanel);

interface EmbeddedHeaderBarProps {
  cp: LayoutProps["cp"];
  title: string | undefined;
  cwdHint: string;
  multiRoot: boolean;
  connected: boolean;
  envLine: ReturnType<typeof useSessionEnvironment>;
  showHistory: boolean;
  setShowHistory: React.Dispatch<React.SetStateAction<boolean>>;
  switchWorkspace(next: string): Promise<void>;
  openSettings(section?: string): void;
  bridge: HostBridge | null;
}

function EmbeddedHeaderBar({
  cp,
  title,
  cwdHint,
  multiRoot,
  connected,
  envLine,
  showHistory,
  setShowHistory,
  switchWorkspace,
  openSettings,
  bridge,
}: EmbeddedHeaderBarProps): React.ReactElement {
  const { state } = cp;
  return (
    <>
      <header className="flex h-10 shrink-0 items-center gap-1.5 border-b border-[var(--color-edge-subtle)] px-2">
        <LogoMark size={18} />
        <button
          type="button"
          onClick={() => setShowHistory((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-sm px-1.5 py-1 text-[13px] font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
          title={state.cwd || t("History")}
        >
          <span className="truncate">{title || (state.sessionId ? t("Sessions") : "CodePilot")}</span>
          {cwdHint && !title && !multiRoot && <span className="truncate font-normal text-[11px] text-[var(--color-ink-faint)]">{cwdHint}</span>}
        </button>
        {multiRoot && (
          <label className="flex min-w-0 max-w-[42%] items-center" title={state.cwd || t("Switch workspace folder")}>
            <span className="sr-only">{t("Switch workspace folder")}</span>
            <select
              className="max-w-full truncate rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-1.5 py-0.5 text-[11px] text-[var(--color-ink-dim)]"
              value={state.cwd}
              disabled={!connected}
              onChange={(e) => void switchWorkspace(e.target.value)}
            >
              {cp.workspaces.map((ws) => (
                <option key={ws} value={ws}>
                  {shortCwd(ws)}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="ml-auto flex items-center">
          <FeatureOverflowMenu disabled={!connected} />
          <button
            type="button"
            className="cp-icon-btn"
            onClick={() => openSettings()}
            onMouseEnter={preloadSettingsPanel}
            onFocus={preloadSettingsPanel}
            disabled={!connected}
            title={t("Settings")}
          >
            <WrenchIcon className="h-3.5 w-3.5" />
          </button>
          <button type="button" className="cp-icon-btn" onClick={() => setShowHistory((v) => !v)} title={t("History")}>
            <ChatIcon className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            onClick={() => {
              setShowHistory(false);
              void cp.newSession();
            }}
            disabled={!connected}
            title={t("New chat")}
          >
            <PlusIcon className="h-4 w-4" />
          </button>
        </div>
        {envLine && state.sessionId && (
          <span className="cp-chip hidden max-w-64 truncate md:inline-flex" title={envLine}>
            {envLine}
          </span>
        )}
      </header>

      {showHistory && (
        <div className="flex max-h-[50%] min-h-32 flex-col border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface)] pt-2">
          {multiRoot && (
            <div className="mb-1 space-y-0.5 px-2">
              <div className="px-1 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">{t("Workspace folders")}</div>
              {cp.workspaces.map((ws) => (
                <button
                  key={ws}
                  type="button"
                  className={`flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left text-[12px] ${
                    sameCwd(ws, state.cwd)
                      ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]"
                      : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                  }`}
                  title={ws}
                  onClick={() => void switchWorkspace(ws)}
                >
                  <FolderIcon className="h-3 w-3 shrink-0" />
                  <span className="truncate">{shortCwd(ws)}</span>
                </button>
              ))}
            </div>
          )}
          <SessionList
            sessions={state.cwd ? state.sessions.filter((s) => sameCwd(s.cwd, state.cwd)) : []}
            activeId={state.sessionId}
            activeRunning={state.status !== "idle"}
            onResume={(id) => {
              setShowHistory(false);
              void cp.resumeSession(id);
            }}
            emptyText={t("No saved sessions yet.")}
          />
        </div>
      )}

      {state.connection !== "connected" && state.reconnectAttempt === undefined && (
        <div className="m-2 flex items-start gap-2 rounded-sm bg-[var(--color-remove-dim)] px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {state.connection === "connecting" ? <SpinnerIcon className="mt-0.5 h-3.5 w-3.5" /> : <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 break-words">
            {state.connection === "connecting" ? t("Waiting for the CodePilot engine…") : (state.connectionError ?? t("Engine stopped"))}
          </span>
          {state.connection === "disconnected" && bridge && (
            <button
              type="button"
              className="cp-btn-ghost shrink-0 py-0.5"
              onClick={() => {
                bridge.post({ type: "restart" });
                void cp.connectHost(bridge, state.cwd || "", bridge.kind === "idea" ? "codepilot-idea" : "codepilot-vscode");
              }}
            >
              <RefreshIcon className="h-3 w-3" />
              {t("Restart")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

interface EmbeddedBodyProps {
  cp: LayoutProps["cp"];
  draft: string;
  setDraft(v: string): void;
  scrollRef: (el: HTMLDivElement | null) => void;
  scrollElRef: React.RefObject<HTMLDivElement | null>;
  findRootRef: React.RefObject<HTMLDivElement>;
  findSearch: { query: string; caseSensitive: boolean } | undefined;
  showFind: boolean;
  findKey: number;
  onFindQuery(query: string, caseSensitive: boolean): void;
  onCloseFind(): void;
  onOpenFile(path: string, line?: number): void;
  onOpenDiff?(toolCallId: string): void;
  onInsertCode(text: string): boolean;
  fetchWorkspaceImage(path: string): Promise<{ mediaType: string; base64: string } | null>;
  fetchHistoryMedia(mediaId: string): Promise<{ mediaType: string; base64: string } | null>;
  resolveWorkspacePath(path: string): ReturnType<typeof resolveWorkspacePathCached>;
  composer: ReturnType<typeof useComposer>;
}

function EmbeddedBody({
  cp,
  draft,
  setDraft,
  scrollRef,
  scrollElRef,
  findRootRef,
  findSearch,
  showFind,
  findKey,
  onFindQuery,
  onCloseFind,
  onOpenFile,
  onOpenDiff,
  onInsertCode,
  fetchWorkspaceImage,
  fetchHistoryMedia,
  resolveWorkspacePath,
  composer,
}: EmbeddedBodyProps): React.ReactElement {
  const { state } = cp;
  return (
    <>
      <div key={state.sessionId ?? "none"} ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={findRootRef} className="px-3 py-3">
          {state.rows.length === 0 && !state.permission && !state.question ? (
            <div className="mt-[10vh] flex flex-col items-center px-4 text-center">
              <LogoMark size={36} className="mb-3" />
              <div className="text-[13px] font-medium text-[var(--color-ink)]">CodePilot</div>
              <div className="mt-1 text-[12px] leading-5 text-[var(--color-ink-dim)]">{t("Ask anything about your code. Mention files with @path.")}</div>
              {state.cwd && (
                <div className="mt-2 max-w-full truncate font-mono text-[11px] text-[var(--color-ink-faint)]" title={state.cwd}>
                  {state.cwd}
                </div>
              )}
            </div>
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
                density="compact"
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
                onOpenPath={onOpenFile}
                onOpenDiff={onOpenDiff}
                onInsertCode={onInsertCode}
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
          <EmbeddedFiles cp={cp} onOpenFile={onOpenFile} />
        </div>
      </div>

      {showFind && (
        <FindOverlay
          rootRef={findRootRef}
          onClose={onCloseFind}
          placeholder={t("Find in conversation…")}
          compact
          focusKey={findKey}
          onQueryChange={onFindQuery}
        />
      )}

      <div data-cp-composer className="shrink-0 px-2 pb-2">
        <ProjectTrustBanner cp={cp} />
        <ReconnectBanner cp={cp} />
        <Composer {...composer} compact />
      </div>
    </>
  );
}

interface EmbeddedDialogsProps {
  cp: LayoutProps["cp"];
  bridge: HostBridge | null;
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

function EmbeddedDialogs({
  cp,
  bridge,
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
}: EmbeddedDialogsProps): React.ReactElement {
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
            onClose={() => {
              setShowSettings(false);
              bridge?.post({ type: "closeSettings" });
            }}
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
              bridge?.post({ type: "closeSettings" });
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
    </>
  );
}

function openEmbeddedSettings(
  section: string | undefined,
  bridge: HostBridge | null,
  hostView: string | undefined,
  setShowSettings: (open: boolean) => void,
): void {
  // Skills · Connectors / Schedule / Remote open in-webview — not host Settings.
  if (isFeatureSection(section)) {
    openFeature(section);
    return;
  }
  // VS Code-family hosts and IDEA both give Settings its own editor surface,
  // which a narrow chat sidebar cannot do. Hand off to the host and stop —
  // the in-panel sheet stays for the standalone web/desktop surface only.
  if (hostView !== "settings") {
    if (bridge && bridge.kind === "vscode") {
      bridge.post({ type: "openSettings", section });
      return;
    }
    if (bridge && bridge.kind === "idea") {
      bridge.post({ type: "openSettings", section });
      return;
    }
  }
  setShowSettings(true);
  if (section) {
    requestAnimationFrame(() => dispatchSettingsNav(section));
  }
}

export function EmbeddedLayout({
  cp,
  draft,
  setDraft,
  themePreference,
  setThemePersist,
  setLocalePersist,
  panelPosition,
  setPanelPosition,
  themeName,
  setThemeNamePersist,
  layout,
  switchLayout,
  bridge,
  onOpenFile,
  onOpenDiff,
  onInsertCode,
}: LayoutProps & {
  bridge: HostBridge | null;
  onOpenDiff?(toolCallId: string): void;
  onOpenFile(path: string, line?: number): void;
  /** Insert a code block into the IDE editor; returns false when unavailable. */
  onInsertCode(text: string): boolean;
}): React.ReactElement {
  const { state } = cp;
  const [showHistory, setShowHistory] = useState(false);
  const envLine = useSessionEnvironment(cp.client, state.sessionId, state.status);
  const [showSettings, setShowSettings] = useState(false);
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  const findRootRef = useRef<HTMLDivElement>(null);
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  const [findSearch, setFindSearch] = useState<{ query: string; caseSensitive: boolean } | undefined>(undefined);
  const onFindQuery = useCallback((query: string, caseSensitive: boolean) => {
    setFindSearch(query === "" ? undefined : { query, caseSensitive });
  }, []);
  useFindShortcut(openFind, state.rows.length > 0);
  useEffect(() => setShowFind(false), []);
  const { setRef: scrollRef, elRef: scrollElRef } = useStickyScroll(scrollSignature(state.rows) + (state.permission ? "p" : "") + (state.question ? "q" : ""), {
    sessionKey: state.sessionId,
    headKey: rowHeadKey(state.rows),
    onNearTop: () => void cp.loadOlderHistory(),
  });
  const composer = useComposer(cp, draft, setDraft, t("Ask CodePilot…"));
  const connected = state.connection === "connected";
  const title = state.sessions.find((s) => s.id === state.sessionId)?.title;
  const cwdHint = state.cwd ? shortCwd(state.cwd) : "";
  const multiRoot = cp.workspaces.length > 1;
  const fetchWorkspaceImage = useCallback((p: string) => fetchWorkspaceImageData(cp.client, p, state.cwd), [cp.client, state.cwd]);
  const fetchHistoryMedia = useCallback(
    (mediaId: string) => (state.sessionId ? fetchHistoryMediaData(cp.client, state.sessionId, mediaId) : Promise.resolve(null)),
    [cp.client, state.sessionId],
  );
  const resolveWorkspacePath = useCallback((p: string) => resolveWorkspacePathCached(cp.client, state.cwd, p), [cp.client, state.cwd]);

  const switchWorkspace = async (next: string): Promise<void> => {
    if (!next || sameCwd(next, state.cwd)) return;
    await cp.openWorkspace(next);
    bridge?.post({ type: "setCwd", cwd: next });
  };

  const hostView = typeof window !== "undefined" ? window.__codepilotHost?.view : undefined;

  const openSettings = useCallback((section?: string): void => openEmbeddedSettings(section, bridge, hostView, setShowSettings), [bridge, hostView]);

  useEffect(() => {
    const open = (ev: Event): void => {
      const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
      openSettings(section);
    };
    const showSheet = (): void => setShowSettings(true);
    const openHistory = (): void => setShowHistory(true);
    window.addEventListener("codepilot:open-settings", open);
    window.addEventListener("codepilot:show-settings-sheet", showSheet);
    window.addEventListener("codepilot:open-history", openHistory);
    return () => {
      window.removeEventListener("codepilot:open-settings", open);
      window.removeEventListener("codepilot:show-settings-sheet", showSheet);
      window.removeEventListener("codepilot:open-history", openHistory);
    };
  }, [openSettings]);

  useEffect(() => {
    if (hostView === "settings") setShowSettings(true);
  }, [hostView]);

  return (
    <div className="flex h-full flex-col bg-[var(--color-bg)]">
      <EmbeddedHeaderBar
        cp={cp}
        title={title}
        cwdHint={cwdHint}
        multiRoot={multiRoot}
        connected={connected}
        envLine={envLine}
        showHistory={showHistory}
        setShowHistory={setShowHistory}
        switchWorkspace={switchWorkspace}
        openSettings={openSettings}
        bridge={bridge}
      />

      <EmbeddedBody
        cp={cp}
        draft={draft}
        setDraft={setDraft}
        scrollRef={scrollRef}
        scrollElRef={scrollElRef}
        findRootRef={findRootRef}
        findSearch={findSearch}
        showFind={showFind}
        findKey={findKey}
        onFindQuery={onFindQuery}
        onCloseFind={() => setShowFind(false)}
        onOpenFile={onOpenFile}
        onOpenDiff={onOpenDiff}
        onInsertCode={onInsertCode}
        fetchWorkspaceImage={fetchWorkspaceImage}
        fetchHistoryMedia={fetchHistoryMedia}
        resolveWorkspacePath={resolveWorkspacePath}
        composer={composer}
      />

      <EmbeddedDialogs
        cp={cp}
        bridge={bridge}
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
