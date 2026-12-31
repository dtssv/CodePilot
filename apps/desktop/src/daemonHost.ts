import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_TIME } from "@codepilot/protocol/build-info";
import { discoverOrSpawnDaemon, stopDaemonGracefully, stopRecordedDaemon } from "@codepilot/protocol/engine-connect";
import { readLiveServeInfo, type ServeInfo } from "@codepilot/protocol/serve-info";
import { app, BrowserWindow } from "electron";
import { DAEMON_PORT, hostState, settings } from "./hostState.js";
import { pageUrl } from "./pageUrl.js";
import { findWebRoot } from "./settings.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(import.meta.url);

export function resolveWebRoot(): string | null {
  return findWebRoot([
    join(process.resourcesPath ?? "", "app.asar", "resources", "web"),
    join(process.resourcesPath ?? "", "web"),
    resolve(here, "..", "resources", "web"),
    resolve(here, "..", "..", "web", "dist"),
  ]);
}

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

export function preloadPath(): string {
  const packed = join(here, "preload.cjs");
  const unpacked = packed.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`);
  return existsSync(unpacked) ? unpacked : packed;
}

function daemonLaunch(): {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  const webRoot = hostState.webRootPath ?? resolveWebRoot();
  const serveArgs = ["serve", "--daemon", "--port", String(DAEMON_PORT)];
  if (webRoot) serveArgs.push("--web-root", webRoot);
  if (settings.lanAccess) serveArgs.push("--host", "0.0.0.0");

  const script = bundledEngineScript();
  if (!script) {
    throw new Error("Desktop could not find its bundled engine (@codepilot/protocol). Rebuild the app.");
  }
  return {
    command: process.execPath,
    args: [script, ...serveArgs],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      CODEPILOT_CLIENT: "desktop",
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function portInUse(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolvePort) => {
    const socket = net.connect({ host, port });
    const done = (used: boolean): void => {
      socket.destroy();
      resolvePort(used);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

function daemonHasGit(info: ServeInfo): Promise<boolean> {
  return new Promise((resolveGit) => {
    let settled = false;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolveGit(v);
    };
    const base = info.url.replace(/[?#].*$/, "");
    const url = info.token ? `${base}?token=${encodeURIComponent(info.token)}` : base;
    let ws: import("ws").WebSocket;
    try {
      const WS = require("ws") as typeof import("ws").WebSocket;
      ws = new WS(url, { headers: { Origin: "null" } });
    } catch {
      resolveGit(false);
      return;
    }
    const timer = setTimeout(() => done(false), 3000);
    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            capabilities: {},
            clientInfo: { name: "codepilot-desktop", version: "probe" },
          },
        }),
      );
    });
    ws.on("message", (data: unknown) => {
      try {
        const msg = JSON.parse(String(data)) as {
          id?: number;
          result?: { capabilities?: { git?: boolean } };
        };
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

export async function discoverOrStartDaemon(cwd: string): Promise<ServeInfo> {
  const launch = daemonLaunch();
  const script = bundledEngineScript();
  const { info } = await discoverOrSpawnDaemon({
    command: launch.command,
    args: launch.args,
    cwd,
    env: launch.env,
    ...(script
      ? {
          candidates: [{ command: launch.command, prefixArgs: [script], label: "desktop", buildTime: BUILD_TIME }],
        }
      : {}),
  });
  if (await daemonHasGit(info)) return info;
  throw new Error("the daemon did not publish a usable ~/.codepilot/serve.json");
}

export async function restartDaemon(): Promise<boolean> {
  if (!hostState.webRootPath) return false;
  const live = hostState.daemon ?? (await readLiveServeInfo());
  if (live) {
    if (!(await stopDaemonGracefully(live))) stopRecordedDaemon(live);
    for (let i = 0; i < 75; i++) {
      await sleep(200);
      if (!(await portInUse(DAEMON_PORT))) break;
    }
  }
  hostState.daemon = null;

  try {
    hostState.daemon = await discoverOrStartDaemon(hostState.currentFolder ?? app.getPath("home"));
  } catch {
    return false;
  }

  for (const win of BrowserWindow.getAllWindows()) {
    void win.loadURL(pageUrl(hostState.webRootPath, hostState.daemon, hostState.currentFolder));
  }
  return true;
}
