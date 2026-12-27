import { useEffect, useRef, useState } from "react";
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

function attachBrowserHostEffect(
  desktopSurface: boolean,
  connection: WebState["connection"],
  sessionId: WebState["sessionId"],
  client: WebCp["client"],
  agentBrowserContainerRef: { current: HTMLDivElement | null },
  browserHostRef: { current: BrowserHostController | null },
): void {
  if (!desktopSurface || connection !== "connected" || !sessionId) return;
  const transport = client.browserHostTransport();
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
        window.codepilotDesktop?.requestWebviewLease?.("codepilot-agent");
        return element as never;
      },
    });
  }
  void browserHostRef.current.attachSession(sessionId);
}

function disposeBrowserHostEffect(desktopSurface: boolean, browserHostRef: { current: BrowserHostController | null }): (() => void) | undefined {
  if (!desktopSurface) return;
  return () => {
    browserHostRef.current?.dispose();
    browserHostRef.current = null;
  };
}

function subscribeAgentBrowserActiveEffect(
  desktopSurface: boolean,
  setAgentBrowserOpen: React.Dispatch<React.SetStateAction<boolean>>,
): (() => void) | undefined {
  if (!desktopSurface) return;
  return onBrowserHostAgentActive((active) => {
    if (active) setAgentBrowserOpen(true);
  });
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

interface BrowserIntegration {
  browserUrl: string | null;
  setBrowserUrl: React.Dispatch<React.SetStateAction<string | null>>;
  agentBrowserOpen: boolean;
  setAgentBrowserOpen: React.Dispatch<React.SetStateAction<boolean>>;
  agentBrowserContainerRef: React.RefObject<HTMLDivElement>;
  browserHostRef: React.RefObject<BrowserHostController | null>;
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
  const [agentBrowserOpen, setAgentBrowserOpen] = useState(false);
  const agentBrowserContainerRef = useRef<HTMLDivElement>(null);
  const browserHostRef = useRef<BrowserHostController | null>(null);
  const panelSettersRef = useRef({
    setShowTrajectory,
    setShowWorkspace,
    setShowGit,
  });
  panelSettersRef.current = { setShowTrajectory, setShowWorkspace, setShowGit };
  // Remote daemons mean the visible browser must egress from the daemon's
  // network or `localhost` points at the wrong machine. The decision is pure
  // topology; activation re-runs when the connection changes so a redialed
  // endpoint re-applies.
  useEffect(() => configureBrowserTunnelEffect(surface.desktop, state.connection, cp.client), [surface.desktop, state.connection, cp.client]);
  // Offer this client's visible browser to the daemon for the active session.
  // Desktop surfaces only; the offer is a capability, not a control transfer —
  // the panel opens on its own when the agent actually starts browsing.
  useEffect(
    () => attachBrowserHostEffect(surface.desktop, state.connection, state.sessionId, cp.client, agentBrowserContainerRef, browserHostRef),
    [surface.desktop, state.connection, state.sessionId, cp.client],
  );
  // Dispose the controller only when the desktop surface itself goes away.
  useEffect(() => disposeBrowserHostEffect(surface.desktop, browserHostRef), [surface.desktop]);
  // Visible consent: the panel opens on its own the moment the agent starts
  // driving the browser — watching it work IS the consent surface.
  useEffect(() => subscribeAgentBrowserActiveEffect(surface.desktop, setAgentBrowserOpen), [surface.desktop]);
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
  return {
    browserUrl,
    setBrowserUrl,
    agentBrowserOpen,
    setAgentBrowserOpen,
    agentBrowserContainerRef,
    browserHostRef,
    checkingUpdate,
    setCheckingUpdate,
  };
}
