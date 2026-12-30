import { BrowserWindow, Menu, Notification, app, dialog, ipcMain, nativeImage, nativeTheme, shell } from "electron";
import { isAbsolute } from "node:path";
import { writeFileSync } from "node:fs";

import { readLiveServeInfo, type ServeInfo } from "@codepilot/protocol/serve-info";
import { parseReference } from "@codepilot/protocol/paths";

import { saveSettings } from "./settings.js";
import { appNavigationAllowed, externalOpenUrl } from "./security.js";
import { TITLE_BAR_HEIGHT, menuCopy, parseTitleBarTheme, titleBarColors } from "./titleBar.js";
import { hostState, settings, settingsFile } from "./hostState.js";
import { discoverOrStartDaemon, preloadPath, resolveWebRoot, restartDaemon } from "./daemonHost.js";
import { pageUrl } from "./pageUrl.js";
import {
  buildWindowsToastXml,
  type DesktopNotificationAction,
  type DesktopNotificationEvent,
} from "./notificationProtocol.js";

let mainWindow: BrowserWindow | null = null;
const queuedNotificationEvents: DesktopNotificationEvent[] = [];

function notificationWindow(): BrowserWindow | undefined {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
}

/** Focus the app window and forward notification clicks/actions to the UI. */
export function deliverNotificationEvent(event: DesktopNotificationEvent): void {
  const win = notificationWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  if (win.webContents.isLoading()) {
    queuedNotificationEvents.push(event);
    return;
  }
  win.webContents.send("codepilot:notification-event", event);
}

function sendToUi(channel: string): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  win?.webContents.send(channel);
}

export function buildMenu(): void {
  const isMac = process.platform === "darwin";
  const appName = "CodePilot Agent";
  const copy = menuCopy(app.getLocale());

  const settingsItem = {
    label: copy.settings,
    accelerator: "CmdOrCtrl+,",
    click: () => sendToUi("codepilot:menu-settings"),
  };
  const checkUpdatesItem = {
    label: copy.updates,
    click: () => sendToUi("codepilot:menu-check-updates"),
  };
  const lanAccessItem = {
    label: copy.lan,
    type: "checkbox" as const,
    checked: settings.lanAccess === true,
    click: (item: Electron.MenuItem) => {
      settings.lanAccess = item.checked;
      saveSettings(settingsFile, settings);
      void restartDaemon();
    },
  };

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: appName,
            submenu: [
              { role: "about" as const },
              checkUpdatesItem,
              { type: "separator" as const },
              settingsItem,
              { type: "separator" as const },
              lanAccessItem,
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      id: "file",
      label: copy.file,
      submenu: [...(isMac ? [] : [settingsItem, lanAccessItem, { type: "separator" as const }]), { role: "close" as const }],
    },
    {
      id: "edit",
      label: copy.edit,
      submenu: [
        { role: "undo" as const },
        { role: "redo" as const },
        { type: "separator" as const },
        { role: "cut" as const },
        { role: "copy" as const },
        { role: "paste" as const },
        { role: "selectAll" as const },
      ],
    },
    {
      id: "view",
      label: copy.view,
      submenu: [
        { role: "reload" as const },
        { role: "toggleDevTools" as const },
        { type: "separator" as const },
        { role: "resetZoom" as const },
        { role: "zoomIn" as const },
        { role: "zoomOut" as const },
        { type: "separator" as const },
        { role: "togglefullscreen" as const },
      ],
    },
    {
      id: "window",
      label: copy.window,
      submenu: [
        { role: "minimize" as const },
        { role: "zoom" as const },
        ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : [{ role: "close" as const }]),
      ],
    },
    {
      id: "help",
      label: copy.help,
      submenu: [checkUpdatesItem],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export async function createWindow(folder: string | null, bootDaemon?: Promise<ServeInfo>): Promise<void> {
  const webRoot = resolveWebRoot();
  if (!webRoot) {
    dialog.showErrorBox("CodePilot Agent", "The web UI is not built. Run `pnpm --filter @codepilot/web build`.");
    app.quit();
    return;
  }
  hostState.webRootPath = webRoot;
  hostState.currentFolder = folder;

  if (!hostState.daemon) {
    try {
      hostState.daemon = await (bootDaemon ?? discoverOrStartDaemon(folder ?? app.getPath("home")));
    } catch (err) {
      dialog.showErrorBox("CodePilot Agent", `Could not start the CodePilot engine: ${err instanceof Error ? err.message : String(err)}`);
      app.quit();
      return;
    }
  }

  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: "CodePilot Agent",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0b0c0e" : "#f5f6f8",
    autoHideMenuBar: true,
    ...(mac
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 18 },
        }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            ...titleBarColors(nativeTheme.shouldUseDarkColors ? "dark" : "light"),
            height: TITLE_BAR_HEIGHT,
          },
        }),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    const external = externalOpenUrl(url);
    if (external) void shell.openExternal(external);
    return { action: "deny" };
  });
  win.webContents.on("context-menu", (_ev, props) => {
    const template: Electron.MenuItemConstructorOptions[] = [];
    if (props.isEditable) {
      template.push(
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut", enabled: props.editFlags.canCut },
        { role: "copy", enabled: props.editFlags.canCopy },
        { role: "paste", enabled: props.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll" },
      );
    } else if (props.selectionText.trim().length > 0) {
      template.push({ role: "copy" }, { role: "selectAll" });
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    process.stderr.write(`[desktop] page failed to load (${code} ${desc}): ${url}\n`);
  });
  let lastRendererRecoveryAt = 0;
  win.webContents.on("render-process-gone", (_e, details) => {
    process.stderr.write(`[desktop] renderer gone: ${details.reason} (exit ${details.exitCode})\n`);
    if (win.isDestroyed() || details.reason === "clean-exit") return;
    // Recover a crashed renderer instead of leaving a white frame. Throttle
    // to one reload per few seconds so a persistent crash cannot spin.
    const now = Date.now();
    if (now - lastRendererRecoveryAt < 5_000) return;
    lastRendererRecoveryAt = now;
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.reload();
    }, 250);
  });
  if (process.env.CODEPILOT_DESKTOP_DEBUG) {
    win.webContents.on("console-message", (...args: unknown[]) => {
      const ev = args[0] as { message?: string; level?: string } | undefined;
      const msg = typeof args[2] === "string" ? args[2] : (ev?.message ?? "");
      process.stderr.write(`[renderer] ${msg}\n`);
    });
    process.stderr.write(`[desktop] loading ${pageUrl(webRoot, hostState.daemon as ServeInfo, folder).slice(0, 110)}\n`);
  }
  win.webContents.on("will-navigate", (ev, url) => {
    const root = hostState.webRootPath ?? webRoot;
    if (!root || !appNavigationAllowed(url, root)) {
      ev.preventDefault();
      const external = externalOpenUrl(url);
      if (external) void shell.openExternal(external);
    }
  });
  win.once("ready-to-show", () => win.show());
  win.on("focus", () => {
    win.flashFrame(false);
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  mainWindow = win;
  win.webContents.on("did-finish-load", () => {
    while (queuedNotificationEvents.length > 0 && !win.isDestroyed()) {
      const event = queuedNotificationEvents.shift();
      if (event) win.webContents.send("codepilot:notification-event", event);
    }
  });
  await win.loadURL(pageUrl(webRoot, hostState.daemon, folder));

  const shot = process.env.CODEPILOT_DESKTOP_SCREENSHOT;
  if (shot) {
    const delayMs = Number(process.env.CODEPILOT_DESKTOP_SCREENSHOT_DELAY ?? "2500");
    setTimeout(async () => {
      writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, delayMs);
  }
}

export function registerWindowIpc(): void {
  // Taskbar/dock activity badge icons (16px PNG data URLs generated from a
  // simple colored dot; transparent outside the dot).
  const RUNNING_ICON =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAALElEQVR4nGNgGJ7Auunbf2yYIs1EGUJIM0FDRg2gggHEGIJXMyFDIaI89AAAcL/tMbuP30MAAAAAElFTkSuQmCC";
  const WAITING_ICON =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAALElEQVR4nGNgGJ7g6zzu/9gwRZqJMoSQZoKGjBpABQOIMQSvZkKGEKV56AEAU0nl+clY+BgAAAAASUVORK5CYII=";
  ipcMain.handle("codepilot:activity-state", (ev, raw: unknown) => {
    const win = BrowserWindow.fromWebContents(ev.sender);
    if (!win) return;
    const state = (raw && typeof raw === "object" ? raw : {}) as { running?: unknown; waiting?: unknown; description?: unknown };
    const running = state.running === true;
    const waiting = state.waiting === true;
    const active = running || waiting;
    const description = typeof state.description === "string" ? state.description.slice(0, 200) : waiting ? "CodePilot needs attention" : "CodePilot is running";
    if (process.platform === "win32") {
      const icon = active ? nativeImage.createFromDataURL(waiting ? WAITING_ICON : RUNNING_ICON) : null;
      if (icon && !icon.isEmpty()) win.setOverlayIcon(icon, description);
      else win.setOverlayIcon(null, "");
    } else if (process.platform === "darwin") {
      app.dock?.setBadge(waiting ? "!" : running ? "●" : "");
    } else if (process.platform === "linux") {
      app.setBadgeCount(active ? 1 : 0);
    }
    if (waiting && !win.isFocused()) win.flashFrame(true);
    else if (!waiting) win.flashFrame(false);
  });

  ipcMain.handle("codepilot:notify", (_ev, raw: unknown): boolean => {
    if (!Notification.isSupported()) return false;
    const payload = (raw && typeof raw === "object" ? raw : {}) as {
      id?: unknown;
      title?: unknown;
      body?: unknown;
      actions?: unknown;
    };
    const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 200) : "";
    const body = typeof payload.body === "string" ? payload.body.trim().slice(0, 800) : "";
    if (!title) return false;
    const id =
      typeof payload.id === "string" && payload.id.trim() ? payload.id.trim().slice(0, 200) : `codepilot-${Date.now()}`;
    const actions: DesktopNotificationAction[] = [];
    if (Array.isArray(payload.actions)) {
      for (const item of payload.actions.slice(0, 3)) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { id?: unknown; text?: unknown };
        if (typeof rec.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(rec.id)) continue;
        if (typeof rec.text !== "string" || !rec.text.trim()) continue;
        actions.push({ id: rec.id, text: rec.text.trim().slice(0, 40) });
      }
    }
    const useWindowsToast = process.platform === "win32" && actions.length > 0;
    const n = useWindowsToast
      ? new Notification({
          toastXml: buildWindowsToastXml({ id, title, body, actions }),
        })
      : new Notification({
          title,
          body,
          silent: false,
          ...(actions.length > 0
            ? { actions: actions.map((action) => ({ type: "button" as const, text: action.text })) }
            : {}),
        });
    n.on("click", () => {
      deliverNotificationEvent({ kind: "click", id });
    });
    if (process.platform !== "win32" && actions.length > 0) {
      n.on("action", (_event, index) => {
        const action = actions[index];
        if (action) deliverNotificationEvent({ kind: "action", id, actionId: action.id });
      });
    }
    n.on("failed", (_event, error) => {
      process.stderr.write(`[desktop] notification failed: ${error}\n`);
    });
    n.show();
    return true;
  });

  ipcMain.handle("codepilot:titlebar-theme", (ev, theme: unknown) => {
    const colors = parseTitleBarTheme(theme);
    if (!colors) return;
    const wc = ev.sender;
    const win = BrowserWindow.fromWebContents(wc);
    if (!win || process.platform === "darwin") return;
    win.setTitleBarOverlay({
      ...colors,
      height: TITLE_BAR_HEIGHT,
    });
  });

  const POPUP_MENUS = new Set(["file", "edit", "view", "help"]);
  ipcMain.handle("codepilot:popup-menu", (ev, id: unknown, x: unknown, y: unknown) => {
    if (typeof id !== "string" || !POPUP_MENUS.has(id)) return;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const win = BrowserWindow.fromWebContents(ev.sender);
    const item = Menu.getApplicationMenu()?.items.find((entry) => entry.id === id);
    if (!win || !item?.submenu) return;
    const zoom = win.webContents.getZoomFactor();
    item.submenu.popup({
      window: win,
      x: Math.round(x * zoom),
      y: Math.round(y * zoom),
    });
  });

  ipcMain.handle("codepilot:pick-folder", async (ev) => {
    const win = BrowserWindow.fromWebContents(ev.sender);
    const opts = {
      properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
      defaultPath: settings.lastFolder,
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const folder = res.canceled ? null : (res.filePaths[0] ?? null);
    if (folder) {
      settings.lastFolder = folder;
      saveSettings(settingsFile, settings);
    }
    return folder;
  });

  ipcMain.handle("codepilot:open-path", async (_ev, path: unknown) => {
    if (typeof path !== "string") return;
    const cleaned = parseReference(path).path;
    if (!isAbsolute(cleaned)) return;
    const err = await shell.openPath(cleaned);
    if (err) dialog.showErrorBox("CodePilot Agent", err);
  });

  ipcMain.handle("codepilot:get-lan-access", () => settings.lanAccess === true);

  ipcMain.handle("codepilot:get-daemon-endpoint", async () => {
    let info = await readLiveServeInfo();
    if (!info) {
      try {
        info = hostState.daemon = await discoverOrStartDaemon(hostState.currentFolder ?? app.getPath("home"));
      } catch {
        return null;
      }
    }
    const url = new URL(info.url);
    url.searchParams.delete("token");
    return { url: url.toString(), token: info.token || undefined };
  });

  ipcMain.handle("codepilot:set-lan-access", async (_ev, enabled: unknown) => {
    const next = enabled === true;
    if (settings.lanAccess !== next) {
      settings.lanAccess = next;
      saveSettings(settingsFile, settings);
      buildMenu();
      await restartDaemon();
    }
    return settings.lanAccess === true;
  });
}
