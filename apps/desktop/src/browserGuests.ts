import { app, ipcMain, session, shell } from "electron";
import { basename, isAbsolute, join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { consumeWebviewLease, externalOpenUrl, hardenWebviewPreferences, webviewAttachAllowed, webviewNavigationAllowed } from "./security.js";

const DOWNLOAD_CAP_BYTES = 100 * 1024 * 1024;
const agentDownloads: {
  dir: string | null;
  sender: Electron.WebContents | null;
  hooked: boolean;
} = {
  dir: null,
  sender: null,
  hooked: false,
};

const uploadStagingRoot = join(app.getPath("userData"), "upload-staging");
const pendingWebviewLeases = new Map<string, number>();
let browserTunnelState: { host: string; port: number; token: string } | null = null;
const loadedAgentExtensions = new Set<string>();

export function registerBrowserGuests(): void {
  app.on("quit", () => {
    try {
      rmSync(uploadStagingRoot, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  ipcMain.on("codepilot:webview-lease", (ev, partition: unknown) => {
    if (!webviewAttachAllowed(typeof partition === "string" ? partition : undefined)) {
      ev.returnValue = false;
      return;
    }
    const key = partition as string;
    pendingWebviewLeases.set(key, (pendingWebviewLeases.get(key) ?? 0) + 1);
    ev.returnValue = true;
  });

  ipcMain.handle("codepilot:browser-upload-probe", (_ev, paths: unknown) => {
    if (!Array.isArray(paths) || paths.length > 10) return [];
    return paths.map((p) => (typeof p === "string" && isAbsolute(p) ? existsSync(p) : false));
  });

  ipcMain.handle("codepilot:browser-upload-stage", (_ev, name: unknown, bytesBase64: unknown) => {
    if (typeof name !== "string" || typeof bytesBase64 !== "string") return null;
    if (bytesBase64.length > 28 * 1024 * 1024) return null;
    const safe =
      basename(name)
        .replace(/[^\w.\- ]/g, "_")
        .slice(0, 100) || "upload.bin";
    let bytes: Buffer;
    try {
      bytes = Buffer.from(bytesBase64, "base64");
    } catch {
      return null;
    }
    try {
      const dir = join(uploadStagingRoot, randomUUID().slice(0, 12));
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, safe);
      writeFileSync(dest, bytes);
      return dest;
    } catch {
      return null;
    }
  });

  ipcMain.handle("codepilot:browser-read-file-bytes", (_ev, p: unknown) => {
    if (typeof p !== "string" || !isAbsolute(p)) return null;
    const root = agentDownloads.dir;
    if (!root) return null;
    const resolvedRoot = resolve(root);
    const resolvedPath = resolve(p);
    if (!resolvedPath.startsWith(`${resolvedRoot}/`)) return null;
    try {
      const st = statSync(resolvedPath);
      if (!st.isFile() || st.size > 24 * 1024 * 1024) return null;
      return readFileSync(resolvedPath).toString("base64");
    } catch {
      return null;
    }
  });

  ipcMain.handle("codepilot:browser-load-extensions", async (_ev, paths: unknown) => {
    if (!Array.isArray(paths)) return 0;
    const ses = session.fromPartition("codepilot-agent");
    let loaded = 0;
    for (const entry of paths) {
      if (typeof entry !== "string" || !isAbsolute(entry) || loadedAgentExtensions.has(entry)) continue;
      try {
        await ses.loadExtension(entry, { allowFileAccess: true });
        loadedAgentExtensions.add(entry);
        loaded += 1;
      } catch {
        /* skip invalid extension dirs */
      }
    }
    return loaded;
  });

  ipcMain.handle("codepilot:browser-downloads-configure", async (ev, dir: unknown) => configureBrowserDownloads(ev, dir));

  ipcMain.handle("codepilot:browser-tunnel", async (_ev, config: unknown) => configureBrowserTunnel(config));

  registerGuestSecurityHandlers();
}

async function configureBrowserDownloads(ev: Electron.IpcMainInvokeEvent, dir: unknown): Promise<boolean> {
  if (typeof dir !== "string" || dir.length === 0 || !isAbsolute(dir)) return false;
  agentDownloads.dir = dir;
  agentDownloads.sender = ev.sender;
  if (agentDownloads.hooked) return true;
  agentDownloads.hooked = true;
  const ses = session.fromPartition("codepilot-agent");
  ses.on("will-download", (_event, item, wc) => {
    const dirNow = agentDownloads.dir;
    if (!dirNow) return;
    const suggested = (item.getFilename() || "download.bin").replace(/[^\w.\- ]/g, "_").slice(0, 100) || "download.bin";
    const dest = join(dirNow, `${randomUUID().slice(0, 8)}-${basename(suggested)}`);
    item.setSavePath(dest);
    let overCap = false;
    item.on("updated", (_e, updateState) => {
      if (!overCap && updateState === "progressing" && item.getReceivedBytes() > DOWNLOAD_CAP_BYTES) {
        overCap = true;
        item.cancel();
      }
    });
    item.once("done", (_e, doneState) => {
      const wcId = wc && typeof wc.id === "number" ? wc.id : undefined;
      const sender = agentDownloads.sender;
      if (wcId === undefined || !sender || sender.isDestroyed()) return;
      const finish = (entry: Record<string, unknown>): void => {
        sender.send("codepilot:browser-download-event", wcId, entry);
      };
      if (overCap) {
        try {
          unlinkSync(dest);
        } catch {
          /* partial file already gone */
        }
        finish({
          filename: suggested,
          path: "",
          sizeBytes: 0,
          failure: "exceeds the 100MB cap and was deleted",
          ts: Date.now(),
        });
        return;
      }
      if (doneState !== "completed") {
        finish({
          filename: suggested,
          path: "",
          sizeBytes: 0,
          failure: `download ${doneState}`,
          ts: Date.now(),
        });
        return;
      }
      try {
        finish({
          filename: suggested,
          path: dest,
          sizeBytes: statSync(dest).size,
          ts: Date.now(),
        });
      } catch (cause) {
        finish({
          filename: suggested,
          path: "",
          sizeBytes: 0,
          failure: (cause as Error).message,
          ts: Date.now(),
        });
      }
    });
  });
  return true;
}

async function configureBrowserTunnel(config: unknown): Promise<boolean> {
  const c = config as {
    partition?: unknown;
    proxyHost?: unknown;
    proxyPort?: unknown;
    token?: unknown;
  };
  if (
    typeof c?.partition !== "string" ||
    !c.partition.startsWith("codepilot-agent") ||
    typeof c.proxyHost !== "string" ||
    c.proxyHost.length === 0 ||
    typeof c.proxyPort !== "number" ||
    !Number.isInteger(c.proxyPort) ||
    typeof c.token !== "string" ||
    c.token.length === 0
  ) {
    return false;
  }
  const target = session.fromPartition(c.partition);
  await target.setProxy({
    proxyRules: `http://${c.proxyHost}:${c.proxyPort}`,
    proxyBypassRules: "<-loopback>",
  });
  browserTunnelState = {
    host: c.proxyHost,
    port: c.proxyPort,
    token: c.token,
  };
  return true;
}

function registerGuestSecurityHandlers(): void {
  app.on("login", (loginEvent, _contents, _details, authInfo, callback) => {
    if (!authInfo.isProxy || !browserTunnelState) return;
    if (authInfo.host !== browserTunnelState.host || authInfo.port !== browserTunnelState.port) return;
    loginEvent.preventDefault();
    callback("codepilot", browserTunnelState.token);
  });

  app.on("web-contents-created", (_e, contents) => {
    contents.on("will-attach-webview", (event, webPreferences, params) => {
      if (!consumeWebviewLease(pendingWebviewLeases, params.partition)) {
        event.preventDefault();
        return;
      }
      hardenWebviewPreferences(webPreferences);
    });
    contents.on("will-navigate", (ev, url) => {
      if (contents.getType() !== "webview") return;
      if (!webviewNavigationAllowed(url)) ev.preventDefault();
    });
    if (contents.getType() === "webview") {
      contents.setWindowOpenHandler(({ url }) => {
        const external = externalOpenUrl(url);
        if (external) void shell.openExternal(external);
        return { action: "deny" };
      });
    }
  });
}
