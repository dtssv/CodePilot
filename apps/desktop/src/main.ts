// CodePilot Agent: a desktop window around the shared web UI. The engine is
// the shared local daemon (`codepilot serve --daemon`). The window loads the
// SPA over `file://` and connects via `?ws=&token=`.

import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, session, shell, webContents } from "electron";
import { spawn } from "node:child_process";
import net from "node:net";
import { createRequire } from "node:module";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import {
  readLiveServeInfo,
  isDaemonBinaryStale,
  clearServeInfo,
  type ServeInfo,
} from "@codepilot/protocol/serve-info";
import { parseReference } from "@codepilot/protocol/paths";

import { findWebRoot, initialFolder, loadSettings, saveSettings } from "./settings.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(import.meta.url);
const settingsFile = join(app.getPath("userData"), "settings.json");
const settings = loadSettings(settingsFile);
/** Fixed port the shared daemon binds (and clients discover via serve.json). */
const DAEMON_PORT = 18765;
/** The daemon we may have spawned; left running for other clients on quit. */
let daemon: ServeInfo | null = null;
/** The resolved web UI root, remembered so a daemon restart can rebuild the
 * page URL without re-detecting it. */
let webRootPath: string | null = null;
/** The folder the current window opened, so a restart reloads the same cwd. */
let currentFolder: string | null = null;

app.setName("CodePilot Agent");

if (!app.requestSingleInstanceLock()) app.quit();

/** The built web UI: inside the packaged asar, else the workspace build. */
function resolveWebRoot(): string | null {
  return findWebRoot([
    join(process.resourcesPath ?? "", "app.asar", "resources", "web"),
    join(process.resourcesPath ?? "", "web"),
    resolve(here, "..", "resources", "web"),
    resolve(here, "..", "..", "web", "dist"),
  ]);
}

/**
 * The protocol CLI bundled with this app. It stays inside app.asar: Electron
 * reads the archive, not the loose .js files, and Electron-as-node can load a
 * script from the archive. Unpacked copies are only a fallback.
 */
function bundledEngineScript(): string | null {
  let cli: string;
  try {
    const pkg = require.resolve("@codepilot/protocol/package.json");
    cli = join(pkg, "..", "dist", "cli.js");
  } catch {
    return null;
  }
  const marker = `app.asar${sep}`;
  if (cli.includes(marker)) {
    const unpacked = cli.replace(marker, `app.asar.unpacked${sep}`);
    if (existsSync(unpacked)) return unpacked;
  }
  return existsSync(cli) ? cli : null;
}

/** Sandboxed preloads cannot be loaded from inside an asar. */
function preloadPath(): string {
  const packed = join(here, "preload.cjs");
  const unpacked = packed.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`);
  return existsSync(unpacked) ? unpacked : packed;
}

/**
 * Desktop hosts the shared server with the engine shipped in this app.
 * It does not spawn the installed `codepilot` binary: that is a console
 * process, and closing its window drops every client (`transport ended`).
 * A daemon someone else already started is reused by the caller.
 */
function daemonLaunch(): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  // Serve the SPA over HTTP so a paired phone can load it: /remote/pair
  // redirects to `GET /?token=…`, which needs a static web root or the phone
  // hits the "requires a WebSocket upgrade" page. The CLI auto-detect can't
  // find the app's resources/web, so pass it explicitly.
  const webRoot = webRootPath ?? resolveWebRoot();
  const serveArgs = ["serve", "--daemon", "--port", String(DAEMON_PORT)];
  if (webRoot) serveArgs.push("--web-root", webRoot);
  // LAN access (opt-in): bind all interfaces so a phone on the same Wi‑Fi can
  // reach the QR remote-control URL. Token auth stays on; serve.json still
  // advertises loopback so local discovery is unaffected.
  if (settings.lanAccess) serveArgs.push("--host", "0.0.0.0");

  const script = bundledEngineScript();
  if (!script) {
    throw new Error(
      "Desktop could not find its bundled engine (@codepilot/protocol). Rebuild the app.",
    );
  }
  return {
    command: process.execPath,
    args: [script, ...serveArgs],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CODEPILOT_CLIENT: "desktop" },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Desktop's replacement vote against a live daemon. The engine shipped inside
 * Desktop is compared by file mtime — probing Electron itself would launch the GUI.
 */
async function daemonIsOutdated(existing: ServeInfo): Promise<boolean> {
  const script = bundledEngineScript();
  if (!script) return false;
  return isDaemonBinaryStale(existing, script);
}

/** Hidden engine process. No console window, and not the installed CLI. */
function startBundledDaemon(cwd: string): void {
  const launch = daemonLaunch();
  const child = spawn(launch.command, launch.args, {
    cwd,
    env: launch.env,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();
}

/**
 * Prefer an already-running loopback daemon (shared with web / IDE); otherwise
 * start the engine bundled in this app. That process is hidden — Desktop does
 * not open a `codepilot` console.
 */
async function discoverOrStartDaemon(cwd: string): Promise<ServeInfo> {
  const existing = await readLiveServeInfo();
  if (existing) {
    // A newer build than the live daemon hosts is on disk — recycle the daemon
    // so Desktop talks to it (encrypted secrets, idle-exit, …).
    const staleBinary = await daemonIsOutdated(existing);
    // Reuse a live daemon that speaks git. Do NOT kill it for a LAN-bind
    // mismatch — that replaces the token mid-flight and leaves TUI/IDE
    // clients hammering a dead credential. Bind changes go through the
    // explicit restartDaemon path (settings toggle).
    if (!staleBinary && (await daemonHasGit(existing))) return existing;
    try {
      process.kill(existing.pid);
    } catch {
      /* already gone */
    }
    await clearServeInfo();
    // Wait for the old daemon to release the port (not just clear serve.json).
    // Binding before the port is free causes EADDRINUSE. Poll the port, ~8s.
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      if (!(await portInUse(DAEMON_PORT))) break;
    }
  } else if (await portInUse(DAEMON_PORT)) {
    // No usable serve.json, yet the port is held. This is a stale daemon from a
    // previous (e.g. pre-upgrade) run whose serve.json was cleared/emptied but
    // whose process still owns the port. Spawning now would hit EADDRINUSE and
    // fail with the "did not publish serve.json within 15s" timeout. Free the
    // port by terminating whatever holds it, then wait for release.
    await freeStaleDaemonPort(DAEMON_PORT);
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      if (!(await portInUse(DAEMON_PORT))) break;
    }
  }

  startBundledDaemon(cwd);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const info = await readLiveServeInfo();
    if (info && (await daemonHasGit(info))) return info;
    await sleep(150);
  }
  // Last resort before giving up: a concurrent CodePilot (or a daemon we failed
  // to replace cleanly) may already hold the port and have published a valid
  // serve.json. If our orphan lost the port race, reusing that live daemon is
  // correct — don't error out.
  const raced = await readLiveServeInfo();
  if (raced && (await daemonHasGit(raced))) return raced;
  throw new Error("the daemon did not publish ~/.codepilot/serve.json within 15s");
}

/**
 * Restart the shared daemon to reflect current settings (chiefly the LAN bind).
 * Each window reloads with a fresh page URL (new token). Returns false on failure.
 */
async function restartDaemon(): Promise<boolean> {
  if (!webRootPath) return false;
  // Kill the daemon and wait for the port to free, so the new daemon doesn't
  // lose the bind race (EADDRINUSE). Fall back to a live serve.info pid if our
  // handle is stale.
  const live = daemon ?? (await readLiveServeInfo());
  if (live) {
    try {
      process.kill(live.pid);
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      if (!(await portInUse(DAEMON_PORT))) break;
    }
  }
  daemon = null;

  try {
    daemon = await discoverOrStartDaemon(currentFolder ?? app.getPath("home"));
  } catch {
    return false;
  }

  // Reload each window so the SPA auto-connects with the new token.
  for (const win of BrowserWindow.getAllWindows()) {
    void win.loadURL(pageUrl(webRootPath, daemon, currentFolder));
  }
  return true;
}

/** Is a TCP port accepting connections on the given host? Used to confirm a
 * killed daemon has released its port, and whether a daemon is LAN-reachable. */
function portInUse(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (used: boolean): void => {
      socket.destroy();
      resolve(used);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

/**
 * Terminate whatever holds `port` (a stale daemon after an upgrade). Best-effort,
 * cross-platform: SIGTERM then SIGKILL on POSIX. Never throws.
 */
async function freeStaleDaemonPort(port: number): Promise<void> {
  const { execFile } = await import("node:child_process");
  const run = (cmd: string, args: string[]): Promise<string> =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 4000 }, (_err, stdout) => resolve(stdout ?? ""));
    });
  try {
    const pids = new Set<number>();
    if (process.platform === "win32") {
      // netstat → PID is the last column of the LISTENING line for this port.
      const out = await run("netstat", ["-ano", "-p", "tcp"]);
      for (const line of out.split(/\r?\n/)) {
        if (line.includes(`:${port} `) && /LISTENING/i.test(line)) {
          const pid = Number(line.trim().split(/\s+/).pop());
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
      }
    } else {
      // lsof lists the listening PID(s) for the TCP port.
      const out = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
      for (const p of out.split(/\s+/)) {
        const pid = Number(p.trim());
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
      }
    }
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    }
    if (pids.size > 0 && process.platform !== "win32") {
      await sleep(600);
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  } catch {
    /* best-effort; caller re-polls and handles the EADDRINUSE race */
  }
}

/** Probe a running daemon's initialize capabilities for the extended git ops. */
function daemonHasGit(info: ServeInfo): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const base = info.url.replace(/[?#].*$/, "");
    const url = info.token ? `${base}?token=${encodeURIComponent(info.token)}` : base;
    let ws: import("ws").WebSocket;
    try {
      const WS = require("ws") as typeof import("ws").WebSocket;
      ws = new WS(url, { headers: { Origin: "null" } });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => done(false), 3000);
    ws.on("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, capabilities: {}, clientInfo: { name: "codepilot-desktop", version: "probe" } } }));
    });
    ws.on("message", (data: unknown) => {
      try {
        const msg = JSON.parse(String(data)) as { id?: number; result?: { capabilities?: { git?: boolean } } };
        if (msg.id === 1) {
          clearTimeout(timer);
          done(msg.result?.capabilities?.git === true);
        }
      } catch {
        /* ignore */
      }
    });
    ws.on("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/** The SPA page URL (file://) wired to auto-connect to the daemon over ws. */
function pageUrl(webRoot: string, info: ServeInfo, folder: string | null): string {
  const indexUrl = pathToFileURL(join(webRoot, "index.html"));
  // Clean socket URL (no token in the query) — the SPA appends `token` itself.
  const wsBase = info.url.replace(/[?#].*$/, "");
  const q = new URLSearchParams({ layout: "web", desktop: "1", ws: wsBase });
  if (folder) q.set("cwd", folder);
  if (info.token) q.set("token", info.token);
  indexUrl.search = q.toString();
  return indexUrl.toString();
}

/** Send a UI command to the focused window's renderer. */
function sendToUi(channel: string): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  win?.webContents.send(channel);
}

const TITLE_BAR_HEIGHT = 40;

function titleBarColors(theme: "light" | "dark"): { color: string; symbolColor: string } {
  return theme === "dark"
    ? { color: "#0b0c0e", symbolColor: "#eceef1" }
    : { color: "#f5f6f8", symbolColor: "#1a1c1f" };
}

function parseTitleBarTheme(raw: unknown): { color: string; symbolColor: string } | null {
  if (raw === "light" || raw === "dark") return titleBarColors(raw);
  if (!raw || typeof raw !== "object") return null;
  const color = (raw as { color?: unknown }).color;
  const symbolColor = (raw as { symbolColor?: unknown }).symbolColor;
  if (typeof color !== "string" || typeof symbolColor !== "string") return null;
  if (!/^#[0-9a-fA-F]{6}$/.test(color) || !/^#[0-9a-fA-F]{6}$/.test(symbolColor)) return null;
  return { color, symbolColor };
}

function menuCopy(): {
  file: string;
  edit: string;
  view: string;
  window: string;
  help: string;
  settings: string;
  updates: string;
  lan: string;
} {
  const zh = app.getLocale().toLowerCase().startsWith("zh");
  return zh
    ? {
        file: "文件",
        edit: "编辑",
        view: "视图",
        window: "窗口",
        help: "帮助",
        settings: "设置…",
        updates: "检查更新…",
        lan: "允许局域网访问（手机远程控制）",
      }
    : {
        file: "File",
        edit: "Edit",
        view: "View",
        window: "Window",
        help: "Help",
        settings: "Settings…",
        updates: "Check for Updates…",
        lan: "Allow LAN Access (phone remote control)",
      };
}

/** Build the native application menu (Settings, Check for updates, etc.). */
function buildMenu(): void {
  const isMac = process.platform === "darwin";
  const appName = "CodePilot Agent";
  const copy = menuCopy();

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
      // Apply immediately by restarting the shared daemon (same as the web
      // Settings toggle) — no app restart required.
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
      submenu: [
        ...(isMac ? [] : [settingsItem, lanAccessItem, { type: "separator" as const }]),
        { role: "close" as const },
      ],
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

async function createWindow(folder: string | null): Promise<void> {
  const webRoot = resolveWebRoot();
  if (!webRoot) {
    dialog.showErrorBox("CodePilot Agent", "The web UI is not built. Run `pnpm --filter @codepilot/web build`.");
    app.quit();
    return;
  }
  webRootPath = webRoot;
  currentFolder = folder;

  if (!daemon) {
    try {
      daemon = await discoverOrStartDaemon(folder ?? app.getPath("home"));
    } catch (err) {
      dialog.showErrorBox(
        "CodePilot Agent",
        `Could not start the CodePilot engine: ${err instanceof Error ? err.message : String(err)}`,
      );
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
    // The native menu strip never follows the app theme — a light menu bar
    // sitting on dark content reads as a foreign frame. Alt still reveals it.
    autoHideMenuBar: true,
    ...(mac
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 18 } }
      // Windows/Linux: the native title strip follows the OS theme, never the
      // app's — a light strip over dark content reads as a foreign frame.
      // `hidden` keeps the native window controls as an overlay whose colors
      // the renderer drives with its own resolved theme.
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
      // Enable the in-app browser panel (<webview> element in the SPA).
      webviewTag: true,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
 // Consumer table stakes: right-click in editable text (or over a selection)
 // shows the edit menu every native app has. Without this the only paste path
 // is the keyboard shortcut — undiscoverable for ordinary users.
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
  if (process.env.CODEPILOT_DESKTOP_DEBUG) {
    // Electron ≥36 passes a single event object; older passes positional args.
    win.webContents.on("console-message", (...args: unknown[]) => {
      const ev = args[0] as { message?: string; level?: string } | undefined;
      const msg = typeof args[2] === "string" ? args[2] : ev?.message ?? "";
      process.stderr.write(`[renderer] ${msg}\n`);
    });
    process.stderr.write(`[desktop] loading ${pageUrl(webRoot, daemon as ServeInfo, folder).slice(0, 110)}\n`);
  }
  win.webContents.on("will-navigate", (ev, url) => {
    if (!url.startsWith("file://")) {
      ev.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  win.once("ready-to-show", () => win.show());
  await win.loadURL(pageUrl(webRoot, daemon, folder));

  const shot = process.env.CODEPILOT_DESKTOP_SCREENSHOT;
  if (shot) {
    const delayMs = Number(process.env.CODEPILOT_DESKTOP_SCREENSHOT_DELAY ?? "2500");
    setTimeout(async () => {
      writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, delayMs);
  }
}

// --- Browser-host CDP bridge -------------------------------------------------
// Narrow by construction: webview guests only, Network.* methods only. The
// host executor in the renderer owns capture semantics; this layer is pure
// transport plus the two scoping rules that keep the bridge from becoming a
// general debugging escape hatch.
const cdpSessions = new Map<number, { sender: Electron.WebContents; attached: Electron.WebContents }>();

function cdpTarget(id: unknown): Electron.WebContents | null {
  if (typeof id !== "number") return null;
  const wc = webContents.fromId(id);
  // webview guests only — never the main window, never devtools, never the
  // daemon's own contents. The host browser surface is exactly webview tags.
  if (!wc || wc.getType() !== "webview") return null;
  return wc;
}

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

ipcMain.handle("codepilot:cdp-command", async (_ev, id: unknown, method: unknown, params: unknown) => {
  const target = cdpTarget(id);
  if (!target || typeof method !== "string") return null;
  // Network capture and file upload are the bridge's entire purpose.
  // Runtime.evaluate et al stay unreachable here — the host already evaluates
  // through the webview element itself, so nothing is lost by keeping this
  // list closed. The DOM trio widens nothing the renderer cannot already do
  // (it reads page structure through executeJavaScript) except the one step
  // script is forbidden: setting files on an input — the whole point of the
  // upload channel, gated daemon-side by the hard-ask approval that lists
  // every path. setFileInputFiles itself is narrow: it targets file inputs
  // only and cannot read anything.
  if (!/^(Network\.(enable|disable|getResponseBody)|DOM\.(getDocument|querySelector|setFileInputFiles))$/.test(method)) {
    return null;
  }
  try {
    return await target.debugger.sendCommand(method, (params ?? {}) as Record<string, unknown>);
  } catch {
    return null;
  }
});

// --- Browser download capture: controlled channel for the agent partition ---
// Electron-native: will-download is the session-level hook, no CDP needed.
// Only the agent browser's isolated partition is hooked — ordinary user
// downloads elsewhere are never redirected or observed. Controlled-dir names
// are randomized, the 100MB cap is enforced mid-stream, and completed-entry
// summaries are keyed by the initiating webcontents.
const DOWNLOAD_CAP_BYTES = 100 * 1024 * 1024;
const agentDownloads: { dir: string | null; sender: Electron.WebContents | null; hooked: boolean } = {
  dir: null,
  sender: null,
  hooked: false,
};

// Upload byte-transport staging. The daemon machine and this desktop may not
// share a filesystem: the host probes path existence here, and byte-carrying
// payloads land in a controlled staging root whose randomized per-file
// directories preserve the original basename (the upload's server-visible
// file name). Narrow by design: staging writes can never escape the root
// because the random middle directory is minted here and the basename is
// stripped of separators. Staged files must outlive the file input that
// references them, so the root is swept on quit rather than per-upload.
const uploadStagingRoot = join(app.getPath("userData"), "upload-staging");
app.on("quit", () => {
  try {
    rmSync(uploadStagingRoot, { recursive: true, force: true });
  } catch {
    // best-effort sweep — the os reclaims userData with the app
  }
});

ipcMain.handle("codepilot:browser-upload-probe", (_ev, paths: unknown) => {
  if (!Array.isArray(paths) || paths.length > 10) return [];
  return paths.map((p) => (typeof p === "string" && isAbsolute(p) ? existsSync(p) : false));
});

ipcMain.handle("codepilot:browser-upload-stage", (_ev, name: unknown, bytesBase64: unknown) => {
  if (typeof name !== "string" || typeof bytesBase64 !== "string") return null;
  if (bytesBase64.length > 28 * 1024 * 1024) return null; // beyond the 20MB transport cap with base64 slack
  const safe = basename(name).replace(/[^\w.\- ]/g, "_").slice(0, 100) || "upload.bin";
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

// Byte serving for remote download pull. Sharply narrow by construction:
// only files inside the configured controlled download directory can ever
// be read — the capture's own outputs are the sole servable set, so this
// bridge can never become a general file-exfiltration path.
ipcMain.handle("codepilot:browser-read-file-bytes", (_ev, p: unknown) => {
  if (typeof p !== "string" || !isAbsolute(p)) return null;
  const root = agentDownloads.dir;
  if (!root) return null;
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(p);
  if (!resolvedPath.startsWith(resolvedRoot + "/")) return null;
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size > 24 * 1024 * 1024) return null;
    return readFileSync(resolvedPath).toString("base64");
  } catch {
    return null;
  }
});

const loadedAgentExtensions = new Set<string>();
ipcMain.handle("codepilot:browser-load-extensions", async (_ev, paths: unknown) => {
  if (!Array.isArray(paths)) return 0;
  const ses = session.fromPartition("codepilot-agent");
  let loaded = 0;
  for (const entry of paths) {
    // Absolute directories only, each loaded once per app run — a repeated
    // loadExtension of the same path throws inside Chromium.
    if (typeof entry !== "string" || !isAbsolute(entry) || loadedAgentExtensions.has(entry)) continue;
    try {
      await ses.loadExtension(entry, { allowFileAccess: true });
      loadedAgentExtensions.add(entry);
      loaded += 1;
    } catch {
      // A directory that is not a valid extension is skipped — the setting is
      // freeform text and one bad row must not block the rest.
    }
  }
  return loaded;
});

ipcMain.handle("codepilot:browser-downloads-configure", async (ev, dir: unknown) => {
  if (typeof dir !== "string" || dir.length === 0 || !isAbsolute(dir)) return false;
  agentDownloads.dir = dir;
  agentDownloads.sender = ev.sender;
  if (agentDownloads.hooked) return true;
  agentDownloads.hooked = true;
  const ses = session.fromPartition("codepilot-agent");
  ses.on("will-download", (_event, item, wc) => {
    const dirNow = agentDownloads.dir;
    if (!dirNow) return; // never observed: the hook only exists post-configure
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
        finish({ filename: suggested, path: "", sizeBytes: 0, failure: "exceeds the 100MB cap and was deleted", ts: Date.now() });
        return;
      }
      if (doneState !== "completed") {
        finish({ filename: suggested, path: "", sizeBytes: 0, failure: `download ${doneState}`, ts: Date.now() });
        return;
      }
      try {
        finish({ filename: suggested, path: dest, sizeBytes: statSync(dest).size, ts: Date.now() });
      } catch (cause) {
        finish({ filename: suggested, path: "", sizeBytes: 0, failure: (cause as Error).message, ts: Date.now() });
      }
    });
  });
  return true;
});

// --- Browser tunnel: the agent webview's egress follows the daemon ---------
// When the daemon is remote, the visible browser must share its network
// position or `localhost` means the wrong machine. The renderer hands the
// proxy coordinates and the daemon token here; the login answerer below
// supplies that credential to Chromium's proxy-auth challenge. The partition
// guard keeps the blast radius scoped: only the agent browser's own isolated
// session may be re-proxied — never the application's default session, whose
// daemon connection must keep its direct route.
let browserTunnelState: { host: string; port: number; token: string } | null = null;

ipcMain.handle("codepilot:browser-tunnel", async (_ev, config: unknown) => {
  const c = config as { partition?: unknown; proxyHost?: unknown; proxyPort?: unknown; token?: unknown };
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
    // Chromium implicitly bypasses proxies for loopback — correct for most
    // proxy deployments and exactly wrong for this one: reaching the daemon
    // host's localhost services is the tunnel's entire purpose.
    proxyBypassRules: "<-loopback>",
  });
  browserTunnelState = { host: c.proxyHost, port: c.proxyPort, token: c.token };
  return true;
});

app.on("login", (loginEvent, _contents, _details, authInfo, callback) => {
  // Only the tunnel proxy's challenge is answered, and only with the daemon
  // token already held for the connection. Every other authentication — page
  // logins, origin servers — falls through to the default cancellation.
  if (!authInfo.isProxy || !browserTunnelState) return;
  if (authInfo.host !== browserTunnelState.host || authInfo.port !== browserTunnelState.port) return;
  loginEvent.preventDefault();
  callback("codepilot", browserTunnelState.token);
});

ipcMain.handle("codepilot:pick-folder", async (ev) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const opts = { properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">, defaultPath: settings.lastFolder };
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  const folder = res.canceled ? null : res.filePaths[0] ?? null;
  if (folder) {
    settings.lastFolder = folder;
    saveSettings(settingsFile, settings);
  }
  return folder;
});

ipcMain.handle("codepilot:open-path", async (_ev, path: unknown) => {
  if (typeof path !== "string") return;
  // Strip `foo.ts:79` anchors so the OS open never treats `:79` as part of the path.
  const cleaned = parseReference(path).path;
  if (!isAbsolute(cleaned)) return;
  const err = await shell.openPath(cleaned);
  if (err) dialog.showErrorBox("CodePilot Agent", err);
});

ipcMain.handle("codepilot:get-lan-access", () => settings.lanAccess === true);

/** Current daemon endpoint for the SPA's reconnect path. The token is split out
 * of the URL so the client appends exactly one copy. */
ipcMain.handle("codepilot:get-daemon-endpoint", async () => {
  const info = await readLiveServeInfo();
  if (!info) return null;
  const url = new URL(info.url);
  url.searchParams.delete("token");
  return { url: url.toString(), token: info.token || undefined };
});

ipcMain.handle("codepilot:set-lan-access", async (_ev, enabled: unknown) => {
  const next = enabled === true;
  if (settings.lanAccess !== next) {
    settings.lanAccess = next;
    saveSettings(settingsFile, settings);
    buildMenu(); // keep the native checkbox in sync
    // Restart the shared daemon so the new bind takes effect immediately —
    // no app restart needed. If the restart fails, the preference is still
    // saved and will apply on next launch.
    await restartDaemon();
  }
  return settings.lanAccess === true;
});

app.on("second-instance", () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

// The in-app browser <webview>: keep popups (window.open / target=_blank
// inside visited pages) out of the app — hand them to the system browser.
app.on("web-contents-created", (_e, contents) => {
  if (contents.getType() === "webview") {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
  }
});

// macOS convention: closing the last window keeps the app alive in the Dock;
// re-activating recreates a window. Other platforms quit.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow(settings.lastFolder ?? null);
  }
});

// Do not kill the shared daemon on quit: other clients (web / IDE) may still
// be attached; it exits on its own idle grace after the last client leaves.

void app.whenReady().then(() => {
  if (
    process.env.CODEPILOT_SKIP_UPDATE !== "1" &&
    process.env.CODEPILOT_NO_UPDATE !== "1"
  ) {
    void import("@codepilot/core")
      .then((core) => {
        core.startSelfUpdateWatcher();
      })
      .catch(() => undefined);
  }
  const folder = initialFolder(process.argv.slice(app.isPackaged ? 1 : 2), settings, process.cwd());
  if (folder) {
    settings.lastFolder = folder;
    saveSettings(settingsFile, settings);
  }
  buildMenu();
  return createWindow(folder);
});
