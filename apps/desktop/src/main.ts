// CodePilot Agent: a desktop window around the shared web UI. The engine is
// the shared local daemon (`codepilot serve --daemon`). The window loads the
// SPA over `file://` and connects via `?ws=&token=`.

import { BrowserWindow, app } from "electron";

import "./userData.js";
import { initialFolder, saveSettings } from "./settings.js";
import { settings, settingsFile } from "./hostState.js";
import { buildMenu, createWindow, registerWindowIpc } from "./window.js";
import { registerCdpBridge } from "./cdpBridge.js";
import { registerBrowserGuests } from "./browserGuests.js";
import { startDesktopUpdateWatcher } from "./update.js";

app.setName("CodePilot Agent");

// Isolated test/smoke profiles keep their own userData and must not contend
// with a running production instance for the single-instance lock.
if (!process.env.CODEPILOT_DESKTOP_USER_DATA && !app.requestSingleInstanceLock()) app.quit();

registerWindowIpc();
registerCdpBridge();
registerBrowserGuests();

app.on("second-instance", () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow(settings.lastFolder ?? null);
  }
});

void app.whenReady().then(() => {
  startDesktopUpdateWatcher();
  const folder = initialFolder(process.argv.slice(app.isPackaged ? 1 : 2), settings, process.cwd());
  if (folder) {
    settings.lastFolder = folder;
    saveSettings(settingsFile, settings);
  }
  buildMenu();
  return createWindow(folder);
});
