import { ipcMain, webContents } from "electron";

const cdpSessions = new Map<number, { sender: Electron.WebContents; attached: Electron.WebContents }>();

function cdpTarget(id: unknown): Electron.WebContents | null {
  if (typeof id !== "number") return null;
  const wc = webContents.fromId(id);
  if (!wc || wc.getType() !== "webview") return null;
  return wc;
}

export function registerCdpBridge(): void {
  ipcMain.handle("codepilot:cdp-attach", async (ev, id: unknown) => {
    const target = cdpTarget(id);
    if (!target) return false;
    const existing = cdpSessions.get(target.id);
    if (existing) return true;
    try {
      if (!target.debugger.isAttached()) target.debugger.attach("1.3");
    } catch {
      return false;
    }
    cdpSessions.set(target.id, { sender: ev.sender, attached: target });
    const onMessage = (_e: unknown, method: string, params: unknown): void => {
      if (!cdpSessions.has(target.id)) return;
      for (const session of cdpSessions.values()) {
        if (!session.sender.isDestroyed()) {
          session.sender.send("codepilot:cdp-event", target.id, method, params ?? {});
        }
      }
    };
    target.debugger.on("message", onMessage);
    target.once("destroyed", () => {
      cdpSessions.delete(target.id);
      try {
        target.debugger.removeListener("message", onMessage);
      } catch {
        /* target already gone */
      }
    });
    return true;
  });

  ipcMain.handle("codepilot:browser-capture-guest", async (_ev, id: unknown) => {
    const target = cdpTarget(id);
    if (!target) return null;
    try {
      const image = await target.capturePage();
      const size = image.getSize();
      return {
        pngBase64: image.toPNG().toString("base64"),
        ...(size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
      };
    } catch {
      return null;
    }
  });

  ipcMain.handle("codepilot:cdp-command", async (_ev, id: unknown, method: unknown, params: unknown) => {
    const target = cdpTarget(id);
    if (!target || typeof method !== "string") return null;
    if (!/^(Network\.(enable|disable|getResponseBody)|DOM\.(getDocument|querySelector|setFileInputFiles))$/.test(method)) {
      return null;
    }
    try {
      return await target.debugger.sendCommand(method, (params ?? {}) as Record<string, unknown>);
    } catch {
      return null;
    }
  });
}
