import { useCallback, useEffect, useRef, useState } from "react";
import { BrowserHostController } from "../browser/controller.js";
import { onBrowserHostAgentActive } from "../browser/hostClient.js";
import { maybeConfigureBrowserTunnel } from "../browser/tunnel.js";
import type { Surface } from "../surface.js";
import type { LayoutProps } from "./layoutTypes.js";

type WebCp = LayoutProps["cp"];
type WebState = WebCp["state"];

function configureBrowserTunnelEffect(desktopSurface: boolean, connection: WebState["connection"], client: WebCp["client"]): void {
  if (!desktopSurface || connection !== "connected") return;
  const endpoint = client.daemonEndpoint();
  const desktop = window.codepilotDesktop;
  void maybeConfigureBrowserTunnel({
    desktop:
      desktop?.configureBrowserTunnel !== undefined
        ? {
            configureBrowserTunnel: (config) => desktop.configureBrowserTunnel!(config),
          }
        : undefined,
    endpoint: endpoint ? { url: endpoint.url, token: endpoint.token } : undefined,
    partition: "codepilot-agent",
  });
}

function disposeBrowserHostEffect(desktopSurface: boolean, browserHostRef: { current: BrowserHostController | null }): (() => void) | undefined {
  if (!desktopSurface) return;
  return () => {
    browserHostRef.current?.dispose();
    browserHostRef.current = null;
  };
}

function loadBrowserExtensionsEffect(cp: WebCp): (() => void) | undefined {
  const bridge = (
    window as {
      codepilotDesktop?: {
        loadBrowserExtensions?: (paths: string[]) => Promise<number>;
      };
    }
  ).codepilotDesktop;
  if (!bridge?.loadBrowserExtensions) return;
  let live = true;
  void cp.client
    .getConfig()
    .then((snap) => {
      if (!live) return;
      const list = snap.browser?.extensions ?? [];
      if (list.length > 0) void bridge.loadBrowserExtensions!(list);
    })
    .catch(() => {});
  return () => {
    live = false;
  };
}

function installOpenBrowserHookEffect(
  desktopSurface: boolean,
  client: WebCp["client"],
  setBrowserUrl: React.Dispatch<React.SetStateAction<string | null>>,
  setShowTrajectory: React.Dispatch<React.SetStateAction<boolean>>,
  setShowWorkspace: React.Dispatch<React.SetStateAction<boolean>>,
  setShowGit: React.Dispatch<React.SetStateAction<boolean>>,
): (() => void) | undefined {
  if (!desktopSurface) return;
  // openLinksIn gates whether transcript links intercept into the in-app
  // panel; without the hook installed, anchors fall through to target=_blank
  // and the OS browser. `system` therefore means "never install the hook".
  // The check runs on mount and on window focus — a settings change takes
  // effect without a reload but never mid-click.
  let installed = false;
  const install = async (): Promise<void> => {
    if (installed) return;
    try {
      const snap = await client.getConfig();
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
}

/** One presentable agent-browser panel. Every session that offered a host
 * keeps a persistent panel/container in the tree; only the active session's
 * panel can dock, while the others park offscreen so their webviews keep
 * rendering for background browser work. */
export interface AgentBrowserPanelView {
  sessionId: string;
  open: boolean;
  active: boolean;
  container: HTMLDivElement;
}

interface BrowserIntegration {
  browserUrl: string | null;
  setBrowserUrl: React.Dispatch<React.SetStateAction<string | null>>;
  agentBrowserPanels: AgentBrowserPanelView[];
  /** Whether the current session's panel is docked. */
  agentBrowserOpen: boolean;
  /** Whether the agent is currently driving the current session's browser. */
  agentBrowserActive: boolean;
  toggleAgentBrowser(): void;
  closeAgentBrowser(sessionId: string): void;
  stopAgentBrowser(sessionId: string): void;
  checkingUpdate: boolean;
  setCheckingUpdate: React.Dispatch<React.SetStateAction<boolean>>;
}

export function useBrowserIntegration(
  cp: WebCp,
  surface: Surface,
  state: WebState,
  setShowTrajectory: React.Dispatch<React.SetStateAction<boolean>>,
  setShowWorkspace: React.Dispatch<React.SetStateAction<boolean>>,
  setShowGit: React.Dispatch<React.SetStateAction<boolean>>,
): BrowserIntegration {
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [sessionIds, setSessionIds] = useState<string[]>([]);
  const containersRef = useRef(new Map<string, HTMLDivElement>());
  const [openBySession, setOpenBySession] = useState<Record<string, boolean>>({});
  const [activeBySession, setActiveBySession] = useState<Record<string, boolean>>({});
  const browserHostRef = useRef<BrowserHostController | null>(null);
  const panelSettersRef = useRef({
    setShowTrajectory,
    setShowWorkspace,
    setShowGit,
  });
  panelSettersRef.current = { setShowTrajectory, setShowWorkspace, setShowGit };

  const ensureSessionContainer = useCallback((sessionId: string): HTMLDivElement => {
    const existing = containersRef.current.get(sessionId);
    if (existing) return existing;
    const container = document.createElement("div");
    // Same webview sizing contract the single-panel layout used: the active
    // session's panel mounts this element as its flexible body.
    container.className = "min-h-0 flex-1 [&>webview]:h-full [&>webview]:w-full";
    containersRef.current.set(sessionId, container);
    setSessionIds([...containersRef.current.keys()]);
    return container;
  }, []);

  // Remote daemons mean the visible browser must egress from the daemon's
  // network or `localhost` points at the wrong machine. The decision is pure
  // topology; activation re-runs when the connection changes so a redialed
  // endpoint re-applies.
  useEffect(() => configureBrowserTunnelEffect(surface.desktop, state.connection, cp.client), [surface.desktop, state.connection, cp.client]);

  // Register the active session as a panel/container before the attach effect
  // below hands its browser surface to the daemon.
  useEffect(() => {
    if (!surface.desktop || state.connection !== "connected" || !state.sessionId) return;
    ensureSessionContainer(state.sessionId);
  }, [surface.desktop, state.connection, state.sessionId, ensureSessionContainer]);

  // Offer the browser surface for every visited session. Attachments persist
  // across session switches: only a real transport swap or explicit stop
  // detaches a session's host.
  useEffect(() => {
    if (!surface.desktop || state.connection !== "connected") return;
    const transport = cp.client.browserHostTransport();
    if (!transport) return;
    let controller = browserHostRef.current;
    if (!controller || controller.transport !== transport) {
      controller?.dispose();
      // A new peer cannot adopt webviews created under the old connection.
      for (const container of containersRef.current.values()) {
        if (container.childNodes.length > 0) container.replaceChildren();
      }
      setActiveBySession({});
      controller = new BrowserHostController({
        transport,
        containerForSession: (sessionId) => ({
          appendChild: (child) => {
            const container = containersRef.current.get(sessionId);
            if (!container) throw new Error(`no browser container for session ${sessionId}`);
            return container.appendChild(child as Node);
          },
        }),
        createWebviewElement: () => {
          // The agent browser lives in its own isolated partition: cookies and
          // storage never mix with the operator's browsing, and the session is
          // the only thing the tunnel proxy may re-route — the application's
          // own daemon connection must keep its direct path.
          const element = document.createElement("webview");
          element.setAttribute("partition", "codepilot-agent");
          window.codepilotDesktop?.requestWebviewLease?.("codepilot-agent");
          return element as never;
        },
      });
      browserHostRef.current = controller;
    }
    for (const sessionId of containersRef.current.keys()) {
      void controller.attachSession(sessionId);
    }
  }, [surface.desktop, state.connection, sessionIds, cp.client]);

  // Dispose the controller only when the desktop surface itself goes away.
  useEffect(() => disposeBrowserHostEffect(surface.desktop, browserHostRef), [surface.desktop]);

  // Visible consent is per-session: the owning panel auto-opens when the
  // agent begins driving that session's browser, while a panel the user closed
  // stays parked and can be reopened from the header toggle.
  useEffect(() => {
    if (!surface.desktop) return;
    return onBrowserHostAgentActive((sessionId, active) => {
      setActiveBySession((prev) => (prev[sessionId] === active ? prev : { ...prev, [sessionId]: active }));
      if (active) {
        setOpenBySession((prev) => (prev[sessionId] === true ? prev : { ...prev, [sessionId]: true }));
      }
    });
  }, [surface.desktop]);

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  // Desktop-only: push the configured unpacked extensions into the agent
  // browser partition once per app run. The bridge exists only under the
  // desktop preload — web sessions have no extension-capable partition.
  useEffect(() => loadBrowserExtensionsEffect(cp), [cp]);

  // Desktop in-app browser: links call window.__codepilotOpenBrowser.
  useEffect(() => {
    const { setShowTrajectory, setShowWorkspace, setShowGit } = panelSettersRef.current;
    return installOpenBrowserHookEffect(surface.desktop, cp.client, setBrowserUrl, setShowTrajectory, setShowWorkspace, setShowGit);
  }, [surface.desktop, cp.client]);

  const activeSessionId = state.sessionId;
  const agentBrowserOpen = !!activeSessionId && openBySession[activeSessionId] === true;
  const agentBrowserActive = !!activeSessionId && activeBySession[activeSessionId] === true;
  const agentBrowserPanels: AgentBrowserPanelView[] = sessionIds
    .map((sessionId) => {
      const container = containersRef.current.get(sessionId);
      if (!container) return null;
      return {
        sessionId,
        open: sessionId === activeSessionId && openBySession[sessionId] === true,
        active: activeBySession[sessionId] === true,
        container,
      };
    })
    .filter((panel): panel is AgentBrowserPanelView => panel !== null);

  const toggleAgentBrowser = (): void => {
    const sessionId = activeSessionId;
    if (!sessionId) return;
    const nextOpen = openBySession[sessionId] !== true;
    setOpenBySession((prev) => ({ ...prev, [sessionId]: nextOpen }));
    if (!nextOpen || !surface.desktop || state.connection !== "connected") return;
    ensureSessionContainer(sessionId);
    const transport = cp.client.browserHostTransport();
    const controller = browserHostRef.current;
    if (transport && controller && controller.transport === transport) {
      void controller.attachSession(sessionId);
    }
  };

  const closeAgentBrowser = (sessionId: string): void => {
    setOpenBySession((prev) => ({ ...prev, [sessionId]: false }));
  };

  const stopAgentBrowser = (sessionId: string): void => {
    browserHostRef.current?.stop(sessionId);
    containersRef.current.get(sessionId)?.replaceChildren();
    setOpenBySession((prev) => ({ ...prev, [sessionId]: false }));
  };

  return {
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
  };
}
