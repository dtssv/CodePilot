// Packaged desktop smoke test: launch the real Electron artifact with an
// isolated HOME/userData, then probe the security guards from the renderer —
// preload bridge presence, one-shot webview leases, malicious partition
// refusal, hardened guest preferences, and file:// navigation blocking.
//
// Usage:
//   node apps/desktop/scripts/smoke-packaged.mjs [path-to-executable]
//   node apps/desktop/scripts/smoke-packaged.mjs --app-dir apps/desktop
//
// With no path the script locates the current platform's unpacked package
// under dist/release/desktop and fails loudly when it is missing.

import { createRequire } from "node:module";
import { createServer } from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const repoRoot = resolve(desktopDir, "..", "..");
const require = createRequire(join(repoRoot, "packages", "browser", "package.json"));
const { _electron: electron } = require("playwright-core");

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exitCode = 1;
}

function pass(name, detail) {
  console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

function archName() {
  return process.arch === "arm64" ? "arm64" : "x64";
}

function locatePackagedExecutable() {
  const root = join(repoRoot, "dist", "release", "desktop");
  if (!existsSync(root)) return null;
  const arch = archName();
  const entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (process.platform === "darwin") {
    const preferred = [
      join(root, `mac-${arch}`, "CodePilot Agent.app", "Contents", "MacOS", "CodePilot Agent"),
      join(root, "mac", "CodePilot Agent.app", "Contents", "MacOS", "CodePilot Agent"),
    ];
    return preferred.find((candidate) => existsSync(candidate)) ?? null;
  }
  if (process.platform === "win32") {
    const names = arch === "arm64" ? ["win-arm64-unpacked", "win-unpacked"] : ["win-unpacked", "win-x64-unpacked"];
    for (const name of names) {
      const candidate = join(root, name, "CodePilot Agent.exe");
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
  const names = arch === "arm64" ? ["linux-arm64-unpacked", "linux-unpacked"] : ["linux-unpacked", "linux-x64-unpacked"];
  for (const entry of entries) {
    if (!entry.name.startsWith("linux") || !entry.name.endsWith("-unpacked")) continue;
    const candidate = join(root, entry.name, "codepilot-agent");
    if (existsSync(candidate) && (entry.name === "linux-unpacked" ? arch === "x64" : entry.name.includes(arch))) return candidate;
  }
  for (const name of names) {
    const candidate = join(root, name, "codepilot-agent");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function locateDevElectron() {
  const dist = join(desktopDir, "node_modules", "electron", "dist");
  if (process.platform === "darwin") return join(dist, "Electron.app", "Contents", "MacOS", "Electron");
  if (process.platform === "win32") return join(dist, "electron.exe");
  return join(dist, "electron");
}

const argv = process.argv.slice(2);
let appDir = null;
let executable = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--app-dir") {
    appDir = resolve(process.cwd(), argv[++i] ?? "");
  } else if (!argv[i].startsWith("--")) {
    executable = resolve(process.cwd(), argv[i]);
  }
}

if (appDir) {
  executable = process.env.CODEPILOT_DESKTOP_ELECTRON ?? locateDevElectron();
  if (!existsSync(executable)) {
    fail(`dev Electron binary not found at ${executable}; install dependencies or pass --app-dir with CODEPILOT_DESKTOP_ELECTRON`);
    process.exit(1);
  }
} else {
  executable = executable ?? process.env.CODEPILOT_DESKTOP_EXECUTABLE ?? locatePackagedExecutable();
  if (!executable || !existsSync(executable)) {
    fail("packaged desktop executable not found. Run `PACKAGE_TARGETS=<os> node scripts/package/desktop.mjs` first (or pass an explicit executable path).");
    process.exit(1);
  }
}

const root = mkdtempSync(join(tmpdir(), "cp-desktop-smoke-"));
const workspace = join(root, "workspace");
const home = join(root, "home");
const userData = join(root, "userdata");
mkdirSync(workspace, { recursive: true });
mkdirSync(join(home, ".codepilot"), { recursive: true });
mkdirSync(userData, { recursive: true });

const fixture = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html><head><title>smoke-fixture</title></head><body><h1>smoke-fixture</h1></body></html>");
});
await new Promise((resolveListen, rejectListen) => {
  fixture.once("error", rejectListen);
  fixture.listen(0, "127.0.0.1", resolveListen);
});
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = net.createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

const daemonPort = await freePort();
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(root, "config"),
  CODEPILOT_DESKTOP_USER_DATA: userData,
  CODEPILOT_DESKTOP_DAEMON_PORT: String(daemonPort),
  CODEPILOT_SKIP_UPDATE: "1",
  CODEPILOT_NO_UPDATE: "1",
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

let app;
try {
  app = await electron.launch({
    executablePath: executable,
    args: appDir ? [appDir, workspace] : [workspace],
    env,
    timeout: 45_000,
  });
  const win = await app.firstWindow({ timeout: 45_000 });
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    ready = await win
      .evaluate(() => typeof window.codepilotDesktop === "object")
      .catch(() => false);
    if (ready) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  if (!ready) throw new Error("window.codepilotDesktop preload bridge never appeared");

  const initial = await win.evaluate(() => ({ href: location.href, protocol: location.protocol }));
  if (initial.protocol !== "file:") fail(`main window loaded ${initial.protocol} instead of file:`);
  else pass("main-window-file-origin", initial.href.slice(0, 120));

  // Main window navigation to a local file outside the packaged web root.
  const navBlocked = await win.evaluate(async () => {
    const before = location.href;
    location.href = "file:///etc/hosts";
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    return location.href === before;
  });
  if (!navBlocked) fail("main window navigated to an outside file:// URL");
  else pass("main-window-file-navigation-blocked");

  // Lease policy from the real renderer bridge.
  const lease = await win.evaluate(() => ({
    evil: window.codepilotDesktop.requestWebviewLease("persist:evil"),
    allowed: window.codepilotDesktop.requestWebviewLease("codepilot-agent"),
  }));
  if (lease.evil !== false) fail(`disallowed partition received a lease (${String(lease.evil)})`);
  else pass("disallowed-partition-lease-refused");
  if (lease.allowed !== true) fail("allowed partition lease was refused");
  else pass("allowed-partition-lease-minted");

  // A webview without a lease on an allowed/unknown partition must not attach.
  const malicious = await win.evaluate(async () => {
    const wv = document.createElement("webview");
    wv.setAttribute("partition", "persist:evil");
    wv.src = "about:blank";
    document.body.appendChild(wv);
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    let attached = false;
    try {
      const id = wv.getWebContentsId();
      attached = typeof id === "number" && id > 0;
    } catch {
      attached = false;
    }
    wv.remove();
    return attached;
  });
  if (malicious) fail("disallowed webview partition attached without a lease");
  else pass("malicious-webview-partition-refused");

  // Hardened guest: force node flags/preload attrs on the element; the main
  // process must strip/override them before attach.
  const guest = await win.evaluate(async (port) => {
    const wv = document.createElement("webview");
    wv.setAttribute("partition", "codepilot-agent");
    wv.setAttribute("nodeintegration", "");
    wv.setAttribute("preload", "file:///tmp/evil-preload.js");
    wv.style.width = "640px";
    wv.style.height = "480px";
    document.body.appendChild(wv);
    try {
      await new Promise((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("dom-ready timeout")), 15_000);
        wv.addEventListener("dom-ready", () => {
          clearTimeout(timer);
          resolveReady();
        });
        wv.src = `http://127.0.0.1:${port}/`;
      });
      const id = wv.getWebContentsId();
      const sandboxed = await wv.executeJavaScript(
        "typeof require === 'undefined' && typeof process === 'undefined' && typeof module === 'undefined' && typeof window.codepilotDesktop === 'undefined'",
      );
      const text = await wv.executeJavaScript("document.querySelector('h1')?.textContent ?? ''");
      const before = await wv.executeJavaScript("location.href");
      await wv.executeJavaScript("try { location.href = 'file:///etc/hosts'; } catch {}");
      await new Promise((resolveWait) => setTimeout(resolveWait, 600));
      const after = await wv.executeJavaScript("location.href");
      const blocked = after.startsWith('http://127.0.0.1:') || after.startsWith('about:');
      const stayed = !after.startsWith("file:") && after === before;
      wv.remove();
      return { attached: typeof id === "number" && id > 0, sandboxed, text, before, after, blocked, stayed };
    } catch (error) {
      wv.remove();
      return { attached: false, error: String(error) };
    }
  }, fixture.address().port);

  if (!guest.attached) fail(`allowed webview failed to attach: ${guest.error ?? "no webContents id"}`);
  else pass("allowed-webview-attached");
  if (guest.sandboxed !== true) fail("guest exposed node/preload privileges");
  else pass("webview-preferences-hardened");
  if (guest.text !== "smoke-fixture") fail(`guest loaded unexpected page (${guest.text ?? "none"})`);
  else pass("guest-fixture-loaded");
  if (guest.before !== guest.after || String(guest.after).startsWith("file:")) fail(`guest navigated to file:// (${guest.after})`);
  else pass("guest-file-navigation-blocked");
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  if (app) {
    let closed = false;
    const timer = setTimeout(() => {
      if (!closed) app.process()?.kill("SIGKILL");
    }, 5000);
    await app.close().catch(() => undefined);
    closed = true;
    clearTimeout(timer);
  }
  await new Promise((resolveClose) => fixture.close(resolveClose));
  // Best-effort stop of the bundled daemon started under the isolated home.
  try {
    const serve = JSON.parse(readFileSync(join(home, ".codepilot", "serve.json"), "utf8"));
    if (serve && typeof serve.pid === "number") {
      try {
        process.kill(serve.pid);
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* no daemon or already cleaned up */
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Electron helpers may still be exiting; the temp directory is disposable */
  }
}
