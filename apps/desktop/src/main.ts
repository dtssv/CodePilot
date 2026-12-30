// CodePilot Agent: a desktop window around the shared web UI. The engine is
// the shared local daemon (`codepilot serve --daemon`). The window loads the
// SPA over `file://` and connects via `?ws=&token=`.

import { BrowserWindow, app } from "electron";
import { homedir } from "node:os";
import { resolve } from "node:path";

import "./userData.js";
import { initialFolder, saveSettings } from "./settings.js";
import { settings, settingsFile, hostState } from "./hostState.js";
import { discoverOrStartDaemon, resolveWebRoot } from "./daemonHost.js";
import { buildMenu, createWindow, deliverNotificationEvent, registerWindowIpc } from "./window.js";
import { NOTIFICATION_PROTOCOL, findNotificationUri, parseNotificationUri } from "./notificationProtocol.js";
import { registerCdpBridge } from "./cdpBridge.js";
import { registerBrowserGuests } from "./browserGuests.js";
import { startDesktopUpdateWatcher } from "./update.js";

app.setName("CodePilot Agent");
if (process.platform === "win32") app.setAppUserModelId("com.codepilot.agent");

// Isolated test/smoke profiles keep their own userData and must not contend
// with a running production instance for the single-instance lock.
const hasInstanceLock = !!process.env.CODEPILOT_DESKTOP_USER_DATA || app.requestSingleInstanceLock();
if (!hasInstanceLock) app.quit();

registerWindowIpc();
registerCdpBridge();
registerBrowserGuests();

function registerNotificationProtocol(): void {
  if (process.platform !== "win32") return;
  const script = process.argv[1];
  if (process.defaultApp && script) {
    app.setAsDefaultProtocolClient(NOTIFICATION_PROTOCOL, process.execPath, [resolve(script)]);
  } else {
    app.setAsDefaultProtocolClient(NOTIFICATION_PROTOCOL);
  }
}

function handleNotificationArgv(argv: readonly string[]): boolean {
  const raw = findNotificationUri(argv);
  if (!raw) return false;
  const event = parseNotificationUri(raw);
  if (!event) return false;
  deliverNotificationEvent(event);
  return true;
}

app.on("second-instance", (_event, argv) => {
  if (handleNotificationArgv(argv)) return;
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Start the shared engine as soon as the main process is up so its cold boot
// overlaps Electron's own ready/window initialization instead of running after
// the window has already waited for it.
const bootFolder = hasInstanceLock ? initialFolder(process.argv.slice(app.isPackaged ? 1 : 2), settings, process.cwd()) : null;
if (bootFolder) {
  settings.lastFolder = bootFolder;
  saveSettings(settingsFile, settings);
}
let bootDaemon: ReturnType<typeof discoverOrStartDaemon> | null = null;
if (hasInstanceLock) {
  const webRoot = resolveWebRoot();
  if (webRoot) {
    hostState.webRootPath = webRoot;
    bootDaemon = discoverOrStartDaemon(bootFolder ?? homedir());
    void bootDaemon.catch(() => {});
  }
}

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow(settings.lastFolder ?? null);
  }
});

void app.whenReady().then(async () => {
  registerNotificationProtocol();
  startDesktopUpdateWatcher();
  buildMenu();
  await createWindow(bootFolder, bootDaemon ?? undefined);
  handleNotificationArgv(process.argv);
});
