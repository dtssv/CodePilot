// Realistic desktop-host channel for the shared BrowserBackend contract:
// the daemon-facing desktop backend talks to a command/event protocol, and
// this harness implements that protocol on top of a real Chromium page. The
// command surface mirrors apps/web/src/browser/host.ts (the production host
// executor) so contract tests exercise the same wire semantics as the app —
// evaluate, input events, capture, CDP-style upload, downloads, console and
// network event demux — instead of scripted responses.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { DesktopBackendChannel, DesktopHostEvent } from "../src/backendDesktop.js";

export interface PlaywrightDesktopHost {
  channel: DesktopBackendChannel;
  close(): Promise<void>;
}

interface HostTab {
  page: Page;
  wcId: number;
}

function redactQueryValues(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.search) return raw;
    const redacted = [...url.searchParams.keys()].map((key) => `${key}=\u2022`).join("&");
    return `${url.origin}${url.pathname}?${redacted}`;
  } catch {
    return raw;
  }
}

function safeFilename(name: string): string {
  return name.replace(/[^\w.\- ]/g, "_").slice(0, 100) || "download.bin";
}

/** Creates a channel backed by real headless Chrome pages. Each tab is a
 * page; commands map to the same operations the browser host performs on a
 * webview. Downloads land in `downloadDir`; uploads stage byte-carrying
 * files in a scratch tree so the two-round remote path is observable. */
export async function createPlaywrightDesktopHost(options: {
  executablePath: string;
  downloadDir: string;
  allowLocal?: boolean;
}): Promise<PlaywrightDesktopHost> {
  const { chromium } = await import("playwright-core");
  const browser: Browser = await chromium.launch({ executablePath: options.executablePath, headless: true });
  const context: BrowserContext = await browser.newContext({ acceptDownloads: true, viewport: { width: 1024, height: 768 } });
  const tabs = new Map<string, HostTab>();
  const handlers: Array<(event: DesktopHostEvent) => void> = [];
  const stagingRoot = mkdtempSync(join(tmpdir(), "cp-desktop-host-staging-"));
  let nextWcId = 100;
  let downloadsDir = options.downloadDir;
  mkdirSync(downloadsDir, { recursive: true });
  let closed = false;

  const emit = (event: DesktopHostEvent): void => {
    for (const handler of handlers) handler(event);
  };

  const wirePage = (page: Page, tabId: string): void => {
    page.on("console", (message) => {
      const type = message.type();
      emit({
        kind: "console",
        tabId,
        level: type === "warn" ? "warning" : type,
        text: message.text(),
      });
    });
    page.on("pageerror", (error) => {
      emit({
        kind: "console",
        tabId,
        level: "error",
        text: error.message,
        error: true,
      });
    });
    page.on("requestfinished", (request) => {
      void request
        .response()
        .then((response) => {
          emit({
            kind: "network",
            tabId,
            entry: {
              method: request.method(),
              url: redactQueryValues(request.url()),
              resourceType: request.resourceType(),
              ...(response ? { status: response.status() } : {}),
              ts: Date.now(),
            },
          });
        })
        .catch(() => undefined);
    });
    page.on("requestfailed", (request) => {
      emit({
        kind: "network",
        tabId,
        entry: {
          method: request.method(),
          url: redactQueryValues(request.url()),
          resourceType: request.resourceType(),
          failure: request.failure()?.errorText ?? "failed",
          ts: Date.now(),
        },
      });
    });
    page.on("download", (download) => {
      void (async () => {
        const suggested = safeFilename(download.suggestedFilename());
        const dest = join(downloadsDir, `${Math.random().toString(36).slice(2, 10)}-${basename(suggested)}`);
        try {
          await download.saveAs(dest);
          emit({
            kind: "download",
            tabId,
            entry: {
              filename: suggested,
              path: dest,
              sizeBytes: statSync(dest).size,
              ts: Date.now(),
            },
          });
        } catch (cause) {
          emit({
            kind: "download",
            tabId,
            entry: {
              filename: suggested,
              path: "",
              sizeBytes: 0,
              failure: cause instanceof Error ? cause.message : String(cause),
              ts: Date.now(),
            },
          });
        }
      })().catch(() => undefined);
    });
  };

  const requireTab = (tabId: string): HostTab => {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`unknown browser tab ${tabId}`);
    return tab;
  };

  const send = async (command: Record<string, unknown>): Promise<unknown> => {
    const kind = String(command.kind ?? "");
    const tabId = typeof command.tabId === "string" ? command.tabId : "";
    switch (kind) {
      case "openTab": {
        const page = await context.newPage();
        tabs.set(tabId, { page, wcId: nextWcId++ });
        wirePage(page, tabId);
        if (typeof command.url === "string" && command.url.length > 0) {
          await page.goto(command.url, { waitUntil: "load", timeout: 15_000 });
        }
        const title = await page.title().catch(() => "");
        return { url: page.url(), title };
      }
      case "closeTab": {
        const tab = tabs.get(tabId);
        tabs.delete(tabId);
        await tab?.page.close().catch(() => undefined);
        return null;
      }
      case "navigate": {
        const tab = requireTab(tabId);
        const target = String(command.url ?? "about:blank");
        // Production host sets webview.src and returns immediately; did-navigate
        // arrives asynchronously later as a host event. Mirror that ordering so
        // the backend's generation contract is exercised under the real race.
        void tab.page
          .goto(target, { waitUntil: "load", timeout: 15_000 })
          .then(async () => {
            const url = tab.page.url();
            emit({ kind: "navigated", tabId, url });
          })
          .catch(() => undefined);
        return { url: target, title: "" };
      }
      case "evaluate": {
        return requireTab(tabId).page.evaluate(String(command.source ?? ""));
      }
      case "click": {
        await requireTab(tabId).page.mouse.click(Number(command.x), Number(command.y));
        return null;
      }
      case "key": {
        const key = String(command.key ?? "");
        const page = requireTab(tabId).page;
        if (key.length > 1) await page.keyboard.press(key === "Space" ? " " : key);
        else await page.keyboard.type(key);
        return null;
      }
      case "wheel": {
        await requireTab(tabId).page.mouse.wheel(Number(command.deltaX ?? 0), Number(command.deltaY ?? 0));
        return null;
      }
      case "capture": {
        const page = requireTab(tabId).page;
        const png = await page.screenshot({ type: "png" });
        const viewport = page.viewportSize() ?? { width: 1024, height: 768 };
        return {
          pngBase64: Buffer.from(png).toString("base64"),
          width: viewport.width,
          height: viewport.height,
        };
      }
      case "configureDownloads": {
        if (typeof command.dir !== "string" || !command.dir) throw new Error("configureDownloads requires a dir");
        downloadsDir = command.dir;
        mkdirSync(downloadsDir, { recursive: true });
        return null;
      }
      case "upload": {
        const tab = requireTab(tabId);
        const rawFiles = Array.isArray(command.files) ? (command.files as Array<{ path?: string; bytesBase64?: string }>) : [];
        if (rawFiles.length === 0) throw new Error("upload requires files");
        const finalPaths: string[] = [];
        const missing: string[] = [];
        for (const file of rawFiles) {
          const p = typeof file.path === "string" ? file.path : "";
          if (existsSync(p)) {
            finalPaths.push(p);
          } else if (typeof file.bytesBase64 === "string") {
            const staged = join(stagingRoot, `${Math.random().toString(36).slice(2, 10)}-${safeFilename(basename(p || "upload.bin"))}`);
            writeFileSync(staged, Buffer.from(file.bytesBase64, "base64"));
            finalPaths.push(staged);
          } else {
            missing.push(p);
          }
        }
        if (missing.length > 0) {
          if (command.allowMissingResult === true) return { missing };
          throw new Error(`upload files are not present on this machine: ${missing.join(", ")}`);
        }
        const target = tab.page.locator("[data-cp-upload-target]");
        if ((await target.count()) === 0) {
          throw new Error("the marked file input was not found in the document; take a fresh snapshot");
        }
        await target.setInputFiles(finalPaths);
        return null;
      }
      case "readFileBytes": {
        if (typeof command.path !== "string" || !command.path) throw new Error("readFileBytes requires a path");
        const root = resolve(downloadsDir);
        const target = resolve(command.path);
        if (!target.startsWith(root + sep)) return { bytesBase64: null };
        try {
          return { bytesBase64: readFileSync(target).toString("base64") };
        } catch {
          return { bytesBase64: null };
        }
      }
      case "setCookies": {
        const cookies = Array.isArray(command.cookies) ? (command.cookies as Array<Record<string, unknown>>) : [];
        let accepted = 0;
        for (const cookie of cookies) {
          try {
            await context.addCookies([
              {
                name: String(cookie.name ?? ""),
                value: String(cookie.value ?? ""),
                domain: String(cookie.domain ?? ""),
                path: typeof cookie.path === "string" && cookie.path ? cookie.path : "/",
                expires: typeof cookie.expires === "number" && cookie.expires > 0 ? cookie.expires : -1,
                secure: cookie.secure === true,
                httpOnly: cookie.httpOnly === true,
              },
            ]);
            accepted += 1;
          } catch {
            /* rejected cookie is skipped */
          }
        }
        return { accepted };
      }
      case "closeBackend": {
        await close();
        return null;
      }
      default:
        throw new Error(`unknown browser host command ${kind}`);
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    tabs.clear();
    await browser.close().catch(() => undefined);
    rmSync(stagingRoot, { recursive: true, force: true });
    emit({ kind: "detached" });
  };

  const channel: DesktopBackendChannel = {
    send,
    onEvent: (handler) => {
      handlers.push(handler);
    },
  };
  return { channel, close };
}
