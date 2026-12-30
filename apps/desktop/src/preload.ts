// The only bridge between the page and Electron: `window.codepilotDesktop`
// (declared in apps/web/src/App.tsx).

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("codepilotDesktop", {
  platform: process.platform,
  /** Mint a one-shot attach lease for an allowed webview partition. The
   * main process refuses a guest that arrives without a matching lease. */
  requestWebviewLease: (partition: string): boolean => ipcRenderer.sendSync("codepilot:webview-lease", partition) === true,
  /** Keep the native window-control overlay colors in step with the app's
   * own resolved theme (the OS theme is irrelevant to in-app dark/light). */
  setTitleBarTheme: (theme: "light" | "dark" | { color: string; symbolColor: string }): void => {
    void ipcRenderer.invoke("codepilot:titlebar-theme", theme);
  },
  /** Open one application menu under the in-window title bar. */
  popupMenu: (id: "file" | "edit" | "view" | "help", x: number, y: number): Promise<void> => ipcRenderer.invoke("codepilot:popup-menu", id, x, y),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("codepilot:pick-folder"),
  openPath: (path: string): void => {
    void ipcRenderer.invoke("codepilot:open-path", path);
  },
  /** Current LAN-access preference (daemon bound to 0.0.0.0 for phone QR). */
  getLanAccess: (): Promise<boolean> => ipcRenderer.invoke("codepilot:get-lan-access"),
  /** Live daemon endpoint (url without token + the current token), so the SPA
   * can redial after the daemon restarted and minted a fresh token. */
  getDaemonEndpoint: (): Promise<{ url: string; token?: string } | null> => ipcRenderer.invoke("codepilot:get-daemon-endpoint"),
  /** Toggle LAN access; the main process restarts the shared daemon so the
   * change takes effect immediately. Resolves to the new value. */
  setLanAccess: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke("codepilot:set-lan-access", enabled),
  /** Reflect running/waiting activity on the taskbar/dock icon. */
  setActivityState: (state: { running: boolean; waiting: boolean; description?: string }): void => {
    void ipcRenderer.invoke("codepilot:activity-state", state);
  },
  /** Native OS notification. Action buttons route a click back to the UI. */
  showNotification: (payload: {
    id: string;
    title: string;
    body: string;
    actions?: Array<{ id: string; text: string }>;
  }): Promise<boolean> => ipcRenderer.invoke("codepilot:notify", payload),
  /** Notification body/action clicks forwarded from the main process. */
  onNotificationEvent: (handler: (event: { kind: "click" | "action"; id: string; actionId?: string }) => void): (() => void) => {
    const listener = (_event: unknown, payload: { kind: "click" | "action"; id: string; actionId?: string }): void => handler(payload);
    ipcRenderer.on("codepilot:notification-event", listener);
    return () => ipcRenderer.removeListener("codepilot:notification-event", listener);
  },
  /** CDP bridge for browser-host network capture. Narrow by design: the main
   * process only attaches webview guests and only forwards Network.* — the
   * bridge must never become a general debugging escape hatch. */
  cdpAttach: (webcontentsId: number): Promise<boolean> => ipcRenderer.invoke("codepilot:cdp-attach", webcontentsId),
  cdpCommand: (webcontentsId: number, method: string, params?: Record<string, unknown>): Promise<unknown> =>
    ipcRenderer.invoke("codepilot:cdp-command", webcontentsId, method, params),
  /** Capture a webview in the main process: calling NativeImage.toPNG() from
   * a sandboxed renderer crashes it (Electron <= 42). */
  browserCaptureGuest: (
    webcontentsId: number,
  ): Promise<{ pngBase64: string; width?: number; height?: number } | null> =>
    ipcRenderer.invoke("codepilot:browser-capture-guest", webcontentsId),
  /** Point the agent browser's dedicated partition at the daemon's tunnel
   * proxy and register the credential answerer for it. Narrow by design: the
   * partition must carry the reserved agent prefix — the main process refuses
   * to re-proxy the application's own session, which would reroute (and break)
   * the daemon connection itself. */
  configureBrowserTunnel: (config: { partition: string; proxyHost: string; proxyPort: number; token: string }): Promise<boolean> =>
    ipcRenderer.invoke("codepilot:browser-tunnel", config),
  /** Download capture for the agent browser's partition. The main process
   * owns the will-download hook; the renderer supplies the controlled
   * directory and receives completed-entry summaries back. */
  /** Load unpacked extensions into the agent browser's partition. Paths are
   * validated absolute and deduped main-side; loading is a deliberate user
   * configuration, never something a page or session can trigger. */
  loadBrowserExtensions: (paths: string[]): Promise<number> => ipcRenderer.invoke("codepilot:browser-load-extensions", paths),
  browserDownloadsConfigure: (dir: string): Promise<boolean> => ipcRenderer.invoke("codepilot:browser-downloads-configure", dir),
  /** Upload byte transport: probe whether upload paths exist on this
   * machine and stage byte-carrying payloads into the controlled staging
   * root. Narrow by design — probing is boolean-only and staging can never
   * write outside the main process's randomized per-file directories. */
  browserUploadProbeFiles: (paths: string[]): Promise<boolean[]> => ipcRenderer.invoke("codepilot:browser-upload-probe", paths),
  browserUploadStageFile: (name: string, bytesBase64: string): Promise<string | null> =>
    ipcRenderer.invoke("codepilot:browser-upload-stage", name, bytesBase64),
  /** Byte serving for remote download pull — the main process answers only
   * inside the controlled download directory. */
  browserReadFileBytes: (path: string): Promise<string | null> => ipcRenderer.invoke("codepilot:browser-read-file-bytes", path),
  onBrowserDownloadEvent: (handler: (webcontentsId: number, entry: unknown) => void): (() => void) => {
    const listener = (_event: unknown, webcontentsId: number, entry: unknown): void => handler(webcontentsId, entry);
    ipcRenderer.on("codepilot:browser-download-event", listener);
    return () => ipcRenderer.removeListener("codepilot:browser-download-event", listener);
  },
  onCdpEvent: (handler: (webcontentsId: number, method: string, params: unknown) => void): (() => void) => {
    const listener = (_event: unknown, webcontentsId: number, method: string, params: unknown): void => handler(webcontentsId, method, params);
    ipcRenderer.on("codepilot:cdp-event", listener);
    return () => ipcRenderer.removeListener("codepilot:cdp-event", listener);
  },
  /** Subscribe to native-menu commands. Returns an unsubscribe function. */
  onMenu: (handler: (cmd: "settings" | "check-updates") => void): (() => void) => {
    const onSettings = (): void => handler("settings");
    const onCheck = (): void => handler("check-updates");
    ipcRenderer.on("codepilot:menu-settings", onSettings);
    ipcRenderer.on("codepilot:menu-check-updates", onCheck);
    return () => {
      ipcRenderer.removeListener("codepilot:menu-settings", onSettings);
      ipcRenderer.removeListener("codepilot:menu-check-updates", onCheck);
    };
  },
});
