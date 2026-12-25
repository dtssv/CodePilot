import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSessionEnvironment } from "./useSessionEnvironment.js";
import { FilePreview } from "../components/AgentView.js";
import { BrowserPanel } from "../components/BrowserPanel.js";
import { AgentBrowserPanel } from "../components/AgentBrowserPanel.js";
import { BrowserHostController } from "../browser/controller.js";
import { onBrowserHostAgentActive } from "../browser/hostClient.js";
import { maybeConfigureBrowserTunnel } from "../browser/tunnel.js";
import {
  Composer,
  ConnectScreen,
  ThemeToggle,
  useStickyScroll,
  WorkspaceSessionNav,
} from "../components/Chrome.js";
import { CommandPalette, type PaletteCommand } from "../components/CommandPalette.js";
import { FeatureDialogHost, openFeature } from "../components/FeatureDialog.js";
import { FeatureMenu } from "../components/FeatureMenu.js";
import { useFindShortcut } from "../components/FindBar.js";
import { FindOverlay } from "../components/FindOverlay.js";
import { GitPanel } from "../components/GitPanel.js";
import {
  FolderIcon,
  GitIcon,
  ListIcon,
  LogoMark,
  PanelRightIcon,
  RocketIcon,
  SidebarIcon,
  WrenchIcon,
} from "../components/Icons.js";
import { SettingsPanel } from "../components/SettingsPanel.js";
import { TrajectoryPanel } from "../components/TrajectoryPanel.js";
import { PluginUiPanelStack } from "../components/PluginUiPanel.js";
import { Transcript } from "../components/Transcript.js";
import { TranscriptSearchContext } from "../components/transcript/contexts.js";
import { WorkspacePanel } from "../components/WorkspacePanel.js";
import { t } from "../i18n.js";
import { loadPrefs, sameCwd } from "../prefs.js";
import { describeError } from "../protocol/client.js";
import { parseReference } from "../state/paths.js";
import { detectTailInterrupted } from "../state/selectors.js";
import type { Codepilot } from "../state/useCodepilot.js";
import type { Layout, Surface, Theme, ThemeName } from "../surface.js";
import { ChatEmpty } from "./ChatEmpty.js";
import { fillComposer, needsConnectScreen, openResolvedPath, pickWorkspaceViaSystem, scrollSignature, shortCwd } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";
import { ReconnectBanner } from "./ReconnectBanner.js";
import { useComposer } from "./useComposer.js";
import { fetchWorkspaceImageData } from "../state/workspaceImage.js";
import { resolveWorkspacePathCached } from "../state/pathResolution.js";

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
  const envLine = useSessionEnvironment(cp.client, state.sessionId, state.status);
  const [showSettings, setShowSettings] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  /** Transcript content searched by the ⌘F bar (not the scroll container, so
   * matches never include the composer or headers). */
  const findRootRef = useRef<HTMLDivElement>(null);
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  const [findSearch, setFindSearch] = useState<{ query: string; caseSensitive: boolean } | undefined>(undefined);
  const onFindQuery = useCallback((query: string, caseSensitive: boolean) => {
    setFindSearch(query === "" ? undefined : { query, caseSensitive });
  }, []);
  const [preview, setPreview] = useState<string | null>(null);
  const fetchWorkspaceImage = useCallback(
    (p: string) => fetchWorkspaceImageData(cp.client, p, state.cwd),
    [cp.client, state.cwd],
  );
  const resolveWorkspacePath = useCallback(
    (p: string) => resolveWorkspacePathCached(cp.client, state.cwd, p),
    [cp.client, state.cwd],
  );
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [agentBrowserOpen, setAgentBrowserOpen] = useState(false);
  const agentBrowserContainerRef = useRef<HTMLDivElement>(null);
  const browserHostRef = useRef<BrowserHostController | null>(null);
  // Remote daemons mean the visible browser must egress from the daemon's
  // network or `localhost` points at the wrong machine. The decision is pure
  // topology; activation re-runs when the connection changes so a redialed
  // endpoint re-applies.
  useEffect(() => {
    if (!surface.desktop || state.connection !== "connected") return;
    const endpoint = cp.client.daemonEndpoint();
    const desktop = window.codepilotDesktop;
    void maybeConfigureBrowserTunnel({
      desktop:
        desktop?.configureBrowserTunnel !== undefined
          ? { configureBrowserTunnel: (config) => desktop.configureBrowserTunnel!(config) }
          : undefined,
      endpoint: endpoint ? { url: endpoint.url, token: endpoint.token } : undefined,
      partition: "codepilot-agent",
    });
  }, [surface.desktop, state.connection, cp.client]);
  // Offer this client's visible browser to the daemon for the active session.
  // Desktop surfaces only; the offer is a capability, not a control transfer —
  // the panel opens on its own when the agent actually starts browsing.
  useEffect(() => {
    if (!surface.desktop || state.connection !== "connected" || !state.sessionId) return;
    const transport = cp.client.browserHostTransport();
    const container = agentBrowserContainerRef.current;
    if (!transport || !container) return;
    if (browserHostRef.current?.transport !== transport) {
      // A reconnect swaps the peer underneath the transport: the daemon has
      // already dropped every attachment of the dead connection, so the stale
      // controller is worthless — rebuild and re-offer on the live one.
      browserHostRef.current?.dispose();
      browserHostRef.current = new BrowserHostController({
        transport,
        container,
        createWebviewElement: () => {
          // The agent browser lives in its own isolated partition: cookies and
          // storage never mix with the operator's browsing, and the session is
          // the only thing the tunnel proxy may re-route — the application's
          // own daemon connection must keep its direct path.
          const element = document.createElement("webview");
          element.setAttribute("partition", "codepilot-agent");
          return element as never;
        },
      });
    }
    void browserHostRef.current.attachSession(state.sessionId);
  }, [surface.desktop, state.connection, state.sessionId, cp.client]);
  // Dispose the controller only when the desktop surface itself goes away.
  useEffect(() => {
    if (!surface.desktop) return;
    return () => {
      browserHostRef.current?.dispose();
      browserHostRef.current = null;
    };
  }, [surface.desktop]);
  // Visible consent: the panel opens on its own the moment the agent starts
  // driving the browser — watching it work IS the consent surface.
  useEffect(() => {
    if (!surface.desktop) return;
    return onBrowserHostAgentActive((active) => {
      if (active) setAgentBrowserOpen(true);
    });
  }, [surface.desktop]);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  // Desktop-only: push the configured unpacked extensions into the agent
  // browser partition once per app run. The bridge exists only under the
  // desktop preload — web sessions have no extension-capable partition.
  useEffect(() => {
    const bridge = (window as { codepilotDesktop?: { loadBrowserExtensions?: (paths: string[]) => Promise<number> } })
      .codepilotDesktop;
    if (!bridge?.loadBrowserExtensions) return;
    let live = true;
    void cp.client.getConfig().then((snap) => {
      if (!live) return;
      const list = snap.browser?.extensions ?? [];
      if (list.length > 0) void bridge.loadBrowserExtensions!(list);
    }).catch(() => {});
    return () => {
      live = false;
    };
  }, [cp]);

  // Desktop in-app browser: links call window.__codepilotOpenBrowser.
  useEffect(() => {
    if (!surface.desktop) return;
    // openLinksIn gates whether transcript links intercept into the in-app
    // panel; without the hook installed, anchors fall through to target=_blank
    // and the OS browser. `system` therefore means "never install the hook".
    // The check runs on mount and on window focus — a settings change takes
    // effect without a reload but never mid-click.
    let installed = false;
    const install = async (): Promise<void> => {
      if (installed) return;
      try {
        const snap = await cp.client.getConfig();
        if ((snap.browser?.openLinksIn ?? "browser") === "system") {
          delete window.__codepilotOpenBrowser;
          return;
        }
      } catch {
        // Config unreadable — default to the in-app panel, the historically
        // shipped behavior.
      }
      installed = true;
      window.__codepilotOpenBrowser = (u: string) => {
        setBrowserUrl(u);
        setShowTrajectory(false);
        setShowWorkspace(false);
        setShowGit(false);
      };
    };
    void install();
    const onFocus = (): void => {
      installed = false;
      void install();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      delete window.__codepilotOpenBrowser;
    };
  }, [surface.desktop, cp.client]);
  // Native menu commands: "settings" opens the panel; "check-updates" runs
  // the update check directly (via a ref so we see the latest handler).
  const checkUpdateRef = useRef<() => void>(() => {});
  useEffect(() => {
    const api = window.codepilotDesktop;
    if (!api?.onMenu) return;
    return api.onMenu((cmd) => {
      if (cmd === "check-updates") checkUpdateRef.current();
      else setShowSettings(true);
    });
  }, []);
  // The first-run guide (and any surface) can request the Settings panel via a
  // window event, so it doesn't need a direct handle to this layout's state.
  useEffect(() => {
    const open = (ev: Event): void => {
      const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
      if (
        section === "connectors" ||
        section === "custom-mcp" ||
        section === "skills" ||
        section === "remote" ||
        section === "schedule"
      ) {
        openFeature(section);
        return;
      }
      setShowSettings(true);
      if (section) {
        requestAnimationFrame(() =>
          window.dispatchEvent(new CustomEvent("codepilot:settings-nav", { detail: { section } })),
        );
      }
    };
    const openHistory = (): void => setShowSidebar(true);
    window.addEventListener("codepilot:open-settings", open);
    window.addEventListener("codepilot:open-history", openHistory);
    return () => {
      window.removeEventListener("codepilot:open-settings", open);
      window.removeEventListener("codepilot:open-history", openHistory);
    };
  }, []);
  // Global ⌘K / Ctrl+K toggles the command palette. Registered before any
  // early return so the hook order stays stable.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setShowPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const { setRef: scrollRef, elRef: scrollElRef } = useStickyScroll(
    scrollSignature(state.rows) + (state.permission ? "p" : "") + (state.question ? "q" : ""),
    { sessionKey: state.sessionId, onNearTop: () => void cp.loadOlderHistory() },
  );
  // ⌘F opens the transcript find bar; the file preview (when open) registers a
  // later scope and takes the shortcut over.
  useFindShortcut(openFind, state.rows.length > 0);
  // A session switch must not leave matches pointing at the previous transcript.
  useEffect(() => setShowFind(false), [state.sessionId]);
  const composer = useComposer(cp, draft, setDraft, t("Ask CodePilot…"));
  const connected = state.connection === "connected";
  const canBootstrap = !!(
    surface.autoConnect?.token ||
    surface.autoConnect?.url ||
    (prefs.url && prefs.token)
  );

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

  const title = state.sessions.find((s) => s.id === state.sessionId)?.title;

  const canPickWorkspace = !surface.remote && cp.client.canPickWorkspace();
  const openNewWorkspace = async (): Promise<void> => {
    if (!canPickWorkspace) return;
    const picked = await pickWorkspaceViaSystem(cp);
    if (picked) await cp.openWorkspace(picked);
  };

  const resumeInWorkspace = async (id: string, cwd: string): Promise<void> => {
    if (!sameCwd(cwd, state.cwd)) await cp.openWorkspace(cwd, { holdTranscript: true });
    await cp.resumeSession(id);
  };

  const checkForUpdate = async (): Promise<void> => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const { engine } = await cp.client.checkEngineUpdate();
      if (!engine.available) {
        cp.notify(`${t("You’re up to date")} (${engine.current})`);
      } else if (engine.canAutoApply) {
        const to = engine.latest ?? engine.tag ?? "";
        if (window.confirm(`${t("Update available")}: ${engine.current} → ${to}. ${t("Install now?")}`)) {
          const res = await cp.client.applyEngineUpdate();
          cp.notify(
            res.applied
              ? `${t("Updated to")} ${res.version}. ${t("Restart to use the new engine.")}`
              : res.message || t("Update could not be applied"),
          );
        }
      } else {
        cp.notify(`${t("Update available")}: ${engine.latest ?? engine.tag ?? ""} — ${t("run `codepilot update`")}`);
      }
    } catch (err) {
      cp.notify(describeError(err));
    } finally {
      setCheckingUpdate(false);
    }
  };
  checkUpdateRef.current = () => void checkForUpdate();

  // Build the ⌘K palette commands fresh each render (only the open palette
  // consumes them, so memoization is not worth the hook complexity). This is a
  // plain const — not a hook — so it may live after the early connect-screen
  // return above.
  const paletteCommands: PaletteCommand[] = [];
  {
    const cmds = paletteCommands;
    const act = (id: string, title: string, run: () => void, keywords?: string): void => {
      cmds.push({ id, title, group: t("Actions"), run, keywords });
    };
    act("new-chat", t("New chat / session"), () => {
      if (!state.cwd) {
        cp.notify(t("Select a workspace first, or open a new one."));
        return;
      }
      void cp.newSession();
    });
    if (state.cwd) {
      act("toggle-files", t("Toggle Files panel"), () => {
        setShowWorkspace((v) => !v);
        setWorkspaceMax(false);
        setShowTrajectory(false);
        setShowGit(false);
        setBrowserUrl(null);
      });
      act("toggle-git", t("Toggle Git panel"), () => {
        setShowGit((v) => !v);
        setShowWorkspace(false);
        setShowTrajectory(false);
        setBrowserUrl(null);
      });
    }
    if (state.sessionId) {
      act("toggle-trajectory", t("Toggle Trajectory panel"), () => {
        setShowTrajectory((v) => !v);
        setShowWorkspace(false);
        setShowGit(false);
        setBrowserUrl(null);
      });
    }
    act("settings", t("Settings"), () => setShowSettings(true));
    act("skills-connectors", t("Skills · Connectors"), () => openFeature("skills"), "mcp skills");
    act("schedule", t("Schedule"), () => openFeature("schedule"), "idle");
    act("remote", t("Remote"), () => openFeature("remote"));
    act("toggle-theme", t("Toggle theme"), () => toggleTheme());
    act("agent-view", t("Switch to Agent view"), () => onSwitch());
    if (connected && !checkingUpdate) {
      act("check-updates", t("Check for updates"), () => void checkForUpdate());
    }
    for (const s of state.sessions) {
      if (s.id === state.sessionId) continue;
      cmds.push({
        id: `session-${s.id}`,
        title: s.title || s.id,
        hint: s.cwd ? shortCwd(s.cwd) : undefined,
        group: t("Resume session"),
        keywords: s.id,
        run: () => void resumeInWorkspace(s.id, s.cwd || state.cwd),
      });
    }
    for (const ws of cp.workspaces) {
      if (sameCwd(ws, state.cwd)) continue;
      cmds.push({
        id: `ws-${ws}`,
        title: shortCwd(ws),
        hint: ws,
        group: t("Open workspace"),
        run: () => void cp.openWorkspace(ws),
      });
    }
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--color-bg)]">
      {showSidebar && (
        <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
          {surface.desktop && window.codepilotDesktop?.platform === "darwin" && (
            <div className="h-10 shrink-0 [-webkit-app-region:drag]" />
          )}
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
            onOpenNewWorkspace={() => void openNewWorkspace()}
            onNewSession={() => {
              if (!state.cwd) {
                cp.notify(t("Select a workspace first, or open a new one."));
                return;
              }
              void cp.newSession();
            }}
            onResumeSession={(id, cwd) => void resumeInWorkspace(id, cwd)}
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
      )}

      <main className={`relative min-w-0 flex-1 flex-col bg-[var(--color-bg)] ${workspaceMax && showWorkspace && state.cwd ? "hidden" : "flex"}`}>
        {!showSidebar && surface.desktop && window.codepilotDesktop?.platform === "darwin" && (
          <div className="h-10 shrink-0 [-webkit-app-region:drag]" />
        )}
        <header className={`flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 ${surface.desktop ? "[-webkit-app-region:drag]" : ""} ${surface.desktop && window.codepilotDesktop?.platform === "win32" ? "pr-[140px]" : ""}`}>
          <button type="button" className="cp-icon-btn [-webkit-app-region:no-drag]" onClick={() => setShowSidebar((v) => !v)} title={t("Sessions")}>
            <SidebarIcon className="h-4 w-4" />
          </button>
          <span className="min-w-0 truncate text-[13px] font-medium text-[var(--color-ink)]">
            {title || (state.sessionId ? state.sessionId : t("New chat"))}
          </span>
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

        <div
          key={state.sessionId ?? "none"}
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-auto"
        >
          <div ref={findRootRef} className="mx-auto w-full max-w-3xl px-5 py-6">
            {state.rows.length === 0 && !state.permission && !state.question && state.status === "idle" ? (
              <ChatEmpty
                hasSession={!!state.sessionId}
                hasWorkspace={!!state.cwd}
                canOpenWorkspace={canPickWorkspace}
                onOpenWorkspace={() => void openNewWorkspace()}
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
            <ReconnectBanner cp={cp} />
            {connected && state.status === "idle" && !state.permission && !state.question && detectTailInterrupted(state.rows) && (
              <div className="mb-2 flex items-center gap-2 rounded-sm bg-[var(--color-warn-dim)] px-3 py-1.5 text-[12px] text-[var(--color-warn)]">
                <span className="min-w-0 flex-1">{t("The previous task was interrupted (service restarted).")}</span>
                <button
                  type="button"
                  className="cp-btn-primary shrink-0 px-2.5 py-0.5 text-[11px]"
                  onClick={() => void cp.send(t("Continue"), [], [])}
                >
                  {t("Continue task")}
                </button>
              </div>
            )}
            <Composer {...composer} />
          </div>
        </div>
        {showFind && (
          <FindOverlay
            rootRef={findRootRef}
            onClose={() => setShowFind(false)}
            placeholder={t("Find in conversation…")}
            focusKey={findKey}
            onQueryChange={onFindQuery}
          />
        )}
      </main>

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
      {connected && showGit && state.cwd && (
        <GitPanel client={cp.client} cwd={state.cwd} sessionId={state.sessionId} onClose={() => setShowGit(false)} />
      )}
      {browserUrl && (
        <BrowserPanel
          url={browserUrl}
          onClose={() => setBrowserUrl(null)}
          onOpenExternally={
            window.codepilotDesktop ? (u) => window.open(u, "_blank", "noopener,noreferrer") : undefined
          }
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
          onOpenExternally={
            window.codepilotDesktop
              ? (p) => void openResolvedPath(cp.client, state.cwd, p)
              : undefined
          }
        />
      )}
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
    </div>
  );
}
